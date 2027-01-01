"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { ApiClientError, apiFetch } from "@/lib/api-client";
import { parseUiSearchCoverage } from "@/lib/ui-search-coverage";
import type { UiSearchCoverage } from "@/types";
import { type DecisionReport } from "@/lib/decision-diagnostics";
import { rememberUiDiagnosis } from "@/lib/ui-diagnostics";

export interface ContentSearchOverrides {
  type?: "all" | "movie" | "series";
  channel?: string;
  provider?: string;
  limit?: number;
  /** True only for explicit filter/limit changes; plain search submissions keep the in-flight guard. */
  abortInFlight?: boolean;
}

/** UI transport only: matching and release authorship remain on the server. */
export function useContentSearch<T>(
  type?: "all" | "movie" | "series",
  channel?: string,
  provider?: string,
  limit = 50
) {
  const [results, setResults] = useState<T[]>([]);
  const [channels, setChannels] = useState<string[]>([]);
  const [providerCounts, setProviderCounts] = useState<Record<string, number>>({});
  const [isSearching, setIsSearching] = useState(false);
  const [submittedQuery, setSubmittedQuery] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [coverage, setCoverage] = useState<UiSearchCoverage | null>(null);
  const [diagnostics, setDiagnostics] = useState<DecisionReport | null>(null);
  const active = useRef<AbortController | null>(null);
  const defaultsRef = useRef({ type, channel, provider, limit });
  const facetKeyRef = useRef("");

  useEffect(() => {
    defaultsRef.current = { type, channel, provider, limit };
  }, [type, channel, provider, limit]);

  useEffect(() => () => active.current?.abort(), []);

  const search = useCallback(
    async (
      query: string,
      overrideTypeOrOpts?: "all" | "movie" | "series" | ContentSearchOverrides,
      overrideChannel?: string
    ) => {
      const overrides: ContentSearchOverrides =
        typeof overrideTypeOrOpts === "object" && overrideTypeOrOpts !== null
          ? overrideTypeOrOpts
          : {
              ...(overrideTypeOrOpts !== undefined ? { type: overrideTypeOrOpts } : {}),
              ...(overrideChannel !== undefined ? { channel: overrideChannel } : {}),
              ...(overrideTypeOrOpts !== undefined || overrideChannel !== undefined
                ? { abortInFlight: true }
                : {}),
            };
      const shouldAbortInFlight = overrides.abortInFlight === true;
      // Keyboard submissions obey the in-flight guard; explicit filter switches abort stale requests.
      if (!query.trim()) return;
      if (active.current) {
        if (!shouldAbortInFlight) return;
        active.current.abort();
        active.current = null;
      }
      if (query.trim().length < 2) {
        facetKeyRef.current = "";
        setResults([]);
        setChannels([]);
        setProviderCounts({});
        setCoverage(null);
        setDiagnostics(rememberUiDiagnosis(null));
        setError("Bitte mindestens zwei Zeichen für die Suche eingeben.");
        return;
      }

      const defaults = defaultsRef.current;
      const effectiveType = overrides.type ?? defaults.type;
      const effectiveChannel = (overrides.channel ?? defaults.channel ?? "").trim();
      const effectiveProvider = (overrides.provider ?? defaults.provider ?? "").trim();
      const effectiveLimit = Math.min(100, Math.max(1, overrides.limit ?? defaults.limit));
      const facetKey = `${query.trim().toLowerCase()}|${effectiveType ?? "all"}|${effectiveChannel.toLowerCase()}`;
      const sameFacetContext = facetKey === facetKeyRef.current;

      const controller = new AbortController();
      active.current = controller;
      setSubmittedQuery(query);
      setError(null);
      setResults([]);
      if (!sameFacetContext) {
        setChannels([]);
        setProviderCounts({});
      }
      setCoverage(null);
      setDiagnostics(rememberUiDiagnosis(null));
      setIsSearching(true);
      try {
        const params = new URLSearchParams({
          q: query,
          limit: String(effectiveLimit),
          providers: "true",
        });
        if (effectiveType && effectiveType !== "all") params.set("type", effectiveType);
        if (effectiveChannel) params.set("channel", effectiveChannel);
        if (effectiveProvider) params.set("provider", effectiveProvider);
        const data = await apiFetch<{
          results?: T[];
          channels?: unknown[];
          providerCounts?: Record<string, unknown>;
          coverage?: unknown;
          diagnostics?: unknown;
        }>(`/api/search?${params}`, {
          signal: controller.signal,
          timeoutMs: 15_000,
        });
        if (!controller.signal.aborted) setDiagnostics(rememberUiDiagnosis(data?.diagnostics));
        if (!data || !Array.isArray(data.results)) throw new Error("Invalid search response");
        const confirmedCoverage = parseUiSearchCoverage(data.coverage, data.results.length);
        if (!confirmedCoverage) throw new Error("Invalid search coverage");
        if (!controller.signal.aborted) {
          setResults(data.results);
          setChannels(
            Array.isArray(data.channels)
              ? data.channels.filter((entry): entry is string => typeof entry === "string")
              : []
          );
          if (data.providerCounts && typeof data.providerCounts === "object") {
            const parsedCounts: Record<string, number> = {};
            for (const [key, value] of Object.entries(data.providerCounts)) {
              if (typeof value === "number" && Number.isFinite(value)) {
                parsedCounts[key] = value;
              }
            }
            // When narrowing an already-loaded search by a single provider, preserve the sibling
            // provider counts for the same query/type/channel so the user can switch providers directly.
            if (effectiveProvider && sameFacetContext) {
              setProviderCounts((prev) => ({ ...prev, ...parsedCounts }));
            } else {
              setProviderCounts(parsedCounts);
            }
          } else if (!effectiveProvider || !sameFacetContext) {
            setProviderCounts({});
          }
          facetKeyRef.current = facetKey;
          setCoverage(confirmedCoverage);
        }
      } catch (err) {
        if (
          !controller.signal.aborted &&
          err instanceof ApiClientError &&
          err.payload &&
          typeof err.payload === "object"
        ) {
          const payload = err.payload as { diagnostics?: unknown };
          setDiagnostics(rememberUiDiagnosis(payload.diagnostics));
        }
        if (!controller.signal.aborted) {
          facetKeyRef.current = "";
          setChannels([]);
          setProviderCounts({});
          setError(
            err instanceof ApiClientError && err.message.trim().length > 0
              ? err.message
              : "Die Suche ist fehlgeschlagen. Bitte erneut versuchen."
          );
        }
      } finally {
        if (active.current === controller) active.current = null;
        if (!controller.signal.aborted) setIsSearching(false);
      }
    },
    []
  );

  return {
    results,
    channels,
    providerCounts,
    isSearching,
    submittedQuery,
    error,
    coverage,
    diagnostics,
    search,
  };
}

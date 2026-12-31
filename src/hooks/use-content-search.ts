"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { ApiClientError, apiFetch } from "@/lib/api-client";
import {
  parseUiSearchCoverage,
  type UiSearchSortBy,
  type UiSearchSortOrder,
} from "@/lib/ui-search-coverage";
import type { UiSearchCoverage } from "@/types";
import { type DecisionReport } from "@/lib/decision-diagnostics";
import { rememberUiDiagnosis } from "@/lib/ui-diagnostics";

export interface ContentSearchOptions {
  type?: "all" | "movie" | "series";
  channel?: string;
  provider?: string;
  sortBy?: UiSearchSortBy;
  sortOrder?: UiSearchSortOrder;
  offset?: number;
  limit?: number;
}

/** UI transport only: matching and release authorship remain on the server. */
export function useContentSearch<T>(type?: "all" | "movie" | "series", channel?: string) {
  const [results, setResults] = useState<T[]>([]);
  const [channels, setChannels] = useState<string[]>([]);
  const [providerCounts, setProviderCounts] = useState<Record<string, number>>({});
  const [totalEligible, setTotalEligible] = useState(0);
  const [offset, setOffset] = useState(0);
  const [writesEnabled, setWritesEnabled] = useState(true);
  const [seriesFilterHint, setSeriesFilterHint] = useState<string | null>(null);
  const [isSearching, setIsSearching] = useState(false);
  const [submittedQuery, setSubmittedQuery] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [coverage, setCoverage] = useState<UiSearchCoverage | null>(null);
  const [diagnostics, setDiagnostics] = useState<DecisionReport | null>(null);
  const active = useRef<AbortController | null>(null);

  useEffect(() => () => active.current?.abort(), []);

  const search = useCallback(
    async (
      query: string,
      overrideTypeOrOpts?: "all" | "movie" | "series" | ContentSearchOptions,
      overrideChannel?: string
    ) => {
      const opts: ContentSearchOptions =
        typeof overrideTypeOrOpts === "object" && overrideTypeOrOpts !== null
          ? overrideTypeOrOpts
          : {
              ...(overrideTypeOrOpts ? { type: overrideTypeOrOpts } : {}),
              ...(overrideChannel !== undefined ? { channel: overrideChannel } : {}),
            };
      const isFilterChange = overrideTypeOrOpts !== undefined || overrideChannel !== undefined;
      const trimmed = query.trim();
      if (!trimmed) return;
      if (active.current) {
        if (!isFilterChange) return;
        active.current.abort();
        active.current = null;
      }

      const controller = new AbortController();
      active.current = controller;
      setSubmittedQuery(trimmed);
      setError(null);
      setResults([]);
      setCoverage(null);
      setSeriesFilterHint(null);
      setDiagnostics(rememberUiDiagnosis(null));
      setIsSearching(true);
      try {
        const effectiveType = opts.type ?? type;
        const effectiveChannel = (opts.channel ?? channel ?? "").trim();
        const effectiveLimit = opts.limit ?? 50;
        const effectiveOffset = opts.offset ?? 0;
        const params = new URLSearchParams({
          q: trimmed,
          limit: String(effectiveLimit),
          providers: "true",
        });
        if (effectiveOffset > 0) params.set("offset", String(effectiveOffset));
        if (effectiveType && effectiveType !== "all") params.set("type", effectiveType);
        if (effectiveChannel) params.set("channel", effectiveChannel);
        if (opts.provider) params.set("provider", opts.provider);
        if (opts.sortBy && opts.sortBy !== "date") params.set("sortBy", opts.sortBy);
        if (opts.sortOrder && opts.sortOrder !== "desc") params.set("sortOrder", opts.sortOrder);

        const data = await apiFetch<{
          results?: T[];
          channels?: unknown[];
          providerCounts?: Record<string, unknown>;
          totalEligible?: unknown;
          offset?: unknown;
          writesEnabled?: unknown;
          seriesFilterHint?: unknown;
          coverage?: unknown;
          diagnostics?: unknown;
        }>(`/api/search?${params}`, {
          signal: controller.signal,
          timeoutMs: 15_000,
        });
        if (!controller.signal.aborted) setDiagnostics(rememberUiDiagnosis(data?.diagnostics));
        if (!data || !Array.isArray(data.results)) throw new Error("Invalid search response");
        const returnedOffset = typeof data.offset === "number" ? data.offset : effectiveOffset;
        const confirmedCoverage = parseUiSearchCoverage(
          data.coverage,
          data.results.length,
          returnedOffset
        );
        if (!confirmedCoverage) throw new Error("Invalid search coverage");
        if (!controller.signal.aborted) {
          setResults(data.results);
          setChannels(
            Array.isArray(data.channels)
              ? data.channels.filter((entry): entry is string => typeof entry === "string")
              : []
          );
          if (data.providerCounts && typeof data.providerCounts === "object") {
            const counts: Record<string, number> = {};
            for (const [key, val] of Object.entries(data.providerCounts)) {
              if (typeof val === "number" && Number.isFinite(val)) counts[key] = val;
            }
            setProviderCounts(counts);
          } else {
            setProviderCounts({});
          }
          setTotalEligible(
            typeof data.totalEligible === "number" ? data.totalEligible : data.results.length
          );
          setOffset(typeof data.offset === "number" ? data.offset : effectiveOffset);
          setWritesEnabled(data.writesEnabled !== false);
          setSeriesFilterHint(
            typeof data.seriesFilterHint === "string" ? data.seriesFilterHint : null
          );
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
    [type, channel]
  );

  return {
    results,
    channels,
    providerCounts,
    totalEligible,
    offset,
    writesEnabled,
    seriesFilterHint,
    isSearching,
    submittedQuery,
    error,
    coverage,
    diagnostics,
    search,
  };
}

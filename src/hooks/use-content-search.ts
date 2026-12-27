"use client";

import { useEffect, useRef, useState } from "react";
import { ApiClientError, apiFetch } from "@/lib/api-client";
import { parseUiSearchCoverage } from "@/lib/ui-search-coverage";
import type { UiSearchCoverage } from "@/types";
import { type DecisionReport } from "@/lib/decision-diagnostics";
import { rememberUiDiagnosis } from "@/lib/ui-diagnostics";

/** UI transport only: matching and release authorship remain on the server. */
export function useContentSearch<T>(type?: "all" | "movie" | "series", channel?: string) {
  const [results, setResults] = useState<T[]>([]);
  const [channels, setChannels] = useState<string[]>([]);
  const [isSearching, setIsSearching] = useState(false);
  const [submittedQuery, setSubmittedQuery] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [coverage, setCoverage] = useState<UiSearchCoverage | null>(null);
  const [diagnostics, setDiagnostics] = useState<DecisionReport | null>(null);
  const active = useRef<AbortController | null>(null);

  useEffect(() => () => active.current?.abort(), []);

  const search = async (
    query: string,
    overrideType?: "all" | "movie" | "series",
    overrideChannel?: string
  ) => {
    const isFilterChange = overrideType !== undefined || overrideChannel !== undefined;
    // Keyboard submissions must obey the same in-flight guard as the button;
    // explicit filter switches abort the stale request cleanly.
    if (!query.trim()) return;
    if (active.current) {
      if (!isFilterChange) return;
      active.current.abort();
      active.current = null;
    }
    if (query.trim().length < 2) {
      setResults([]);
      setChannels([]);
      setCoverage(null);
      setDiagnostics(rememberUiDiagnosis(null));
      setError("Bitte mindestens zwei Zeichen für die Suche eingeben.");
      return;
    }
    const controller = new AbortController();
    active.current = controller;
    setSubmittedQuery(query);
    setError(null);
    setResults([]);
    setCoverage(null);
    setDiagnostics(rememberUiDiagnosis(null));
    setIsSearching(true);
    try {
      const effectiveType = overrideType ?? type;
      const effectiveChannel = (overrideChannel ?? channel ?? "").trim();
      const params = new URLSearchParams({ q: query, limit: "50" });
      if (effectiveType && effectiveType !== "all") params.set("type", effectiveType);
      if (effectiveChannel) params.set("channel", effectiveChannel);
      const data = await apiFetch<{
        results?: T[];
        channels?: unknown[];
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
  };

  return { results, channels, isSearching, submittedQuery, error, coverage, diagnostics, search };
}

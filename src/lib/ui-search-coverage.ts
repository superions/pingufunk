import type { UiSearchCoverage } from "@/types";

export type UiSearchSortBy = "date" | "duration" | "title" | "size";
export type UiSearchSortOrder = "asc" | "desc";

export interface UiRenditionDetail {
  label: string;
  width?: number;
  height?: number;
  resolution?: string;
}

/** Only closed coverage fields enter UI state, never provider exception text. */
export function parseUiSearchCoverage(
  value: unknown,
  returned: number,
  offset = 0
): UiSearchCoverage | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const coverage = value as Record<string, unknown>;
  const count = (input: unknown, max: number) =>
    typeof input === "number" && Number.isSafeInteger(input) && input >= 0 && input <= max;
  const safeOffset = Number.isSafeInteger(offset) && offset >= 0 ? offset : 0;
  if (
    typeof coverage.complete !== "boolean" ||
    (coverage.baseComplete !== undefined && typeof coverage.baseComplete !== "boolean") ||
    typeof coverage.candidateWindowLimited !== "boolean" ||
    typeof coverage.resultLimitReached !== "boolean" ||
    !count(coverage.eligibleCount, 6100) ||
    !count(coverage.returnedCount, 100) ||
    coverage.returnedCount !== returned ||
    (coverage.eligibleCount as number) < safeOffset + returned ||
    coverage.resultLimitReached !== (coverage.eligibleCount as number) > safeOffset + returned ||
    !Array.isArray(coverage.sources) ||
    coverage.sources.length < 1 ||
    coverage.sources.length > 4
  )
    return null;
  const ids = new Set<string>();
  const sources: UiSearchCoverage["sources"] = [];
  for (const source of coverage.sources) {
    if (
      !source ||
      typeof source !== "object" ||
      !["mediathekview", "orf", "srf", "youtube"].includes(source.providerId) ||
      ids.has(source.providerId) ||
      !["complete", "failed", "disabled"].includes(source.state) ||
      !count(source.candidateCount, 5000) ||
      (source.state !== "complete" && source.candidateCount !== 0)
    )
      return null;
    ids.add(source.providerId);
    sources.push({
      providerId: source.providerId,
      state: source.state,
      candidateCount: source.candidateCount,
    });
  }
  if (coverage.complete !== sources.every((source) => source.state !== "failed")) return null;
  return {
    complete: coverage.complete,
    ...(typeof coverage.baseComplete === "boolean" ? { baseComplete: coverage.baseComplete } : {}),
    candidateWindowLimited: coverage.candidateWindowLimited,
    resultLimitReached: coverage.resultLimitReached,
    eligibleCount: coverage.eligibleCount as number,
    returnedCount: returned,
    sources,
  };
}

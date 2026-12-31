import { createProcessSingleton } from "@/lib/process-singleton";
import type { TvdbData } from "@/types";

function getIncompleteSeriesSet(): WeakSet<TvdbData> {
  return createProcessSingleton("metadata.incompleteSeries", () => new WeakSet<TvdbData>());
}

/**
 * Mark a degraded/partial `TvdbData` instance so callers can still serve the active
 * request without poisoning in-memory (`tvdbCache`/`baseShows`) or DB (`TvdbSeries`) caches.
 * Uses `createProcessSingleton` so markers stay visible across Next.js server chunks.
 */
export function markIncompleteSeriesMetadata<T extends TvdbData>(data: T): T {
  getIncompleteSeriesSet().add(data);
  return data;
}

export function isIncompleteSeriesMetadata(data: TvdbData): boolean {
  return getIncompleteSeriesSet().has(data);
}

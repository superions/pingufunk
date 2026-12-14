import type { ApiResultItem } from "@/types";

export type DemandEnrichmentHandler = (items: ApiResultItem[]) => number;

const HANDLER_KEY = Symbol.for("pingufunk.demand-enrichment-handler.v1");
const processState = globalThis as typeof globalThis & {
  [HANDLER_KEY]?: DemandEnrichmentHandler | null;
};

/**
 * Register the background enrichment worker handler in a process-local global slot
 * so Next.js instrumentation and API route chunks share the same handler without
 * creating a reverse dependency from `src/orchestration/` to `src/server/` or
 * allowing route-chunk dead-code elimination to constant-fold the slot to `null`.
 */
export function registerDemandEnrichmentHandler(handler: DemandEnrichmentHandler): void {
  processState[HANDLER_KEY] = handler;
}

/**
 * Trigger non-blocking demand enrichment for unenriched search candidates.
 * Safely no-ops (returns `0`) when no background worker is active (e.g. read-only mode or tests).
 */
export function triggerDemandEnrichment(items: ApiResultItem[]): number {
  const handler = processState[HANDLER_KEY];
  if (!handler || items.length === 0) return 0;
  return handler(items);
}

/** Unregister the active demand enrichment handler (worker shutdown or test cleanup). */
export function clearDemandEnrichmentHandler(): void {
  processState[HANDLER_KEY] = null;
}

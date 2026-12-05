import { clearMetadataCaches, rulesetsCache } from "@/lib/cache";
import { clearEnrichmentMemoryState } from "@/sources/enrichment-store";

/** Clear all in-memory metadata, ruleset, and source-enrichment cooldown caches. */
export function clearAllRuntimeCaches(): void {
  clearMetadataCaches();
  clearEnrichmentMemoryState();
  rulesetsCache.clear();
}

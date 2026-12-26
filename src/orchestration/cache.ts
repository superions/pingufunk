import { clearMetadataCaches } from "@/lib/cache";
import { clearRulesetsMemoryCache } from "@/matching/rulesets";
import { clearEnrichmentMemoryState } from "@/sources/enrichment-store";

/** Clear all in-memory metadata, ruleset, and source-enrichment cooldown caches. */
export function clearAllRuntimeCaches(): void {
  clearMetadataCaches();
  clearEnrichmentMemoryState();
  clearRulesetsMemoryCache();
}

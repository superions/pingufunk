import { createHash } from "node:crypto";
import { registerCacheClearHook } from "@/lib/cache";
import { stableUrlIdentity } from "@/lib/language-editions";
import { createProcessSingleton } from "@/lib/process-singleton";
import { youtubeRenditionIdentity, type YoutubeSourceReference } from "@/lib/youtube-source";

const NEGATIVE_COOLDOWN_MS = 60_000;

/**
 * Share negative cooldowns across Next.js Turbopack server bundles via `globalThis` so
 * `DELETE /api/cache?scope=enrichment` clears cooldowns visible to search routes & workers.
 */
function getNegativeCooldowns(): Map<string, number> {
  return createProcessSingleton(
    "sources.enrichmentNegativeCooldowns",
    () => new Map<string, number>()
  );
}

export function clearEnrichmentMemoryState(): void {
  getNegativeCooldowns().clear();
}

registerCacheClearHook(clearEnrichmentMemoryState);

export function isInNegativeCooldown(urlHash: string): boolean {
  const map = getNegativeCooldowns();
  const until = map.get(urlHash);
  if (!until) return false;
  if (Date.now() < until) return true;
  map.delete(urlHash);
  return false;
}

export function markNegativeCooldown(urlHash: string, ms = NEGATIVE_COOLDOWN_MS): void {
  const map = getNegativeCooldowns();
  map.set(urlHash, Date.now() + ms);
  if (map.size > 2048) {
    const oldest = map.keys().next().value;
    if (oldest) map.delete(oldest);
  }
}

/** Stable URL identity hash stripped of short-lived query tokens (e.g. Akamai signatures). */
export function urlIdentityHash(url: string): string {
  return createHash("sha256").update(stableUrlIdentity(url)).digest("hex");
}

/** Canonical media identity shared across NZB/JobSpec and SourceEnrichment. */
export function mediaSourceIdentity(url: string, source?: YoutubeSourceReference): string {
  if (source) return createHash("sha256").update(youtubeRenditionIdentity(source)).digest("hex");
  return urlIdentityHash(url);
}

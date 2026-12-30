import { stableUrlIdentity } from "@/lib/language-editions";
import { resolutionBucket } from "@/lib/rendition-quality";
import type { ApiResultItem } from "@/types";
import { urlIdentityHash, type StoredEnrichmentRow } from "./enrichment-store";
import {
  applyStoredFacts,
  isSettledModuleGenericFallback,
  isStoredEnrichmentSettled,
  readStoredResolvedUrl,
} from "./facts-hydration";
import { isUnavailableEnrichmentStatus } from "./fsk-window";
import type { SourceFacts, SourceModuleId } from "./types";

const RENDITION_SLOTS = ["url_video_hd", "url_video", "url_video_low"] as const;
type RenditionSlot = (typeof RENDITION_SLOTS)[number];

export function primaryItemUrl(item: ApiResultItem): string {
  return item.url_video_hd || item.url_video || item.url_video_low || item.url_website || "";
}

function primarySlotAndUrl(item: ApiResultItem): { slot: RenditionSlot | null; url: string } {
  for (const slot of RENDITION_SLOTS) {
    if (item[slot]) return { slot, url: item[slot] };
  }
  return { slot: null, url: item.url_website || "" };
}

function preferredSlotForDimensions(item: ApiResultItem): RenditionSlot | null {
  const dim = item.sourceVideoDimensions?.[0];
  if (!dim || dim.width <= 0 || dim.height <= 0) return null;
  const bucket = resolutionBucket(dim.width, dim.height);
  if (bucket === "2160p" || bucket === "1080p") return "url_video_hd";
  if (bucket === "720p") return "url_video";
  if (bucket === "576p" || bucket === "480p") return "url_video_low";
  return null;
}

/**
 * Deduplicate warm multi-slot hydrated items that aliased multiple stale Filmliste slots onto
 * the same canonical live URL, preferring the slot matching the resolved quality bucket (then
 * `hd > sd > low`) so cold and warm runs emit identical Newznab GUIDs.
 */
function dedupeHydratedRenditions(items: ApiResultItem[]): ApiResultItem[] {
  const scoreOf = (item: ApiResultItem, slot: RenditionSlot | null) => {
    const base =
      slot === "url_video_hd" ? 3 : slot === "url_video" ? 2 : slot === "url_video_low" ? 1 : 0;
    const preferred = preferredSlotForDimensions(item);
    return preferred !== null && preferred === slot ? base + 10 : base;
  };
  const byIdentity = new Map<string, { item: ApiResultItem; score: number }>();
  const order: string[] = [];

  for (const item of items) {
    const { slot, url } = primarySlotAndUrl(item);
    const key = url ? stableUrlIdentity(url) : JSON.stringify(item);
    const score = scoreOf(item, slot);
    const existing = byIdentity.get(key);
    if (!existing) {
      byIdentity.set(key, { item, score });
      order.push(key);
    } else if (score > existing.score) {
      byIdentity.set(key, { item, score });
    }
  }
  return order.map((key) => byIdentity.get(key)!.item);
}

/**
 * Resolve warm DB cache hits for multi-rendition items (`mod.enrichRenditions`), handling
 * `unavailable` rows, settled module generic fallbacks (`fallbackFrom`), and per-slot
 * deduplication. Returns `null` when live enrichment must still run.
 */
export function resolveWarmMultiSlotItems(
  item: ApiResultItem,
  activeSlots: readonly RenditionSlot[],
  moduleId: SourceModuleId,
  storedByHash: ReadonlyMap<string, StoredEnrichmentRow>
): ApiResultItem[] | null {
  const slotRows = activeSlots.map((slot) => ({
    slot,
    slotUrl: item[slot],
    slotCached: storedByHash.get(urlIdentityHash(item[slot])),
  }));
  if (slotRows.some((entry) => isUnavailableEnrichmentStatus(entry.slotCached?.status))) return [];
  if (
    isSettledModuleGenericFallback(slotRows[0]?.slotCached, moduleId) &&
    slotRows.every((entry) => !entry.slotCached || entry.slotCached.sourceModule === "generic")
  ) {
    return [applyStoredFacts(item, slotRows[0].slotCached!, slotRows[0].slotUrl)];
  }
  if (
    !slotRows.every((entry) => isStoredEnrichmentSettled(item, entry.slotCached, entry.slotUrl))
  ) {
    return null;
  }
  return dedupeHydratedRenditions(
    slotRows.map(({ slot, slotUrl, slotCached }) =>
      applyStoredFacts(
        { ...item, url_video_hd: "", url_video: "", url_video_low: "", [slot]: slotUrl },
        slotCached!,
        slotUrl
      )
    )
  );
}

/**
 * Single-owner read-only hydration of an unsplit multi-slot or YouTube catalogue item against
 * `SourceEnrichment` (shared by `/api/search` and `explainMatch`):
 * - Hydrates YouTube items via canonical `url_website` when MP4/HLS slots are empty.
 * - Rewrites aliased sibling slots and collects per-URL dimensions in forward priority order
 *   (`hd -> sd -> low`, so HD stays at `sourceVideoDimensions[0]`).
 * - Applies `applyStoredFacts` once from the highest-priority slot so lower-slot edition flags
 *   or `sourceAudioEvidence` can never leak onto the HD rendition.
 * - Drops unrewritten stale sibling slots and duplicate rewritten live URLs.
 */
export function hydrateMultiSlotItemFromStore(
  item: ApiResultItem,
  storedMap: ReadonlyMap<string, StoredEnrichmentRow>
): { hydrated: ApiResultItem; stored?: StoredEnrichmentRow; unavailable: boolean } {
  const slotHits = RENDITION_SLOTS.map((slot) => {
    const url = item[slot];
    const row = url ? storedMap.get(urlIdentityHash(url)) : undefined;
    return url && row ? { slot, url, row } : null;
  }).filter((entry): entry is NonNullable<typeof entry> => entry !== null);

  if (slotHits.length === 0) {
    const webRow = item.url_website ? storedMap.get(urlIdentityHash(item.url_website)) : undefined;
    if (!webRow) return { hydrated: item, unavailable: false };
    if (isUnavailableEnrichmentStatus(webRow.status)) {
      return { hydrated: item, stored: webRow, unavailable: true };
    }
    return {
      hydrated: applyStoredFacts(item, webRow, item.url_website),
      stored: webRow,
      unavailable: false,
    };
  }

  if (slotHits.some((entry) => isUnavailableEnrichmentStatus(entry.row.status))) {
    return { hydrated: item, stored: slotHits[0].row, unavailable: true };
  }

  const primary = slotHits[0];
  const prepared: ApiResultItem = { ...item, sourceVideoDimensions: undefined };
  const rewrittenSlots = new Set<RenditionSlot>();
  const dimsByUrl = new Map<string, { url: string; width: number; height: number }>();

  for (const { slot, url, row } of slotHits) {
    const resolved = !item.sourceRef ? readStoredResolvedUrl(row) : null;
    const effectiveUrl = resolved ?? url;
    if (resolved && resolved !== url) {
      rewrittenSlots.add(slot);
      if (slot !== primary.slot) prepared[slot] = resolved;
    }
    if (row.width && row.height && !dimsByUrl.has(effectiveUrl)) {
      dimsByUrl.set(effectiveUrl, { url: effectiveUrl, width: row.width, height: row.height });
    }
  }

  let current = applyStoredFacts(prepared, primary.row, primary.url);
  if (dimsByUrl.size > 0) {
    current = { ...current, sourceVideoDimensions: [...dimsByUrl.values()] };
  }

  if (rewrittenSlots.size > 0) {
    const cleaned = { ...current };
    const seenLive = new Set<string>();
    for (const slot of RENDITION_SLOTS) {
      if (!rewrittenSlots.has(slot)) {
        cleaned[slot] = "";
      } else if (cleaned[slot]) {
        const liveHash = urlIdentityHash(cleaned[slot]);
        if (seenLive.has(liveHash)) cleaned[slot] = "";
        else seenLive.add(liveHash);
      }
    }
    current = cleaned;
  }

  return { hydrated: current, stored: primary.row, unavailable: false };
}

/**
 * Build primary and stale-slot alias `SourceEnrichment` writes for expanded renditions.
 * Pairs every active stale slot on `originalItem` with its rewritten live rendition so warm
 * lookups hit cache on all slots without extra broadcaster API calls.
 */
export function buildExpandedPersistenceEntries(
  moduleId: SourceModuleId,
  expanded: ApiResultItem[],
  originalItem?: ApiResultItem
): Array<{ url: string; facts: SourceFacts }> {
  const entries: Array<{ url: string; facts: SourceFacts }> = [];
  const rowFactsBySlot = new Map<RenditionSlot, { liveUrl: string; facts: SourceFacts }>();
  const writtenHashes = new Set<string>();
  let hasRewrittenRow = false;

  const toFacts = (row: ApiResultItem, resolvedUrl?: string): SourceFacts => {
    const dim = row.sourceVideoDimensions?.[0];
    const avail = row.sourceAvailability;
    const availableUntil =
      avail?.state === "declared_rights" && avail.endsAt !== null
        ? new Date(avail.endsAt * 1000)
        : null;
    return {
      sourceModule: moduleId,
      audioLanguage: row.audioLanguage ?? null,
      subtitleLanguage: row.subtitleLanguage ?? null,
      subtitleLanguages: row.subtitleLanguages,
      subtitleTracks: row.sourceSubtitleTracks,
      audioTracks: row.sourceAudioTracks,
      ...(row.sourceMediaCodecs ? { mediaCodecs: row.sourceMediaCodecs } : {}),
      originalVersion: row.originalVersion ?? false,
      audioDescription: row.audioDescription ?? false,
      signLanguage: row.signLanguage ?? false,
      clearSpeech: row.clearSpeech ?? false,
      width: dim?.width ?? null,
      height: dim?.height ?? null,
      availableUntil,
      ...(row.sourceAudioEvidence ? { sourceAudioEvidence: row.sourceAudioEvidence } : {}),
      ...(resolvedUrl ? { resolvedUrl } : {}),
      ...(typeof row.bandwidthBps === "number" && row.bandwidthBps > 0
        ? { extraJson: JSON.stringify({ bandwidthBps: row.bandwidthBps }) }
        : {}),
      status: "ok",
    };
  };

  for (const row of expanded) {
    const { slot, url: liveUrl } = primarySlotAndUrl(row);
    if (!liveUrl) continue;
    const facts = toFacts(row);
    entries.push({ url: liveUrl, facts });
    writtenHashes.add(urlIdentityHash(liveUrl));
    if (slot) rowFactsBySlot.set(slot, { liveUrl, facts });

    if (row.resolvedFromUrl && urlIdentityHash(row.resolvedFromUrl) !== urlIdentityHash(liveUrl)) {
      hasRewrittenRow = true;
      const aliasHash = urlIdentityHash(row.resolvedFromUrl);
      if (!writtenHashes.has(aliasHash)) {
        writtenHashes.add(aliasHash);
        entries.push({ url: row.resolvedFromUrl, facts: toFacts(row, liveUrl) });
      }
    }
  }

  // Ensure every active stale slot on the source Filmliste item receives a deterministic alias
  // pointer when live-fallback rewriting occurred (prevents repeated warm cache misses).
  if (hasRewrittenRow && originalItem && rowFactsBySlot.size > 0) {
    const fallbackOrder: Record<RenditionSlot, readonly RenditionSlot[]> = {
      url_video_hd: ["url_video_hd", "url_video", "url_video_low"],
      url_video: ["url_video", "url_video_hd", "url_video_low"],
      url_video_low: ["url_video_low", "url_video", "url_video_hd"],
    };
    for (const slot of RENDITION_SLOTS) {
      const staleUrl = originalItem[slot];
      if (!staleUrl) continue;
      const staleHash = urlIdentityHash(staleUrl);
      if (writtenHashes.has(staleHash)) continue;
      const targetSlot = fallbackOrder[slot].find((candidate) => rowFactsBySlot.has(candidate));
      if (!targetSlot) continue;
      const target = rowFactsBySlot.get(targetSlot)!;
      writtenHashes.add(staleHash);
      entries.push({
        url: staleUrl,
        facts: { ...target.facts, resolvedUrl: target.liveUrl },
      });
    }
  }

  return entries;
}

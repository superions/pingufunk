import { triggerDemandEnrichment } from "@/lib/demand-enrichment-hook";
import { HttpRequestBudget } from "@/lib/fetch-retry";
import { getSetting } from "@/lib/settings";
import { youtubeMappingKey } from "@/lib/youtube-catalogue";
import { boundYoutubeItems } from "@/orchestration/youtube/bindings";
import { readYoutubeCatalogueIndex } from "@/orchestration/youtube/registry-store";
import {
  getStoredEnrichments,
  isInNegativeCooldown,
  mediaSourceIdentity,
  urlIdentityHash,
} from "@/sources/enrichment-store";
import { applyStoredFacts, isVerifiedYoutubeHydration } from "@/sources/facts-hydration";
import { enrichSourceAudio } from "@/sources/registry";
import type { ApiResultItem } from "@/types";
import type { ContentSearchAdapter, ContentSearchWindow } from "@/types/provider";

const MAX_CANDIDATE_POOL = 1000;
/** Hard cap on synchronous foreground yt-dlp enrichments per live search; overflow warms in background. */
const MAX_FOREGROUND_YOUTUBE_ENRICHMENTS = 8;

let failureEpoch = 0;

/**
 * Project a resolved YouTube sibling's media selection onto another bound pool item sharing the
 * same `videoId` and `channelId` (e.g. overlapping series playlists) while keeping its own identity.
 */
function rebindSiblingYoutubeRelease(
  sibling: ApiResultItem,
  resolved: ApiResultItem
): ApiResultItem | null {
  if (
    !sibling.sourceRef ||
    !resolved.sourceRef ||
    !("selection" in resolved.sourceRef) ||
    sibling.sourceRef.videoId !== resolved.sourceRef.videoId ||
    sibling.sourceRef.channelId !== resolved.sourceRef.channelId
  ) {
    return null;
  }
  const { selection: _ignored, ...identity } = sibling.sourceRef as typeof resolved.sourceRef;
  const reboundRef = { ...identity, selection: resolved.sourceRef.selection };
  const fingerprint = mediaSourceIdentity(sibling.url_website, reboundRef);
  const reboundRenditions = resolved.sourceRenditions
    ?.filter((r) => r.videoId === reboundRef.videoId && r.channelId === reboundRef.channelId)
    .map((r) => ({ ...identity, selection: r.selection }));
  return {
    ...sibling,
    audioLanguage: resolved.audioLanguage,
    ...(resolved.subtitleLanguage ? { subtitleLanguage: resolved.subtitleLanguage } : {}),
    ...(resolved.subtitleLanguages ? { subtitleLanguages: resolved.subtitleLanguages } : {}),
    ...(resolved.sourceSubtitleTracks
      ? { sourceSubtitleTracks: resolved.sourceSubtitleTracks }
      : {}),
    ...(resolved.originalVersion !== undefined
      ? { originalVersion: resolved.originalVersion }
      : {}),
    ...(resolved.sourceVideoDimensions
      ? { sourceVideoDimensions: resolved.sourceVideoDimensions }
      : {}),
    duration: resolved.duration,
    sourceRef: reboundRef,
    ...(reboundRenditions?.length ? { sourceRenditions: reboundRenditions } : {}),
    sourceAssetFingerprint: fingerprint,
    sourceAudioEvidence: {
      provider: "youtube",
      videoId: reboundRef.videoId,
      channelId: reboundRef.channelId,
      language: reboundRef.selection.language,
      mediaIdentity: fingerprint,
      selection: reboundRef.selection,
    },
  };
}

export async function youtubeSearchContext(): Promise<unknown> {
  if ((await getSetting("provider.youtube.enabled")) !== "true") return null;
  try {
    const index = await readYoutubeCatalogueIndex();
    return [index.revision, index.current, index.at, failureEpoch];
  } catch {
    return ["unavailable", failureEpoch];
  }
}

/** Search only the explicitly prepared complete index. Foreground yt-dlp probes are capped at 8; overflow warms in background. */
export const youtubeSearchAdapter: ContentSearchAdapter = {
  providerIds: ["youtube"],
  cacheSettingKeys: ["provider.youtube.enabled"],
  rssWindowAttempts: 0,
  providerForItem: () => "youtube",
  async searchWindow(queries, size, options, _hls, providerId) {
    if (providerId && providerId !== "youtube") throw Error("Wrong source");
    const enabled = (await getSetting("provider.youtube.enabled")) === "true";
    if (!enabled)
      return {
        items: [],
        coverage: {
          complete: true,
          candidateWindowLimited: false,
          sources: providerId
            ? [{ providerId: "youtube", state: "disabled", candidateCount: 0 }]
            : [],
        },
      };
    try {
      const index = await readYoutubeCatalogueIndex();
      if (!index.enabled || !index.indexed || !index.current)
        throw Error("YouTube index unavailable");
      if (size <= 0) {
        return {
          items: [],
          coverage: {
            complete: true,
            candidateWindowLimited: false,
            sources: [{ providerId: "youtube", state: "complete", candidateCount: 0 }],
          },
        };
      }
      const budget =
        options.requestBudget ??
        new HttpRequestBudget(
          32,
          Math.max(1, Math.min(15000, (options.deadlineAt ?? Date.now() + 15000) - Date.now()))
        );
      const text = (value: string) => value.normalize("NFC").toLocaleLowerCase("de-DE");
      const fieldValue = (item: Partial<ApiResultItem>, field: string): string =>
        ["channel", "topic", "title", "description"].includes(field)
          ? String(item[field as keyof ApiResultItem] ?? "")
          : "";
      const matches = (item: Partial<ApiResultItem>) =>
        queries.every((query) =>
          query.fields.some((field) => text(fieldValue(item, field)).includes(text(query.query)))
        );
      const mappings = index.registry.programMappings.filter(
        (mapping) =>
          mapping.enabled &&
          (!options.mediaType ||
            options.mediaType === "all" ||
            options.mediaType === mapping.kind) &&
          index.registry.channels.some(
            (channel) => channel.enabled && channel.id === mapping.channelId
          ) &&
          (options.arteSeries
            ? mapping.kind === "series" && mapping.targetId === options.arteSeries.id
            : matches({ topic: mapping.name, title: mapping.name }) ||
              index.rows.some(
                (row) =>
                  row.mappingKey === youtubeMappingKey(mapping) &&
                  row.content &&
                  matches(row.content)
              ))
      );
      if (mappings.length > 32) throw Error("YouTube programme window too large");
      const items: ApiResultItem[] = [];
      let limited = false;
      for (const mapping of mappings) {
        budget.assertAvailable();
        const bound = await boundYoutubeItems(index, mapping, budget, options.arteSeries);
        // Shortlisting is not identity or predicate proof. Filter concrete bound
        // items before pagination/probe admission; canonical ID searches keep their scope.
        items.push(...(options.arteSeries ? bound : bound.filter(matches)));
        if (items.length >= MAX_CANDIDATE_POOL) {
          limited = true;
          break;
        }
      }

      const pool = items.slice(0, MAX_CANDIDATE_POOL);
      const offset = Math.max(0, options.offset ?? 0);
      const neededWindow = offset + size;

      // 1. Separate warm DB hits from uncached videos first (0 yt-dlp spawns for cached videos),
      //    deduplicating overlapping-playlist copies by video URL hash.
      const storedByHash = await getStoredEnrichments(
        pool.map((item) => item.url_website).filter(Boolean)
      );
      const resolvedByItem = new Map<ApiResultItem, ApiResultItem[]>();
      const uncachedByHash = new Map<string, ApiResultItem[]>();
      let warmCount = 0;
      let unresolvedCount = 0;

      for (const item of pool) {
        const url = item.url_website;
        if (!url) continue;
        const hash = urlIdentityHash(url);
        const row = storedByHash.get(hash);
        if (row?.status === "unavailable") continue;
        if (row?.status === "ok") {
          const hydrated = applyStoredFacts(item, row, url);
          if (isVerifiedYoutubeHydration(hydrated)) {
            resolvedByItem.set(item, [hydrated]);
            warmCount++;
            continue;
          }
        }
        if (isInNegativeCooldown(hash)) {
          unresolvedCount++;
          continue;
        }
        const group = uncachedByHash.get(hash);
        if (group) group.push(item);
        else uncachedByHash.set(hash, [item]);
      }

      // 2. Synchronously enrich at most 8 unique uncached videos ONLY on targeted searches
      //    (non-empty query or explicit series scope). Unfiltered RSS/inventory scans return warm
      //    DB hits immediately and hand uncached videos to the background enrichment worker so
      //    yt-dlp subprocesses never stall RSS sync or /api/inventory into HTTP 503.
      const uncachedGroups = [...uncachedByHash.entries()];
      const remainingNeeded = Math.max(0, neededWindow - warmCount);
      const isTargetedSearch = queries.length > 0 || Boolean(options.arteSeries);
      const hasBudget =
        isTargetedSearch &&
        !options.signal?.aborted &&
        budget.remainingAttempts > 0 &&
        Date.now() < budget.deadlineAt;
      const foregroundCap = hasBudget
        ? Math.min(MAX_FOREGROUND_YOUTUBE_ENRICHMENTS, remainingNeeded)
        : 0;
      const foregroundGroups = uncachedGroups.slice(0, foregroundCap);
      const deferred: ApiResultItem[] = uncachedGroups
        .slice(foregroundGroups.length)
        .map(([, group]) => group[0]);

      if (foregroundGroups.length > 0) {
        const representatives = foregroundGroups.map(([, group]) => group[0]);
        const proven = await enrichSourceAudio(representatives, budget, { signal: options.signal });
        for (const [hash, group] of foregroundGroups) {
          const rep = group[0];
          const rawVariants = proven.get(rep) ?? [];
          const verified = rawVariants.filter(isVerifiedYoutubeHydration);
          if (verified.length > 0) {
            resolvedByItem.set(rep, verified);
            for (const sibling of group.slice(1)) {
              const rebound = verified
                .map((v) => rebindSiblingYoutubeRelease(sibling, v))
                .filter((v): v is ApiResultItem => v !== null);
              if (rebound.length > 0) resolvedByItem.set(sibling, rebound);
            }
          } else if (rawVariants.length > 0) {
            // Transiently unverified (failed/timed out/budget-depleted), NOT confirmed unavailable.
            unresolvedCount += group.length;
            if (!isInNegativeCooldown(hash)) deferred.push(rep);
          }
        }
      }

      // 3. Hand off remaining uncached bound videos non-blockingly to the background worker.
      if (deferred.length > 0 && !options.signal?.aborted) {
        triggerDemandEnrichment(deferred);
      }

      const ready: ApiResultItem[] = [];
      for (const item of pool) {
        const verified = resolvedByItem.get(item);
        if (verified) ready.push(...verified);
      }

      return {
        items: ready.slice(offset, offset + size),
        coverage: {
          complete: true,
          candidateWindowLimited:
            limited || deferred.length > 0 || unresolvedCount > 0 || ready.length > offset + size,
          sources: [
            {
              providerId: "youtube",
              state: "complete",
              candidateCount: pool.length,
            },
          ],
        },
      };
    } catch {
      failureEpoch++;
      return {
        items: [],
        coverage: {
          complete: false,
          candidateWindowLimited: false,
          sources: [{ providerId: "youtube", state: "failed", candidateCount: 0 }],
        },
      } satisfies ContentSearchWindow;
    }
  },
};

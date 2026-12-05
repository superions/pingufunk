import { HttpRequestBudget } from "@/lib/fetch-retry";
import { describeError, logger } from "@/lib/logger";
import type { SourceAudioEvidence } from "./types";
import { decisionFailure } from "@/server/decision-diagnostics";
import { getSetting } from "@/lib/settings";
import { isGermanLanguageCode, type LanguagePolicy } from "@/lib/language-policy";
import { classifyLanguageEdition, selectLanguageVariants } from "@/services/language-editions";
import { selectRenditions, type QualityPreference } from "@/services/rendition-quality";
import type { ApiResultItem, MatchedEpisodeInfo } from "@/types";
import { ardSource, ardEdition, getArdMedia, isArdProgressiveMp4 } from "./ard";
import { zdfSource } from "./zdf";
import { arteSource, isArteProgressiveUrl, parseArteProgressiveEdition } from "./arte";
import { srfSource } from "./srf";
import { youtubeSource, verifyYoutubeAudio } from "./youtube";
import { genericSource } from "./generic";
import {
  clearEnrichmentMemoryState,
  getStoredEnrichments,
  isInNegativeCooldown,
  markNegativeCooldown,
  mediaSourceIdentity,
  saveStoredEnrichment,
  urlIdentityHash,
  type StoredEnrichmentRow,
} from "./enrichment-store";
import type {
  ResolvedStream,
  SourceAudioTrack,
  SourceEnrichmentContext,
  SourceFacts,
  SourceModule,
  SourceModuleId,
  SourceSubtitleTrack,
} from "./types";

export { mediaSourceIdentity, urlIdentityHash, clearEnrichmentMemoryState };

const DEFAULT_BATCH_CONCURRENCY = 5;
const DEFAULT_ITEM_TIMEOUT_MS = 4_000;

/** The 6 isolated source modules evaluated in specificity order behind the error firewall. */
export const sourceModules: readonly SourceModule[] = [
  ardSource,
  zdfSource,
  arteSource,
  srfSource,
  youtubeSource,
  genericSource,
];

export function getSourceModule(id: SourceModuleId): SourceModule {
  const found = sourceModules.find((mod) => mod.id === id);
  if (!found) throw new Error(`Unknown source module: ${id}`);
  return found;
}

export function selectSourceModule(item: ApiResultItem): SourceModule {
  return sourceModules.find((mod) => mod.matches(item)) ?? genericSource;
}

function primaryItemUrl(item: ApiResultItem): string {
  return item.url_video_hd || item.url_video || item.url_video_low || item.url_website || "";
}

function applyStoredFacts(
  item: ApiResultItem,
  row: StoredEnrichmentRow,
  url: string
): ApiResultItem {
  const dimensions =
    row.width && row.height && url ? [{ url, width: row.width, height: row.height }] : undefined;
  let extra: {
    sourceRef?: ApiResultItem["sourceRef"];
    renditions?: ApiResultItem["sourceRenditions"];
    fingerprint?: string;
    duration?: number;
    bandwidthBps?: number;
    subtitleTracks?: SourceSubtitleTrack[];
    audioTracks?: SourceAudioTrack[];
  } | null = null;
  if (row.extraJson) {
    try {
      extra = JSON.parse(row.extraJson);
    } catch {
      extra = null;
    }
  }
  let subtitleLanguages: string[] | undefined;
  if (row.subtitleLanguagesJson) {
    try {
      const parsed = JSON.parse(row.subtitleLanguagesJson);
      if (Array.isArray(parsed)) {
        const clean = parsed.filter(
          (v): v is string => typeof v === "string" && v.trim().length > 0
        );
        if (clean.length > 0) subtitleLanguages = clean;
      }
    } catch {
      subtitleLanguages = undefined;
    }
  }
  const ytRef = extra?.sourceRef && "selection" in extra.sourceRef ? extra.sourceRef : undefined;
  return {
    ...item,
    ...(row.audioLanguage ? { audioLanguage: row.audioLanguage } : {}),
    ...(subtitleLanguages
      ? {
          subtitleLanguages,
          ...(item.subtitleLanguage ? {} : { subtitleLanguage: subtitleLanguages[0] }),
        }
      : {}),
    ...(typeof extra?.bandwidthBps === "number" && extra.bandwidthBps > 0
      ? { bandwidthBps: extra.bandwidthBps }
      : {}),
    ...(Array.isArray(extra?.subtitleTracks) && extra.subtitleTracks.length > 0
      ? { sourceSubtitleTracks: extra.subtitleTracks }
      : {}),
    ...(Array.isArray(extra?.audioTracks) && extra.audioTracks.length > 0
      ? { sourceAudioTracks: extra.audioTracks }
      : {}),
    ...(row.originalVersion ? { originalVersion: true } : {}),
    ...(row.audioDescription ? { audioDescription: true } : {}),
    ...(row.signLanguage ? { signLanguage: true } : {}),
    ...(row.clearSpeech ? { clearSpeech: true } : {}),
    ...(dimensions && !item.sourceVideoDimensions?.length
      ? { sourceVideoDimensions: dimensions }
      : {}),
    ...(ytRef
      ? {
          sourceRef: ytRef,
          ...(extra?.renditions ? { sourceRenditions: extra.renditions } : {}),
          ...(extra?.duration ? { duration: extra.duration } : {}),
          ...(extra?.fingerprint ? { sourceAssetFingerprint: extra.fingerprint } : {}),
          sourceAudioEvidence: {
            provider: "youtube" as const,
            videoId: ytRef.videoId,
            channelId: ytRef.channelId,
            language: "de" as const,
            mediaIdentity: extra?.fingerprint ?? mediaSourceIdentity(item.url_website, ytRef),
            selection: ytRef.selection,
          },
        }
      : {}),
  };
}

function applyLiveFacts(item: ApiResultItem, facts: SourceFacts): ApiResultItem {
  let extra: {
    sourceRef?: ApiResultItem["sourceRef"];
    renditions?: ApiResultItem["sourceRenditions"];
    fingerprint?: string;
    duration?: number;
    bandwidthBps?: number;
    subtitleTracks?: SourceSubtitleTrack[];
    audioTracks?: SourceAudioTrack[];
  } | null = null;
  if (facts.extraJson) {
    try {
      extra = JSON.parse(facts.extraJson);
    } catch {
      extra = null;
    }
  }
  const subtitleTracks = facts.subtitleTracks?.length
    ? facts.subtitleTracks
    : Array.isArray(extra?.subtitleTracks) && extra.subtitleTracks.length > 0
      ? extra.subtitleTracks
      : undefined;
  const audioTracks = facts.audioTracks?.length
    ? facts.audioTracks
    : Array.isArray(extra?.audioTracks) && extra.audioTracks.length > 0
      ? extra.audioTracks
      : undefined;
  return {
    ...item,
    ...(facts.audioLanguage !== null ? { audioLanguage: facts.audioLanguage } : {}),
    ...(facts.subtitleLanguage ? { subtitleLanguage: facts.subtitleLanguage } : {}),
    ...(facts.subtitleLanguages?.length ? { subtitleLanguages: facts.subtitleLanguages } : {}),
    ...(subtitleTracks ? { sourceSubtitleTracks: subtitleTracks } : {}),
    ...(audioTracks ? { sourceAudioTracks: audioTracks } : {}),
    ...(typeof extra?.bandwidthBps === "number" && extra.bandwidthBps > 0
      ? { bandwidthBps: extra.bandwidthBps }
      : {}),
    ...(facts.originalVersion !== undefined ? { originalVersion: facts.originalVersion } : {}),
    ...(facts.audioDescription ? { audioDescription: true } : {}),
    ...(facts.signLanguage ? { signLanguage: true } : {}),
    ...(facts.clearSpeech ? { clearSpeech: true } : {}),
    ...(facts.videoDimensions?.length ? { sourceVideoDimensions: facts.videoDimensions } : {}),
    ...(facts.sourceAvailability ? { sourceAvailability: facts.sourceAvailability } : {}),
    ...(facts.sourceAudioEvidence ? { sourceAudioEvidence: facts.sourceAudioEvidence } : {}),
    ...(facts.arteVerifiedVideoId ? { arteVerifiedVideoId: facts.arteVerifiedVideoId } : {}),
    ...(extra?.sourceRef ? { sourceRef: extra.sourceRef } : {}),
    ...(extra?.renditions ? { sourceRenditions: extra.renditions } : {}),
    ...(extra?.duration ? { duration: extra.duration } : {}),
    ...(extra?.fingerprint ? { sourceAssetFingerprint: extra.fingerprint } : {}),
  };
}

async function withFirewallTimeout<T>(
  operation: (signal: AbortSignal) => Promise<T>,
  timeoutMs: number,
  parentSignal?: AbortSignal
): Promise<T> {
  const controller = new AbortController();
  const onAbort = () => controller.abort();
  parentSignal?.addEventListener("abort", onAbort, { once: true });
  if (parentSignal?.aborted) controller.abort();

  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      operation(controller.signal),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          controller.abort();
          reject(new Error(`Source enrichment timeout after ${timeoutMs}ms`));
        }, timeoutMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
    parentSignal?.removeEventListener("abort", onAbort);
  }
}

/**
 * Error-firewalled parallel batch enrichment backed by persistent SourceEnrichment.
 * - Reads warm DB rows first (survives restarts with 0 external calls)
 * - Runs at bounded concurrency (default 5) with per-item timeout (default 4s)
 * - Isolates every failing/slow item: logs redacted error, sets short negative cooldown,
 *   and leaves the item neutral without ever breaking other items or throwing HTTP 503.
 */
export async function enrichSourceAudio(
  items: ApiResultItem[],
  budget?: HttpRequestBudget,
  options?: {
    concurrency?: number;
    timeoutMs?: number;
    signal?: AbortSignal;
    modules?: readonly SourceModule[];
  }
): Promise<Map<ApiResultItem, ApiResultItem[]>> {
  const output = new Map<ApiResultItem, ApiResultItem[]>();
  if (items.length === 0) return output;

  const activeModules = options?.modules ?? sourceModules;
  const concurrency = Math.max(1, Math.min(8, options?.concurrency ?? DEFAULT_BATCH_CONCURRENCY));
  const timeoutMs = options?.timeoutMs ?? DEFAULT_ITEM_TIMEOUT_MS;

  const renditionSlots = ["url_video_hd", "url_video", "url_video_low"] as const;
  const primaryUrls = items.map(primaryItemUrl);
  const allLookupUrls = items.flatMap((item, idx) => {
    const slots = renditionSlots.map((slot) => item[slot]).filter(Boolean);
    return slots.length > 0 ? slots : primaryUrls[idx] ? [primaryUrls[idx]] : [];
  });
  const storedByHash = await getStoredEnrichments(allLookupUrls);

  const queue: Array<{ item: ApiResultItem; url: string; hash: string }> = [];
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    const url = primaryUrls[i];
    const hash = url ? urlIdentityHash(url) : "";
    const mod = activeModules.find((candidate) => candidate.matches(item)) ?? genericSource;
    const activeSlots = renditionSlots.filter((slot) => Boolean(item[slot]));
    const distinctSlotUrls = new Set(activeSlots.map((slot) => item[slot]));

    // Multi-rendition items (e.g. ARTE/ARD rows carrying separate DE and FR slots) must preserve
    // per-slot separation on warm DB cache hits so non-German slots are never relabelled German.
    if (mod.enrichRenditions && distinctSlotUrls.size > 1) {
      const slotRows = activeSlots.map((slot) => {
        const slotUrl = item[slot];
        const slotCached = storedByHash.get(urlIdentityHash(slotUrl));
        return { slot, slotUrl, slotCached };
      });
      if (slotRows.some((entry) => entry.slotCached?.status === "unavailable")) {
        output.set(item, []);
        continue;
      }
      if (slotRows.every((entry) => entry.slotCached?.status === "ok")) {
        output.set(
          item,
          slotRows.map(({ slot, slotUrl, slotCached }) =>
            applyStoredFacts(
              {
                ...item,
                url_video_hd: slot === "url_video_hd" ? slotUrl : "",
                url_video: slot === "url_video" ? slotUrl : "",
                url_video_low: slot === "url_video_low" ? slotUrl : "",
              },
              slotCached!,
              slotUrl
            )
          )
        );
        continue;
      }
      if (!url || (hash && isInNegativeCooldown(hash))) {
        output.set(item, [item]);
        continue;
      }
      queue.push({ item, url, hash });
      continue;
    }

    const cached = hash ? storedByHash.get(hash) : undefined;
    if (cached && cached.status === "unavailable") {
      output.set(item, []);
      continue;
    }
    if (cached && cached.status === "ok") {
      output.set(item, [applyStoredFacts(item, cached, url)]);
      continue;
    }
    if (!url || (hash && isInNegativeCooldown(hash))) {
      output.set(item, [item]);
      continue;
    }
    queue.push({ item, url, hash });
  }

  let cursor = 0;
  async function worker() {
    while (cursor < queue.length) {
      const idx = cursor++;
      const entry = queue[idx];
      if (!entry) break;
      const { item, url, hash } = entry;
      const mod = activeModules.find((candidate) => candidate.matches(item)) ?? genericSource;
      try {
        const itemBudget =
          budget && budget.remainingAttempts > 0 && Date.now() < budget.deadlineAt
            ? budget
            : new HttpRequestBudget(6, Math.min(timeoutMs, 15_000));
        const enriched = await withFirewallTimeout(
          async (signal) => {
            const ctx: SourceEnrichmentContext = { budget: itemBudget, signal, timeoutMs };
            if (mod.enrichRenditions) {
              const expanded = await mod.enrichRenditions(item, ctx);
              if (expanded !== null) {
                if (expanded.length === 0) {
                  await saveStoredEnrichment(
                    url,
                    {
                      sourceModule: mod.id,
                      audioLanguage: null,
                      originalVersion: false,
                      audioDescription: false,
                      signLanguage: false,
                      clearSpeech: false,
                      status: "unavailable",
                    },
                    900
                  );
                  return [];
                }
                for (const row of expanded) {
                  const rowUrl = primaryItemUrl(row);
                  const dim = row.sourceVideoDimensions?.[0];
                  const availEndsAt =
                    row.sourceAvailability?.state === "declared_rights" &&
                    row.sourceAvailability.endsAt !== null
                      ? new Date(row.sourceAvailability.endsAt * 1000)
                      : null;
                  const rowExtra: Record<string, unknown> = {};
                  if (typeof row.bandwidthBps === "number" && row.bandwidthBps > 0) {
                    rowExtra.bandwidthBps = row.bandwidthBps;
                  }
                  if (row.sourceSubtitleTracks?.length) {
                    rowExtra.subtitleTracks = row.sourceSubtitleTracks;
                  }
                  if (row.sourceAudioTracks?.length) {
                    rowExtra.audioTracks = row.sourceAudioTracks;
                  }
                  await saveStoredEnrichment(rowUrl, {
                    sourceModule: mod.id,
                    audioLanguage: row.audioLanguage ?? null,
                    subtitleLanguage: row.subtitleLanguage ?? null,
                    subtitleLanguages: row.subtitleLanguages,
                    subtitleTracks: row.sourceSubtitleTracks,
                    audioTracks: row.sourceAudioTracks,
                    originalVersion: row.originalVersion ?? false,
                    audioDescription: row.audioDescription ?? false,
                    signLanguage: row.signLanguage ?? false,
                    clearSpeech: row.clearSpeech ?? false,
                    width: dim?.width ?? null,
                    height: dim?.height ?? null,
                    availableUntil: availEndsAt,
                    ...(Object.keys(rowExtra).length > 0
                      ? { extraJson: JSON.stringify(rowExtra) }
                      : {}),
                    status: "ok",
                  });
                }
                return expanded;
              }
              if (mod.id !== "generic") {
                const fallbackFacts = await genericSource.enrich(item, ctx);
                if (fallbackFacts) {
                  await saveStoredEnrichment(url, fallbackFacts);
                  return [applyLiveFacts(item, fallbackFacts)];
                }
              }
              return [item];
            }
            const facts = await mod.enrich(item, ctx);
            if (!facts) {
              if (mod.id !== "generic" && mod.id !== "youtube") {
                const fallbackFacts = await genericSource.enrich(item, ctx);
                if (fallbackFacts) {
                  await saveStoredEnrichment(url, fallbackFacts);
                  return [applyLiveFacts(item, fallbackFacts)];
                }
              }
              return [item];
            }
            await saveStoredEnrichment(url, facts);
            if (facts.status === "unavailable") return [];
            return [applyLiveFacts(item, facts)];
          },
          timeoutMs,
          options?.signal
        );
        output.set(item, enriched);
      } catch (error) {
        if (hash) markNegativeCooldown(hash);
        logger.warn("Sources", "Isolated source enrichment failure", {
          sourceModule: mod.id,
          ...describeError(error),
        });
        if (mod.id !== "generic") {
          try {
            const fallbackBudget = new HttpRequestBudget(4, Math.min(timeoutMs, 15_000));
            const fallbackFacts = await withFirewallTimeout(
              (signal) => genericSource.enrich(item, { budget: fallbackBudget, signal, timeoutMs }),
              timeoutMs,
              options?.signal
            );
            if (fallbackFacts) {
              await saveStoredEnrichment(url, fallbackFacts);
              output.set(item, [applyLiveFacts(item, fallbackFacts)]);
              continue;
            }
          } catch {
            /* Generic fallback failure stays isolated and leaves item neutral. */
          }
        }
        output.set(item, [item]);
      }
    }
  }

  await Promise.all(Array.from({ length: Math.min(concurrency, queue.length) }, () => worker()));
  return output;
}

/** Enrich candidate items for TV matching and apply the configured language policy. */
export async function enrichTvCandidates(
  items: ApiResultItem[],
  budget: HttpRequestBudget,
  policy: LanguagePolicy,
  _quality?: QualityPreference,
  _hlsEnabled?: boolean
): Promise<ApiResultItem[]> {
  const enrichedMap = await enrichSourceAudio(items, budget);
  const expanded = items.flatMap((item) => enrichedMap.get(item) ?? [item]);
  return selectLanguageVariants(expanded, policy);
}

/** Enrich matched TV episodes and filter by language policy + eligible renditions. */
export async function enrichTvMatches(
  matches: MatchedEpisodeInfo[],
  budget: HttpRequestBudget,
  policy: LanguagePolicy,
  quality: QualityPreference,
  hlsEnabled: boolean,
  _foreground = true
): Promise<MatchedEpisodeInfo[]> {
  const uniqueItems = [...new Set(matches.map((match) => match.item))];
  const enrichedMap = await enrichSourceAudio(uniqueItems, budget);
  const result: MatchedEpisodeInfo[] = [];
  for (const match of matches) {
    const candidates = selectLanguageVariants(enrichedMap.get(match.item) ?? [match.item], policy);
    for (const candidate of candidates) {
      const renditions = selectRenditions(candidate, quality, hlsEnabled);
      if (!renditions.length) continue;
      result.push({ ...match, item: candidate });
    }
  }
  return result;
}

/**
 * Revalidate stored provider audio evidence before worker-side MKV/MP4 language tagging.
 * Uses ARD Page-Gateway, ARTE rendition identity, or YouTube audio proof without legacy HbbTV OPA v3.
 */
export async function verifySourceAudio(
  expected: SourceAudioEvidence,
  url: string,
  budget: HttpRequestBudget,
  signal?: AbortSignal
): Promise<SourceAudioEvidence> {
  signal?.throwIfAborted();
  if (expected.provider === "youtube") {
    return verifyYoutubeAudio(expected, url, signal);
  }
  if (expected.provider === "arte_hbbtv") {
    if (!isArteProgressiveUrl(url) || mediaSourceIdentity(url) !== expected.mediaIdentity)
      throw decisionFailure("language", "source_evidence_mismatch", "conflicting");
    const filenameEdition = parseArteProgressiveEdition(url, expected.videoId);
    if (filenameEdition?.audioLanguage === expected.language) return expected;
    // Check persisted SourceEnrichment if URL filename lacks version code.
    const stored = await getStoredEnrichments([url]);
    const row = stored.get(urlIdentityHash(url));
    if (row && row.audioLanguage && isGermanLanguageCode(row.audioLanguage)) return expected;
    throw decisionFailure("language", "source_evidence_mismatch", "conflicting");
  }
  if (expected.provider === "zdf_media") {
    if (mediaSourceIdentity(url) !== expected.mediaIdentity)
      throw decisionFailure("language", "source_evidence_mismatch", "conflicting");
    const stored = await getStoredEnrichments([url]);
    const row = stored.get(urlIdentityHash(url));
    if (
      row &&
      row.sourceModule === "zdf" &&
      row.audioLanguage &&
      isGermanLanguageCode(row.audioLanguage) &&
      !row.audioDescription &&
      !row.signLanguage
    ) {
      return expected;
    }
    throw decisionFailure("language", "source_evidence_mismatch", "conflicting");
  }
  if (!isArdProgressiveMp4(url) || mediaSourceIdentity(url) !== expected.mediaIdentity)
    throw decisionFailure("language", "source_evidence_mismatch", "conflicting");
  const edition = ardEdition(await getArdMedia(expected.videoId, budget, signal), url);
  if (!edition || edition.audioLanguage !== expected.language)
    throw decisionFailure("language", "source_evidence_mismatch", "conflicting");
  return expected;
}

/** Generic HLS stream resolution dispatched across source modules implementing `resolveStream`. */
export async function resolveSourceStream(
  url: string,
  ctx: SourceEnrichmentContext & { maxHeight?: number }
): Promise<ResolvedStream | null> {
  for (const mod of sourceModules) {
    if (!mod.resolveStream) continue;
    const resolved = await mod.resolveStream(url, ctx);
    if (resolved) return resolved;
  }
  return null;
}

/** Dynamic status overview of all registered isolated source modules (ARD, ZDF, ARTE, SRF, YouTube, Generic). */
export async function getSourceModulesOverview() {
  return Promise.all(
    sourceModules.map(async (mod) => ({
      id: mod.id,
      name: mod.name,
      description: mod.description,
      supportsStreaming: Boolean(mod.supportsStreaming),
      status: mod.getStatus ? await mod.getStatus() : { enabled: true, healthy: true },
    }))
  );
}

/** Compatibility bridge for GET /api/providers backed directly by the 5 source modules. */
export async function getProvidersOverview() {
  const [mvEnabled, orfEnabled] = await Promise.all([
    getSetting("provider.mediathekview.enabled").then((v) => v !== "false"),
    getSetting("provider.orf.enabled").then((v) => v === "true"),
  ]);
  const [srfStatus, ytStatus] = await Promise.all([
    srfSource.getStatus!(),
    youtubeSource.getStatus!(),
  ]);
  return [
    {
      id: "mediathekview",
      name: "MediathekView (DE/AT/CH)",
      country: "DE",
      capabilities: {
        supportsHls: true,
        supportsDirectDownload: true,
        requiresProxy: false,
        hasOfficialApi: false,
      },
      status: { enabled: mvEnabled, healthy: true },
    },
    {
      id: "orf",
      name: "ORF ON (AT)",
      country: "AT",
      capabilities: {
        supportsHls: true,
        supportsDirectDownload: true,
        requiresProxy: true,
        hasOfficialApi: false,
      },
      status: { enabled: orfEnabled, healthy: true },
    },
    {
      id: "srf",
      name: srfSource.name,
      country: "CH",
      capabilities: {
        supportsHls: true,
        supportsDirectDownload: false,
        requiresProxy: true,
        hasOfficialApi: true,
      },
      status: srfStatus,
    },
    {
      id: "youtube",
      name: youtubeSource.name,
      country: "DE",
      capabilities: {
        supportsHls: false,
        supportsDirectDownload: true,
        requiresProxy: false,
        hasOfficialApi: false,
      },
      status: ytStatus,
    },
  ];
}

export function isItemGermanAudio(item: ApiResultItem): boolean {
  return classifyLanguageEdition(item).audioLanguage === "de";
}

import { z } from "zod";
import { fetchWithRetry, HttpRequestBudget } from "@/lib/fetch-retry";
import { readBoundedProviderJson } from "@/lib/bounded-provider-json";
import {
  sourceInstant,
  sourceAvailabilityState,
  type SourceAvailability,
} from "@/lib/content-dates";
import { describeError, logger } from "@/lib/logger";
import { getStreamHeight } from "@/lib/stream-url";
import type { ApiResultItem } from "@/types";
import type {
  ResolvedStream,
  SourceEnrichmentContext,
  SourceFacts,
  SourceModule,
  SourceSubtitleTrack,
} from "../types";
import { getStoredEnrichment, mediaSourceIdentity } from "../enrichment-store";
import {
  ardDimensions,
  ardEdition,
  ardSubtitleLanguageCodes,
  extractArdOriginalAudioTrack,
  extractArdSubtitles,
  fallbackArdCatalogueSubtitle,
  hasArdHlsHint,
  isArdHlsMediaEntry,
  isArdHlsUrl,
  isArdProgressiveMp4,
  mergeArdAudioTracks,
  mergeArdSubtitleTracks,
  normalizeArdLanguage,
} from "./media";
import { resolveArdHls, type ArdHlsResolution } from "./hls";

export { ardEdition, isArdHlsMediaEntry, isArdHlsUrl, isArdProgressiveMp4 } from "./media";

/** Extract exact ARD Mediathek item ID (base64url-encoded crid://) from website URL. */
export function ardVideoId(website: string): string | null {
  try {
    const url = new URL(website);
    if (
      url.protocol !== "https:" ||
      url.hostname !== "www.ardmediathek.de" ||
      url.port ||
      url.username ||
      url.password ||
      url.search ||
      url.hash
    )
      return null;
    if (!url.pathname.startsWith("/video/")) return null;
    const id = url.pathname.split("/").filter(Boolean).at(-1);
    if (!id || !/^[A-Za-z0-9_-]{16,2048}$/.test(id)) return null;
    const decoded = Buffer.from(id, "base64url").toString("utf8");
    return decoded.startsWith("crid://") && Buffer.from(decoded).toString("base64url") === id
      ? id
      : null;
  } catch {
    return null;
  }
}

const mediaSchema = z.object({
  url: z.string().max(16_384),
  mimeType: z.string(),
  audios: z
    .array(z.object({ languageCode: z.string().max(35), kind: z.string().max(64) }))
    .max(16)
    .default([]),
  maxHResolutionPx: z.unknown().optional(),
  maxVResolutionPx: z.unknown().optional(),
});

const subtitleSourceSchema = z.object({
  kind: z.string().max(64).nullish(),
  url: z.string().max(16_384),
});

const subtitleSchema = z.object({
  kind: z.string().max(64).nullish(),
  languageCode: z.string().max(35).nullish(),
  sources: z.array(subtitleSourceSchema).max(16).default([]),
});

export type ArdMedia = z.infer<typeof mediaSchema> & { originalLanguage: string | null };

// Tolerant schema: availableTo, mediaCollection and block flags may be null/missing without crashing.
const widgetSchema = z.object({
  id: z.string().max(2048),
  type: z.literal("player_ondemand"),
  blockedByLoginOnly: z.boolean().nullish(),
  blockedByFsk: z.boolean().nullish(),
  geoblocked: z.boolean().nullish(),
  availableTo: z.string().nullish(),
  mediaCollection: z
    .object({
      embedded: z
        .object({
          meta: z.object({ ovLanguageCode: z.string().max(35).nullish() }).nullish(),
          subtitles: z.array(subtitleSchema).max(32).default([]),
          streams: z
            .array(
              z.object({
                kind: z.string().max(64).nullish(),
                media: z.array(mediaSchema).max(200).default([]),
              })
            )
            .max(16)
            .default([]),
        })
        .nullish(),
    })
    .nullish(),
});

export interface ArdSourceData {
  media: ArdMedia[];
  subtitleTracks: SourceSubtitleTrack[];
  availability: SourceAvailability;
  availableUntil: Date | null;
}

/** Query ARD Page-Gateway tolerantly (handles availableTo: null, mediaCollection: null, block flags). */
export async function getArdSource(
  id: string,
  budget: HttpRequestBudget,
  signal?: AbortSignal
): Promise<ArdSourceData | null> {
  if (ardVideoId(`https://www.ardmediathek.de/video/${id}`) !== id)
    throw new Error("Invalid source identity");
  const response = await fetchWithRetry(
    `https://api.ardmediathek.de/page-gateway/pages/ard/item/${id}?embedded=true`,
    { headers: { Accept: "application/json" }, ...(signal ? { signal } : {}) },
    { requestBudget: budget, maxRetries: 0 }
  );
  if (response.status === 404 || response.status === 410) {
    void response.body?.cancel().catch(() => {});
    return null;
  }
  if (!response.ok) {
    void response.body?.cancel().catch(() => {});
    throw new Error("Source evidence unavailable");
  }
  const page = z
    .object({ widgets: z.array(z.unknown()).max(64) })
    .safeParse(await readBoundedProviderJson(response, budget.deadlineAt, 1024 * 1024, signal));
  if (!page.success) return null;

  const players = page.data.widgets.filter(
    (widget) =>
      widget && typeof widget === "object" && Reflect.get(widget, "type") === "player_ondemand"
  );
  if (players.length !== 1) return null;

  const parsed = widgetSchema.safeParse(players[0]);
  if (!parsed.success) return null;
  const player = parsed.data;
  if (player.id !== id || player.blockedByLoginOnly || player.blockedByFsk || player.geoblocked)
    return null;
  if (!player.mediaCollection?.embedded) return null;

  const until = sourceInstant(player.availableTo);
  const originalLanguage = normalizeArdLanguage(
    player.mediaCollection.embedded.meta?.ovLanguageCode
  );
  const media = player.mediaCollection.embedded.streams
    .filter((stream) => stream.kind === "main")
    .flatMap((stream) => stream.media)
    .map((entry) => ({ ...entry, originalLanguage }));
  const subtitleTracks = extractArdSubtitles(player.mediaCollection.embedded.subtitles);

  return {
    media,
    subtitleTracks,
    availableUntil: until !== null ? new Date(until * 1000) : null,
    availability:
      until === null || !media.length
        ? { state: "unknown" }
        : {
            state: "declared_rights",
            provenance: "ard_player",
            checkedAt: Date.now() / 1000,
            beginsAt: null,
            endsAt: until,
            urls: [...new Set(media.map((entry) => entry.url))],
          },
  };
}

export async function getArdMedia(
  id: string,
  budget: HttpRequestBudget,
  signal?: AbortSignal
): Promise<ArdMedia[]> {
  const source = await getArdSource(id, budget, signal);
  return (
    source?.media.filter((entry) =>
      ["unknown", "rights_current"].includes(
        sourceAvailabilityState(source.availability, entry.url)
      )
    ) ?? []
  );
}

async function tryInspectDeclaredHls(
  media: ArdMedia[],
  url: string,
  budget: HttpRequestBudget,
  signal?: AbortSignal
): Promise<ArdHlsResolution | null> {
  if (!isArdHlsUrl(url)) return null;
  if (!media.some((entry) => entry.url === url && isArdHlsMediaEntry(entry))) return null;
  try {
    return await resolveArdHls(url, budget, signal);
  } catch (error) {
    logger.warn("ARD", "HLS master manifest inspection failed; keeping Page-Gateway facts", {
      ...describeError(error),
    });
    return null;
  }
}

function mergeArdEditionAndHls(
  edition: ReturnType<typeof ardEdition>,
  hlsFacts: ArdHlsResolution | null
) {
  const audioLanguage = edition?.audioLanguage ?? hlsFacts?.language ?? null;
  const originalVersion = edition?.originalVersion ?? hlsFacts?.originalVersion ?? false;
  const audioDescription = edition?.audioDescription ?? hlsFacts?.audioDescription ?? false;
  const signLanguage = hlsFacts?.signLanguage ?? false;
  const clearSpeech = edition?.clearSpeech ?? hlsFacts?.clearSpeech ?? false;
  const hasEditionInfo =
    edition !== null || audioLanguage !== null || audioDescription || signLanguage || clearSpeech;
  return {
    audioLanguage,
    originalVersion,
    audioDescription,
    signLanguage,
    clearSpeech,
    hasEditionInfo,
  };
}

function buildArdAudioEvidence(
  id: string,
  url: string,
  audioLanguage: string | null,
  audioDescription: boolean,
  signLanguage: boolean
) {
  if (audioLanguage !== "de" || audioDescription || signLanguage) return undefined;
  return {
    provider: "ard_media" as const,
    videoId: id,
    language: "de",
    mediaIdentity: mediaSourceIdentity(url),
  };
}

export const ardSource: SourceModule = {
  id: "ard",
  name: "ARD Mediathek",
  description: "ARD-Verbund (Das Erste, BR, NDR, WDR, SWR, MDR, HR, RBB, SR, ONE)",
  supportsStreaming: true,
  matches(item: ApiResultItem): boolean {
    return ardVideoId(item.url_website) !== null;
  },
  async enrich(item: ApiResultItem, ctx: SourceEnrichmentContext): Promise<SourceFacts | null> {
    const id = ardVideoId(item.url_website);
    if (!id) return null;
    const budget = ctx.budget ?? new HttpRequestBudget(6, ctx.timeoutMs ?? 5_000);
    const source = await getArdSource(id, budget, ctx.signal);
    if (!source) return null;
    const urls = [item.url_video_hd, item.url_video, item.url_video_low].filter(Boolean);
    const primaryUrl =
      urls.find((url) => ardEdition(source.media, url) !== null) ??
      urls.find((url) => source.media.some((entry) => entry.url === url)) ??
      urls[0];
    if (!primaryUrl) return null;

    const edition = ardEdition(source.media, primaryUrl);
    const hlsFacts = await tryInspectDeclaredHls(source.media, primaryUrl, budget, ctx.signal);
    const merged = mergeArdEditionAndHls(edition, hlsFacts);

    const videoDimensions = urls
      .map((url) => {
        const dim = ardDimensions(source.media, url);
        return dim ? { url, ...dim } : null;
      })
      .filter((entry): entry is { url: string; width: number; height: number } => entry !== null);
    if (
      hlsFacts?.width &&
      hlsFacts?.height &&
      !videoDimensions.some((entry) => entry.url === primaryUrl)
    ) {
      videoDimensions.push({ url: primaryUrl, width: hlsFacts.width, height: hlsFacts.height });
    }

    const primaryDim = videoDimensions.find((d) => d.url === primaryUrl) ?? videoDimensions[0];
    const subtitleTracks = mergeArdSubtitleTracks(
      source.subtitleTracks,
      fallbackArdCatalogueSubtitle(item)
    );
    const subtitleLanguages = ardSubtitleLanguageCodes(
      subtitleTracks,
      hlsFacts?.subtitleLanguages ?? []
    );
    const audioEvidence = buildArdAudioEvidence(
      id,
      primaryUrl,
      merged.audioLanguage,
      merged.audioDescription,
      merged.signLanguage
    );
    const audioTracks = mergeArdAudioTracks(
      hlsFacts?.audioTracks,
      extractArdOriginalAudioTrack(source.media),
      primaryUrl,
      merged
    );

    const extraPayload: Record<string, unknown> = {};
    if (hlsFacts?.bandwidthBps && hlsFacts.bandwidthBps > 0) {
      extraPayload.bandwidthBps = hlsFacts.bandwidthBps;
    }
    if (subtitleTracks.length > 0) extraPayload.subtitleTracks = subtitleTracks;
    if (audioTracks.length > 0) extraPayload.audioTracks = audioTracks;

    return {
      sourceModule: "ard",
      audioLanguage: merged.audioLanguage,
      ...(subtitleLanguages[0] ? { subtitleLanguage: subtitleLanguages[0] } : {}),
      ...(subtitleLanguages.length > 0 ? { subtitleLanguages } : {}),
      ...(subtitleTracks.length > 0 ? { subtitleTracks } : {}),
      ...(audioTracks.length > 0 ? { audioTracks } : {}),
      originalVersion: merged.originalVersion,
      audioDescription: merged.audioDescription,
      signLanguage: merged.signLanguage,
      clearSpeech: merged.clearSpeech,
      width: primaryDim?.width ?? null,
      height: primaryDim?.height ?? null,
      videoDimensions,
      availableUntil: source.availableUntil,
      sourceAvailability: source.availability,
      ...(audioEvidence ? { sourceAudioEvidence: audioEvidence } : {}),
      ...(Object.keys(extraPayload).length > 0 ? { extraJson: JSON.stringify(extraPayload) } : {}),
      status: "ok",
    };
  },
  async enrichRenditions(
    item: ApiResultItem,
    ctx: SourceEnrichmentContext
  ): Promise<ApiResultItem[] | null> {
    const id = ardVideoId(item.url_website);
    if (!id) return null;
    const slots = ["url_video_hd", "url_video", "url_video_low"] as const;
    const isSupportedSlot = (url: string) => isArdProgressiveMp4(url) || isArdHlsUrl(url);
    if (!slots.some((slot) => item[slot] && isSupportedSlot(item[slot]))) return null;
    const budget = ctx.budget ?? new HttpRequestBudget(6, ctx.timeoutMs ?? 5_000);
    const source = await getArdSource(id, budget, ctx.signal);
    if (!source) return null;

    const subtitleTracks = mergeArdSubtitleTracks(
      source.subtitleTracks,
      fallbackArdCatalogueSubtitle(item)
    );
    const ovAudioTrack = extractArdOriginalAudioTrack(source.media);
    const output: ApiResultItem[] = [];
    for (const slot of slots) {
      const url = item[slot];
      if (!url || !isSupportedSlot(url)) continue;
      if (!source.media.some((entry) => entry.url === url)) continue;

      const edition = ardEdition(source.media, url);
      const declaredDim = ardDimensions(source.media, url);
      const hlsFacts = await tryInspectDeclaredHls(source.media, url, budget, ctx.signal);
      const merged = mergeArdEditionAndHls(edition, hlsFacts);

      const effectiveDim =
        declaredDim ??
        (hlsFacts?.width && hlsFacts?.height
          ? { width: hlsFacts.width, height: hlsFacts.height }
          : null);
      if (!merged.hasEditionInfo && !effectiveDim && !hlsFacts?.bandwidthBps) continue;

      const subtitleLanguages = ardSubtitleLanguageCodes(
        subtitleTracks,
        hlsFacts?.subtitleLanguages ?? []
      );
      const audioEvidence = buildArdAudioEvidence(
        id,
        url,
        merged.audioLanguage,
        merged.audioDescription,
        merged.signLanguage
      );
      const audioTracks = mergeArdAudioTracks(hlsFacts?.audioTracks, ovAudioTrack, url, merged);
      output.push({
        ...item,
        url_video_hd: slot === "url_video_hd" ? url : "",
        url_video: slot === "url_video" ? url : "",
        url_video_low: slot === "url_video_low" ? url : "",
        ...(merged.hasEditionInfo
          ? {
              ...(merged.audioLanguage !== null ? { audioLanguage: merged.audioLanguage } : {}),
              originalVersion: merged.originalVersion,
              audioDescription: merged.audioDescription,
              ...(merged.signLanguage ? { signLanguage: true } : {}),
              clearSpeech: merged.clearSpeech,
              ...(audioEvidence ? { sourceAudioEvidence: audioEvidence } : {}),
            }
          : {}),
        ...(effectiveDim ? { sourceVideoDimensions: [{ url, ...effectiveDim }] } : {}),
        ...(hlsFacts?.bandwidthBps ? { bandwidthBps: hlsFacts.bandwidthBps } : {}),
        ...(subtitleLanguages[0] ? { subtitleLanguage: subtitleLanguages[0] } : {}),
        ...(subtitleLanguages.length > 0 ? { subtitleLanguages } : {}),
        ...(subtitleTracks.length > 0 ? { sourceSubtitleTracks: subtitleTracks } : {}),
        ...(audioTracks.length > 0 ? { sourceAudioTracks: audioTracks } : {}),
        sourceAvailability: source.availability,
      });
    }
    return output.length ? output : null;
  },
  async resolveStream(url, ctx): Promise<ResolvedStream | null> {
    const hashHeight = getStreamHeight(url);
    const cleanUrl = hashHeight !== undefined ? url.split("#")[0] : url;
    if (!isArdHlsUrl(cleanUrl)) return null;
    const stored = await getStoredEnrichment(cleanUrl);
    if (stored && stored.sourceModule !== "ard") return null;
    if (!stored && !hasArdHlsHint(cleanUrl)) return null;
    const resolved = await resolveArdHls(
      cleanUrl,
      ctx.budget,
      ctx.signal,
      ctx.maxHeight ?? hashHeight
    );
    if (!resolved) return null;
    return {
      videoUrl: resolved.videoUrl,
      ...(resolved.audioUrl ? { audioUrl: resolved.audioUrl } : {}),
      ...(resolved.language === "de" ? { language: "de" as const } : {}),
      ...(resolved.width !== null ? { width: resolved.width } : {}),
      ...(resolved.height !== null ? { height: resolved.height } : {}),
      originalVersion: resolved.originalVersion,
      clearSpeech: resolved.clearSpeech,
      ...(resolved.secondaryAudio ? { secondaryAudio: resolved.secondaryAudio } : {}),
      ...(resolved.subtitleTracks.length > 0 ? { subtitleTracks: resolved.subtitleTracks } : {}),
    };
  },
  async isEnabled() {
    return true;
  },
  async getStatus() {
    return { enabled: true, healthy: true };
  },
};

import { z } from "zod";
import { readBoundedProviderJson, readBoundedProviderText } from "@/lib/bounded-provider-json";
import { sourceInstant, type SourceAvailability } from "@/lib/content-dates";
import { recordDecision } from "@/lib/decision-diagnostics-runtime";
import { fetchWithRetry, HttpRequestBudget } from "@/lib/fetch-retry";
import { parseHlsCodecsToSourceMediaCodecs, parseHlsMasterManifest } from "@/lib/hls-manifest";
import { isPrivateOrLoopbackHostname } from "@/lib/ip-safety";
import { classifyLanguageEdition, stableUrlIdentity } from "@/lib/language-editions";
import { normalizeLanguageIso639_1, normalizeLanguageIso639_2 } from "@/lib/languages";
import {
  isProbeableBroadcasterHls,
  isProbeableMp4,
  probeMp4MediaFacts,
} from "@/lib/mp4-audio-language";
import type { ApiResultItem } from "@/types";
import {
  DEFAULT_HTTP_ENRICHMENT_PROFILE,
  inferDirectSubtitleFormat,
  type SourceEnrichmentContext,
  type SourceFacts,
  type SourceMediaCodecs,
  type SourceModule,
  type SourceSubtitleTrack,
} from "../types";

const KIKA_API_BASE = "https://www.kika.de/_next-api/proxy/v1/videos";
const KIKA_MAX_BYTES = 1024 * 1024;
const KIKA_VIDEO_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{2,120}$/;

const kikaAssetSchema = z.object({
  url: z.string().max(16_384).optional(),
  frameWidth: z.number().int().positive().max(8192).nullish(),
  frameHeight: z.number().int().positive().max(8192).nullish(),
  hres: z.number().int().positive().max(8192).nullish(),
  vres: z.number().int().positive().max(8192).nullish(),
  profileName: z.string().max(120).nullish(),
  type: z.string().max(64).nullish(),
  audioDescription: z.boolean().nullish(),
  signLanguage: z.boolean().nullish(),
});

const kikaSubtitleSchema = z.object({
  url: z.string().max(16_384),
  language: z.string().max(32).nullish(),
  format: z.string().max(32).nullish(),
  hearingImpaired: z.boolean().nullish(),
});

const kikaVideoSchema = z.object({
  id: z.string().max(128).optional(),
  externalId: z.string().max(128).optional(),
  availableFrom: z.string().max(64).nullish(),
  availableTo: z.string().max(64).nullish(),
  expirationDate: z.string().max(64).nullish(),
  appearDate: z.string().max(64).nullish(),
  audioDescription: z.boolean().nullish(),
  signLanguage: z.boolean().nullish(),
  hasAudioDescription: z.boolean().nullish(),
  hasSignLanguage: z.boolean().nullish(),
  ttmlUrl: z.string().max(16_384).nullish(),
  webvttUrl: z.string().max(16_384).nullish(),
  videoSubtitle: z.string().max(16_384).nullish(),
  subtitles: z.array(kikaSubtitleSchema).max(16).nullish(),
  assets: z.array(kikaAssetSchema).max(64).nullish(),
});

const kikaAssetsEnvelopeSchema = z.object({
  assets: z.array(kikaAssetSchema).max(64).default([]),
  ttmlUrl: z.string().max(16_384).nullish(),
  webvttUrl: z.string().max(16_384).nullish(),
});

function isSafeHttpsUrl(raw: string | null | undefined): raw is string {
  if (!raw || /\s/.test(raw)) return false;
  try {
    const parsed = new URL(raw);
    return (
      parsed.protocol === "https:" &&
      !parsed.port &&
      !parsed.username &&
      !parsed.password &&
      !parsed.hash &&
      !isPrivateOrLoopbackHostname(parsed.hostname)
    );
  } catch {
    return false;
  }
}

/** Extract a canonical KiKA video external ID from `https://www.kika.de/...` video URLs. */
export function kikaVideoId(website: string): string | null {
  if (!website || /\s/.test(website)) return null;
  try {
    const url = new URL(website);
    const host = url.hostname.toLowerCase();
    if (
      url.protocol !== "https:" ||
      (host !== "www.kika.de" && host !== "kika.de") ||
      url.port ||
      url.username ||
      url.password
    ) {
      return null;
    }
    const segments = url.pathname
      .replace(/\.html$/i, "")
      .split("/")
      .filter(Boolean);
    if (segments.length === 0) return null;

    const videosIdx = segments.findIndex((seg) => seg.toLowerCase() === "videos");
    if (videosIdx !== -1 && segments[videosIdx + 1]) {
      const candidate = segments[videosIdx + 1];
      if (KIKA_VIDEO_ID_RE.test(candidate)) return candidate;
    }

    const last = segments.at(-1)!;
    if (/^video\d+$/i.test(last) && KIKA_VIDEO_ID_RE.test(last)) return last;
    return null;
  } catch {
    return null;
  }
}

function addSubtitleTrack(
  out: SourceSubtitleTrack[],
  seen: Set<string>,
  url: string | null | undefined,
  language = "deu",
  formatHint?: string | null,
  hearingImpaired?: boolean
): void {
  if (!isSafeHttpsUrl(url)) return;
  const key = stableUrlIdentity(url);
  if (seen.has(key)) return;
  seen.add(key);
  const isHls = /\.m3u8$/i.test(new URL(url).pathname);
  out.push({
    url,
    language: normalizeLanguageIso639_2(language) ?? "deu",
    format: isHls ? "hls" : inferDirectSubtitleFormat(url, formatHint),
    ...(hearingImpaired ? { hearingImpaired: true } : {}),
  });
}

async function fetchKikaJson(
  url: string,
  budget: HttpRequestBudget,
  signal?: AbortSignal
): Promise<{ status: number; data: unknown | null }> {
  if (signal?.aborted || budget.remainingAttempts <= 0 || Date.now() >= budget.deadlineAt) {
    return { status: 0, data: null };
  }
  const response = await fetchWithRetry(
    url,
    {
      redirect: "error",
      headers: { Accept: "application/json" },
      ...(signal ? { signal } : {}),
    },
    { requestBudget: budget, maxRetries: 0 }
  );
  if (response.status === 404 || response.status === 410) {
    void response.body?.cancel().catch(() => {});
    return { status: response.status, data: null };
  }
  if (!response.ok) {
    void response.body?.cancel().catch(() => {});
    return { status: response.status, data: null };
  }
  const data = await readBoundedProviderJson(response, budget.deadlineAt, KIKA_MAX_BYTES, signal);
  return { status: response.status, data };
}

async function probeKikaFallbackMedia(
  item: ApiResultItem,
  budget: HttpRequestBudget,
  signal?: AbortSignal
): Promise<{
  audioLanguage: string | null;
  width: number | null;
  height: number | null;
  url: string | null;
  mediaCodecs?: SourceMediaCodecs;
} | null> {
  const urls = [item.url_video_hd, item.url_video, item.url_video_low].filter(Boolean);
  for (const url of urls) {
    if (signal?.aborted || budget.remainingAttempts <= 0 || Date.now() >= budget.deadlineAt) break;
    if (isProbeableMp4(url)) {
      const probed = await probeMp4MediaFacts(url, budget, true, undefined, signal);
      if (probed.audioLanguage || probed.videoDimensions || probed.mediaCodecs) {
        return {
          audioLanguage: probed.audioLanguage,
          width: probed.videoDimensions?.width ?? null,
          height: probed.videoDimensions?.height ?? null,
          url,
          ...(probed.mediaCodecs ? { mediaCodecs: probed.mediaCodecs } : {}),
        };
      }
    } else if (isProbeableBroadcasterHls(url)) {
      const res = await fetchWithRetry(
        url,
        { redirect: "error", ...(signal ? { signal } : {}) },
        { requestBudget: budget, maxRetries: 0 }
      );
      if (!res.ok) {
        void res.body?.cancel().catch(() => {});
        continue;
      }
      const text = await readBoundedProviderText(res, budget.deadlineAt, KIKA_MAX_BYTES, signal);
      try {
        const manifest = parseHlsMasterManifest(text, url);
        const best = [...manifest.variants].sort(
          (a, b) => (b.height ?? 0) - (a.height ?? 0) || (b.bandwidth ?? 0) - (a.bandwidth ?? 0)
        )[0];
        if (best?.width && best?.height) {
          const mediaCodecs = parseHlsCodecsToSourceMediaCodecs(best.codecs);
          return {
            audioLanguage: "de",
            width: best.width,
            height: best.height,
            url,
            ...(mediaCodecs ? { mediaCodecs } : {}),
          };
        }
      } catch {
        continue;
      }
    }
  }
  return null;
}

/** Isolated KiKA source module using KiKA's public secret-free video JSON API + CDN probe fallback. */
export const kikaSource: SourceModule = {
  id: "kika",
  displayName: "KiKA",
  name: "KiKA",
  description: "KiKA-Mediathek (öffentliche KiKA-Video-API, Untertitel, Ablaufdaten & MP4/HLS)",
  supportsStreaming: false,
  enrichmentProfile: DEFAULT_HTTP_ENRICHMENT_PROFILE,
  canaryChannels: ["kika"],
  matches(item: ApiResultItem): boolean {
    if (/^ki\.?ka$/i.test(item.channel?.trim() ?? "")) return true;
    return kikaVideoId(item.url_website) !== null;
  },
  async enrich(item: ApiResultItem, ctx: SourceEnrichmentContext): Promise<SourceFacts | null> {
    if (!this.matches(item)) return null;
    const budget = ctx.budget ?? new HttpRequestBudget(6, ctx.timeoutMs ?? 5_000);
    const videoId = kikaVideoId(item.url_website);
    const titleEdition = classifyLanguageEdition({ ...item, audioLanguage: undefined });

    const subtitleTracks: SourceSubtitleTrack[] = [];
    const seenSubs = new Set<string>();
    let availableUntil: Date | null = null;
    let sourceAvailability: SourceAvailability | undefined;
    let apiWidth: number | null = null;
    let apiHeight: number | null = null;
    let apiUrl: string | null = null;
    let apiAd = false;
    let apiSign = false;
    let verifiedApi = false;

    const itemUrls = [item.url_video_hd, item.url_video, item.url_video_low].filter(Boolean);

    if (videoId) {
      const videoRes = await fetchKikaJson(
        `${KIKA_API_BASE}/${encodeURIComponent(videoId)}`,
        budget,
        ctx.signal
      );
      if (videoRes.status === 404 || videoRes.status === 410) {
        recordDecision("availability", "rights_expired", "unavailable");
        return {
          sourceModule: "kika",
          audioLanguage: null,
          originalVersion: false,
          audioDescription: false,
          signLanguage: false,
          clearSpeech: false,
          status: "unavailable",
        };
      }
      const parsedVideo = videoRes.data ? kikaVideoSchema.safeParse(videoRes.data) : null;
      if (parsedVideo?.success) {
        verifiedApi = true;
        const data = parsedVideo.data;
        const beginsAt = sourceInstant(data.availableFrom ?? data.appearDate);
        const endsAt = sourceInstant(data.expirationDate ?? data.availableTo);
        availableUntil = endsAt !== null ? new Date(endsAt * 1000) : null;

        let assets = data.assets ?? [];
        if (assets.length === 0) {
          const assetsRes = await fetchKikaJson(
            `${KIKA_API_BASE}/${encodeURIComponent(videoId)}/assets`,
            budget,
            ctx.signal
          );
          const parsedAssets = assetsRes.data
            ? kikaAssetsEnvelopeSchema.safeParse(assetsRes.data)
            : null;
          if (parsedAssets?.success) {
            assets = parsedAssets.data.assets;
            addSubtitleTrack(subtitleTracks, seenSubs, parsedAssets.data.webvttUrl, "deu", "vtt");
            addSubtitleTrack(subtitleTracks, seenSubs, parsedAssets.data.ttmlUrl, "deu", "ttml");
          }
        }

        const assetUrls = assets
          .map((a) => a.url)
          .filter((u): u is string => Boolean(u && isSafeHttpsUrl(u)));
        const allUrls = [...new Set([...itemUrls, ...assetUrls])];
        if ((beginsAt !== null || endsAt !== null) && allUrls.length > 0) {
          sourceAvailability = {
            state: "declared_rights",
            provenance: "kika_api",
            checkedAt: Date.now() / 1000,
            beginsAt,
            endsAt,
            urls: allUrls.slice(0, 200),
          };
        }
        if (endsAt !== null && endsAt <= Date.now() / 1000) {
          recordDecision("availability", "rights_expired", "unavailable");
          return {
            sourceModule: "kika",
            audioLanguage: null,
            originalVersion: false,
            audioDescription: false,
            signLanguage: false,
            clearSpeech: false,
            availableUntil,
            ...(sourceAvailability ? { sourceAvailability } : {}),
            status: "unavailable",
          };
        }

        addSubtitleTrack(subtitleTracks, seenSubs, data.webvttUrl, "deu", "vtt");
        addSubtitleTrack(subtitleTracks, seenSubs, data.ttmlUrl, "deu", "ttml");
        addSubtitleTrack(subtitleTracks, seenSubs, data.videoSubtitle, "deu");
        for (const sub of data.subtitles ?? []) {
          addSubtitleTrack(
            subtitleTracks,
            seenSubs,
            sub.url,
            sub.language ?? "deu",
            sub.format,
            Boolean(sub.hearingImpaired)
          );
        }

        // Only mark AD/DGS when the item itself (not merely an alternative companion asset) is AD/DGS.
        apiAd = Boolean(data.audioDescription);
        apiSign = Boolean(data.signLanguage);

        const rankedAssets = assets
          .map((asset) => ({
            url: asset.url ?? null,
            width: asset.frameWidth ?? asset.hres ?? null,
            height: asset.frameHeight ?? asset.vres ?? null,
            isSpecial: Boolean(asset.audioDescription || asset.signLanguage),
          }))
          .filter((a) => a.width && a.height)
          .sort(
            (a, b) =>
              Number(a.isSpecial) - Number(b.isSpecial) ||
              (b.height ?? 0) - (a.height ?? 0) ||
              (b.width ?? 0) - (a.width ?? 0)
          );
        if (rankedAssets[0]) {
          apiWidth = rankedAssets[0].width;
          apiHeight = rankedAssets[0].height;
          apiUrl = rankedAssets[0].url;
        }
      }
    }

    // Preserve Filmliste url_subtitle as fallback alongside API subtitles.
    addSubtitleTrack(subtitleTracks, seenSubs, item.url_subtitle, "deu");

    const probed =
      !apiWidth || !apiHeight ? await probeKikaFallbackMedia(item, budget, ctx.signal) : null;

    const width = apiWidth ?? probed?.width ?? null;
    const height = apiHeight ?? probed?.height ?? null;
    const dimUrl = itemUrls[0] ?? apiUrl ?? probed?.url ?? "";
    const videoDimensions =
      width && height && dimUrl ? [{ url: dimUrl, width, height }] : undefined;

    const originalVersion = titleEdition.originalVersion;
    const audioDescription = Boolean(apiAd || titleEdition.audioDescription);
    const signLanguage = Boolean(apiSign || titleEdition.signLanguage);
    const clearSpeech = titleEdition.clearSpeech;
    const audioLanguage =
      probed?.audioLanguage ??
      (verifiedApi && !originalVersion ? "de" : (item.audioLanguage ?? null));

    const subtitleLanguages = [
      ...new Set(
        subtitleTracks
          .map((t) => normalizeLanguageIso639_1(t.language))
          .filter((code): code is string => Boolean(code && code !== "und" && code !== "multi"))
      ),
    ];

    if (
      !audioLanguage &&
      !videoDimensions &&
      subtitleTracks.length === 0 &&
      !availableUntil &&
      !audioDescription &&
      !signLanguage
    ) {
      return null;
    }

    const extraPayload: Record<string, unknown> = {};
    if (subtitleTracks.length > 0) extraPayload.subtitleTracks = subtitleTracks;
    if (probed?.mediaCodecs) extraPayload.mediaCodecs = probed.mediaCodecs;

    return {
      sourceModule: "kika",
      audioLanguage,
      ...(subtitleLanguages[0] ? { subtitleLanguage: subtitleLanguages[0] } : {}),
      ...(subtitleLanguages.length > 0 ? { subtitleLanguages } : {}),
      ...(subtitleTracks.length > 0 ? { subtitleTracks } : {}),
      ...(probed?.mediaCodecs ? { mediaCodecs: probed.mediaCodecs } : {}),
      originalVersion,
      audioDescription,
      signLanguage,
      clearSpeech,
      width,
      height,
      ...(videoDimensions ? { videoDimensions } : {}),
      availableUntil,
      ...(sourceAvailability ? { sourceAvailability } : {}),
      ...(verifiedApi && videoId
        ? { verifiedProviderItemId: { sourceModule: "kika", id: videoId } }
        : {}),
      ...(Object.keys(extraPayload).length > 0 ? { extraJson: JSON.stringify(extraPayload) } : {}),
      status: "ok",
    };
  },
  async isEnabled() {
    return true;
  },
  async getStatus() {
    return { enabled: true, healthy: true };
  },
};

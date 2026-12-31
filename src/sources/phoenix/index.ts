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

const PHOENIX_RESPONSE_BASE = "https://www.phoenix.de/response/id";
const PHOENIX_PTMD_BASE = "https://api.zdf.de/tmd/2/ngplayer_2_5/vod/ptmd/phoenix";
const PHOENIX_MAX_BYTES = 1024 * 1024;

const phoenixAbsatzSchema = z
  .object({
    typ: z.string().max(64).optional(),
    basemedia: z.union([z.string().max(64), z.number().int().positive()]).nullish(),
    content: z.union([z.string().max(64), z.number().int().positive()]).nullish(),
    video_id: z.union([z.string().max(64), z.number().int().positive()]).nullish(),
  })
  .passthrough();

const phoenixResponseSchema = z
  .object({
    id: z.union([z.string().max(64), z.number().int().positive()]).optional(),
    enddatum: z.string().max(64).nullish(),
    offlineDate: z.string().max(64).nullish(),
    availableTo: z.string().max(64).nullish(),
    veroeffentlichungsdatum: z.string().max(64).nullish(),
    absatz: z.array(phoenixAbsatzSchema).max(64).optional(),
    subtitles: z
      .array(
        z.object({
          url: z.string().max(16_384),
          language: z.string().max(32).nullish(),
          format: z.string().max(32).nullish(),
        })
      )
      .max(16)
      .optional(),
  })
  .passthrough();

const phoenixPtmdSchema = z.object({
  status: z.object({ statusCode: z.string().max(32).optional() }).optional(),
  attributes: z
    .object({
      endDate: z.string().max(64).nullish(),
      startDate: z.string().max(64).nullish(),
    })
    .optional(),
  captions: z
    .array(
      z.object({
        uri: z.string().max(16_384),
        language: z.string().max(32).nullish(),
        format: z.string().max(32).nullish(),
      })
    )
    .max(16)
    .optional(),
  priorityList: z
    .array(
      z.object({
        formitaeten: z
          .array(
            z.object({
              qualities: z
                .array(
                  z.object({
                    width: z.number().int().positive().max(8192).nullish(),
                    height: z.number().int().positive().max(8192).nullish(),
                    audio: z
                      .object({
                        tracks: z
                          .array(
                            z.object({
                              uri: z.string().max(16_384),
                              language: z.string().max(32).nullish(),
                              class: z.string().max(32).nullish(),
                            })
                          )
                          .max(16),
                      })
                      .optional(),
                  })
                )
                .max(16)
                .optional(),
            })
          )
          .max(16)
          .optional(),
      })
    )
    .max(8)
    .optional(),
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

/** Extract numeric Phoenix CMS content ID from canonical `https://www.phoenix.de/...` URLs. */
export function phoenixContentId(website: string): string | null {
  if (!website || /\s/.test(website)) return null;
  try {
    const url = new URL(website);
    const host = url.hostname.toLowerCase();
    if (
      url.protocol !== "https:" ||
      (host !== "www.phoenix.de" && host !== "phoenix.de") ||
      url.port ||
      url.username ||
      url.password
    ) {
      return null;
    }
    const match =
      url.pathname.match(/-(?:a|s)-(\d{4,12})\.html$/i) ??
      url.pathname.match(/^\/response\/id\/(\d{4,12})\/?$/) ??
      url.pathname.match(/\/(\d{5,12})(?:\.html)?$/);
    return match ? match[1] : null;
  } catch {
    return null;
  }
}

function addSubtitleTrack(
  out: SourceSubtitleTrack[],
  seen: Set<string>,
  url: string | null | undefined,
  language = "deu",
  formatHint?: string | null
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
  });
}

async function fetchJson(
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
  const data = await readBoundedProviderJson(
    response,
    budget.deadlineAt,
    PHOENIX_MAX_BYTES,
    signal
  );
  return { status: response.status, data };
}

async function probePhoenixMedia(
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
      const text = await readBoundedProviderText(res, budget.deadlineAt, PHOENIX_MAX_BYTES, signal);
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

/** Isolated Phoenix source module using Phoenix's public CMS JSON + ZDF PTMD endpoints and CDN probing. */
export const phoenixSource: SourceModule = {
  id: "phoenix",
  displayName: "Phoenix",
  name: "Phoenix",
  description: "Phoenix-Mediathek (öffentliche Phoenix-CMS-/PTMD-JSON-API, Untertitel & MP4/HLS)",
  supportsStreaming: false,
  enrichmentProfile: DEFAULT_HTTP_ENRICHMENT_PROFILE,
  canaryChannels: ["phoenix"],
  matches(item: ApiResultItem): boolean {
    if (/^phoenix$/i.test(item.channel?.trim() ?? "")) return true;
    return phoenixContentId(item.url_website) !== null;
  },
  async enrich(item: ApiResultItem, ctx: SourceEnrichmentContext): Promise<SourceFacts | null> {
    if (!this.matches(item)) return null;
    const budget = ctx.budget ?? new HttpRequestBudget(6, ctx.timeoutMs ?? 5_000);
    const contentId = phoenixContentId(item.url_website);
    const titleEdition = classifyLanguageEdition({ ...item, audioLanguage: undefined });
    const itemUrls = [item.url_video_hd, item.url_video, item.url_video_low].filter(Boolean);

    const subtitleTracks: SourceSubtitleTrack[] = [];
    const seenSubs = new Set<string>();
    let beginsAt: number | null = null;
    let endsAt: number | null = null;
    let apiWidth: number | null = null;
    let apiHeight: number | null = null;
    let apiAudioLanguage: string | null = null;
    let verifiedApi = false;
    const declaredUrls = new Set<string>(itemUrls);

    if (contentId) {
      const cmsRes = await fetchJson(`${PHOENIX_RESPONSE_BASE}/${contentId}`, budget, ctx.signal);
      if (cmsRes.status === 404 || cmsRes.status === 410) {
        recordDecision("availability", "rights_expired", "unavailable");
        return {
          sourceModule: "phoenix",
          audioLanguage: null,
          originalVersion: false,
          audioDescription: false,
          signLanguage: false,
          clearSpeech: false,
          status: "unavailable",
        };
      }
      const parsedCms = cmsRes.data ? phoenixResponseSchema.safeParse(cmsRes.data) : null;
      if (parsedCms?.success) {
        verifiedApi = true;
        beginsAt = sourceInstant(parsedCms.data.veroeffentlichungsdatum);
        endsAt = sourceInstant(
          parsedCms.data.enddatum ?? parsedCms.data.offlineDate ?? parsedCms.data.availableTo
        );
        for (const sub of parsedCms.data.subtitles ?? []) {
          addSubtitleTrack(subtitleTracks, seenSubs, sub.url, sub.language ?? "deu", sub.format);
        }

        const basemediaRaw = parsedCms.data.absatz
          ?.map((block) => block.basemedia ?? block.content ?? block.video_id)
          .find((val) => val !== null && val !== undefined && String(val).trim().length > 0);
        const basemediaId = basemediaRaw !== undefined ? String(basemediaRaw).trim() : null;

        if (basemediaId && /^[A-Za-z0-9_-]{3,64}$/.test(basemediaId)) {
          const ptmdRes = await fetchJson(
            `${PHOENIX_PTMD_BASE}/${encodeURIComponent(basemediaId)}`,
            budget,
            ctx.signal
          );
          if (ptmdRes.status === 404 || ptmdRes.status === 410) {
            recordDecision("availability", "rights_expired", "unavailable");
            return {
              sourceModule: "phoenix",
              audioLanguage: null,
              originalVersion: false,
              audioDescription: false,
              signLanguage: false,
              clearSpeech: false,
              status: "unavailable",
            };
          }
          const parsedPtmd = ptmdRes.data ? phoenixPtmdSchema.safeParse(ptmdRes.data) : null;
          if (parsedPtmd?.success) {
            const ptmd = parsedPtmd.data;
            const statusCode = ptmd.status?.statusCode?.toLowerCase();
            if (statusCode === "notfound" || statusCode === "unavailable" || statusCode === "geo") {
              recordDecision("availability", "rights_expired", "unavailable");
              return {
                sourceModule: "phoenix",
                audioLanguage: null,
                originalVersion: false,
                audioDescription: false,
                signLanguage: false,
                clearSpeech: false,
                status: "unavailable",
              };
            }
            beginsAt ??= sourceInstant(ptmd.attributes?.startDate);
            endsAt = sourceInstant(ptmd.attributes?.endDate) ?? endsAt;
            for (const cap of ptmd.captions ?? []) {
              addSubtitleTrack(
                subtitleTracks,
                seenSubs,
                cap.uri,
                cap.language ?? "deu",
                cap.format
              );
            }
            for (const entry of ptmd.priorityList ?? []) {
              for (const form of entry.formitaeten ?? []) {
                for (const quality of form.qualities ?? []) {
                  for (const track of quality.audio?.tracks ?? []) {
                    if (isSafeHttpsUrl(track.uri)) declaredUrls.add(track.uri);
                    const lang = normalizeLanguageIso639_1(track.language ?? "");
                    if (lang && lang !== "und" && lang !== "multi" && !apiAudioLanguage) {
                      apiAudioLanguage = lang;
                    }
                  }
                  if (
                    quality.width &&
                    quality.height &&
                    (apiHeight === null || quality.height > apiHeight)
                  ) {
                    apiWidth = quality.width;
                    apiHeight = quality.height;
                  }
                }
              }
            }
          }
        }
      }
    }

    const availableUntil = endsAt !== null ? new Date(endsAt * 1000) : null;
    const allUrls = [...declaredUrls];
    const sourceAvailability: SourceAvailability | undefined =
      (beginsAt !== null || endsAt !== null) && allUrls.length > 0
        ? {
            state: "declared_rights",
            provenance: "phoenix_api",
            checkedAt: Date.now() / 1000,
            beginsAt,
            endsAt,
            urls: allUrls.slice(0, 200),
          }
        : undefined;

    if (endsAt !== null && endsAt <= Date.now() / 1000) {
      recordDecision("availability", "rights_expired", "unavailable");
      return {
        sourceModule: "phoenix",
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

    addSubtitleTrack(subtitleTracks, seenSubs, item.url_subtitle, "deu");

    const probed =
      !apiWidth || !apiHeight || !apiAudioLanguage
        ? await probePhoenixMedia(item, budget, ctx.signal)
        : null;

    const width = apiWidth ?? probed?.width ?? null;
    const height = apiHeight ?? probed?.height ?? null;
    const dimUrl = itemUrls[0] ?? probed?.url ?? "";
    const videoDimensions =
      width && height && dimUrl ? [{ url: dimUrl, width, height }] : undefined;

    const originalVersion = titleEdition.originalVersion;
    const audioDescription = titleEdition.audioDescription;
    const signLanguage = titleEdition.signLanguage;
    const clearSpeech = titleEdition.clearSpeech;
    const audioLanguage =
      apiAudioLanguage ??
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
      sourceModule: "phoenix",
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
      ...(verifiedApi && contentId
        ? { verifiedProviderItemId: { sourceModule: "phoenix", id: contentId } }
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

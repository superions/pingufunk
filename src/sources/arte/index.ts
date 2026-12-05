import { z } from "zod";
import { fetchWithRetry, HttpRequestBudget } from "@/lib/fetch-retry";
import { readBoundedProviderJson, readBoundedProviderText } from "@/lib/bounded-provider-json";
import { parseHlsMasterManifest, type HlsMediaTrack } from "@/lib/hls-manifest";
import { isProbeableMp4, probeMp4MediaFacts } from "@/lib/mp4-audio-language";
import { getStreamHeight } from "@/lib/stream-url";
import { isGermanLanguageCode } from "@/lib/language-policy";
import { normalizeLanguageIso639_2 } from "@/lib/languages";
import {
  sourceInstant,
  sourceAvailabilityState,
  type SourceAvailability,
} from "@/lib/content-dates";
import { hasSharedTopicSeriesEvidence, isSharedSeriesTopic } from "@/services/ruleset-identity";
import { stableUrlIdentity } from "@/services/language-editions";
import { queryMediathekView, MEDIATHEK_VIEW_MAX_PAGE_SIZE } from "@/lib/mediathek-client";
import { recordDecision } from "@/server/decision-diagnostics";
import type { ApiResultItem, TvdbData } from "@/types";
import type { ResolvedStream, SourceEnrichmentContext, SourceFacts, SourceModule } from "../types";
import { mediaSourceIdentity } from "../enrichment-store";

const VIDEO_ID_PATTERN = /^\d{6}-\d{3}-[AF]$/;

/** Extract ARTE programme ID (e.g. 123456-001-A) from an official arte.tv URL. */
export function arteVideoId(website: string): string | null {
  try {
    const url = new URL(website);
    if (
      url.protocol !== "https:" ||
      !["arte.tv", "www.arte.tv"].includes(url.hostname) ||
      url.port ||
      url.username ||
      url.password
    )
      return null;
    const id = url.pathname.match(/^\/(?:de|fr|en|es|it|pl)\/videos\/([^/]+)(?:\/|$)/)?.[1];
    return id && VIDEO_ID_PATTERN.test(id) ? id : null;
  } catch {
    return null;
  }
}

/** Syntax check for progressive ARTE MP4 URLs without restrictive CDN allowlists. */
export function isArteProgressiveUrl(raw: string): boolean {
  try {
    const url = new URL(raw);
    return (
      url.protocol === "https:" &&
      !url.port &&
      !url.username &&
      !url.password &&
      !url.hash &&
      /\.mp4$/i.test(url.pathname) &&
      /\/\d{6}-\d{3}-[A-Z]_/.test(url.pathname)
    );
  } catch {
    return false;
  }
}

/** Parse anchored ARTE version codes (VA, VF, VOA, VA-STA, VAAUD, etc.). */
export function parseArteVersion(code: string) {
  const match =
    /^V(O?)(A|F|E\[(?:ANG|ESP|ITA|POL)\]|EU)?(AUD)?(?:-ST(M?)(A|F|E\[(?:ANG|ESP|ITA|POL)\]|EU))?$/.exec(
      code
    );
  if (!match) return null;
  const language = (value: string | undefined) => {
    const languages: Record<string, string> = {
      A: "de",
      F: "fr",
      "E[ANG]": "en",
      "E[ESP]": "es",
      "E[ITA]": "it",
      "E[POL]": "pl",
      EU: "mul",
    };
    return value ? (languages[value] ?? null) : null;
  };
  return {
    audioLanguage: language(match[2]),
    originalVersion: match[1] === "O",
    audioDescription: match[3] === "AUD",
    subtitleLanguage: language(match[5]),
  };
}

/** Decode ARTE rendition version token from an official MP4 filename (e.g. VA-STA -> German audio, NOT subbed). */
export function parseArteProgressiveEdition(raw: string, videoId?: string) {
  if (!isArteProgressiveUrl(raw)) return null;
  const url = new URL(raw);
  const match = url.pathname.match(/\/(\d{6}-\d{3})-[A-Z]_[A-Z]+_\d+_([^_]+)_\d+_MP4-/);
  if (!match) return null;
  if (videoId && match[1] !== videoId.slice(0, 10)) return null;
  return parseArteVersion(match[2]);
}

/** Explicit HLS LANGUAGE wins over version tokens; version codes only fill missing/und languages. */
export function arteHlsAudioMetadata(language: string | undefined, characteristics = "") {
  const version = characteristics
    .split(",")
    .map((value) => value.trim())
    .find((value) => value.startsWith("tv.arte.audio.version."))
    ?.slice("tv.arte.audio.version.".length);
  const parts = version?.split("-") ?? [];
  const complete = parseArteVersion((version ?? "").toUpperCase());
  const mapped = complete ?? parseArteVersion((parts[0] ?? "").toUpperCase());
  const declared = language?.trim();
  const explicitLang = declared && !/^(?:und|unknown)$/i.test(declared) ? declared : null;
  const audioLanguage =
    explicitLang ??
    complete?.audioLanguage ??
    (parts.length > 1 ? parts.at(-1) : null) ??
    mapped?.audioLanguage ??
    null;
  // When explicit German audio is present, do not mark it OV just because a version token says voa-deu.
  const isGermanAudio = isGermanLanguageCode(audioLanguage);
  return {
    audioLanguage,
    originalVersion: explicitLang && isGermanAudio ? false : (mapped?.originalVersion ?? false),
    audioDescription: mapped?.audioDescription ?? false,
  };
}

/** Any valid HTTPS ARTE HLS manifest URL — no restrictive Akamai host allowlist. */
export function isArteHls(value: string, programmeId?: string): boolean {
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" || url.username || url.password || url.port) return false;
    const match = url.pathname.match(/(\d{6}-\d{3})-[A-Z]\.m3u8$/i);
    if (!match) return false;
    const isArteHostOrPath =
      /arte/i.test(url.hostname) || /^\/api\/manifest\/v1\/Generate\//i.test(url.pathname);
    if (!isArteHostOrPath) return false;
    return !programmeId || match[1] === programmeId.slice(0, 10);
  } catch {
    return false;
  }
}

/**
 * Parse an ARTE HLS master manifest via the shared RFC-8216 parser.
 * - Accepts any valid HTTPS rendition host (no Akamai lock)
 * - Explicit LANGUAGE="de" wins over version codes
 * - Deterministic selection when multiple German audio tracks exist (Standard > Clear Speech, AD excluded)
 * - Video codecs are not restricted to avc1.*
 */
export function parseArteHls(text: string, master: string, maximumHeight?: number) {
  if (!isArteHls(master)) throw Error("Invalid ARTE manifest");
  let manifest;
  try {
    manifest = parseHlsMasterManifest(text, master, { requireM3u8Renditions: true });
  } catch (error) {
    const message = error instanceof Error ? error.message : "";
    if (message.includes("#EXTM3U")) throw Error("Invalid ARTE manifest");
    throw Error("Invalid ARTE rendition");
  }

  const germanAudio = manifest.audioTracks.filter((track) => {
    if (!track.uri) return false;
    const characteristics = track.characteristics.join(",");
    const meta = arteHlsAudioMetadata(track.language ?? undefined, characteristics);
    return (
      isGermanLanguageCode(meta.audioLanguage) &&
      !meta.audioDescription &&
      !track.describesVideo &&
      !/audiodeskription|hörfilm/i.test(`${characteristics},${track.name}`)
    );
  });

  const isClearSpeech = (track: HlsMediaTrack) =>
    track.enhancesSpeech ||
    /enhances-speech-intelligibility|klare\s+sprache/i.test(
      `${track.characteristics.join(",")},${track.name}`
    );

  const standardAudio = germanAudio.filter((track) => !isClearSpeech(track));
  const preferredPool = standardAudio.length ? standardAudio : germanAudio;
  if (!preferredPool.length) throw Error("German standard audio unavailable");

  // Deterministic choice across multiple German tracks (DEFAULT=YES first, then URI order).
  const rankedAudio = [...preferredPool].sort((a, b) => {
    const defA = a.isDefault ? 0 : 1;
    const defB = b.isDefault ? 0 : 1;
    return defA - defB || (a.uri ?? "").localeCompare(b.uri ?? "");
  });
  const chosenAudio = rankedAudio[0];
  const audioUrl = chosenAudio.uri!;
  const matchingGroups = new Set(
    preferredPool
      .filter((track) => track.uri === audioUrl || track.groupId === chosenAudio.groupId)
      .map((track) => track.groupId)
      .filter(Boolean)
  );

  const videos = manifest.variants
    .filter((variant) => {
      if (variant.width === null || variant.height === null) return false;
      if (
        variant.audioGroupId &&
        matchingGroups.size > 0 &&
        !matchingGroups.has(variant.audioGroupId)
      ) {
        return false;
      }
      return variant.height <= (maximumHeight ?? 65_536);
    })
    .map((variant) => ({
      videoUrl: variant.uri,
      width: variant.width!,
      height: variant.height!,
    }))
    .sort(
      (a, b) => b.height - a.height || b.width - a.width || a.videoUrl.localeCompare(b.videoUrl)
    );

  if (!videos.length) throw Error("ARTE video rendition unavailable");
  const audioMeta = arteHlsAudioMetadata(
    chosenAudio.language ?? undefined,
    chosenAudio.characteristics.join(",")
  );
  // Optional verified non-German original audio track for dual-audio MKV (E2.2); never AD/DGS.
  const secondaryCandidate = manifest.audioTracks
    .filter((track) => {
      if (!track.uri || track.uri === audioUrl || track.describesVideo) return false;
      const characteristics = track.characteristics.join(",");
      const meta = arteHlsAudioMetadata(track.language ?? undefined, characteristics);
      if (
        !meta.audioLanguage ||
        isGermanLanguageCode(meta.audioLanguage) ||
        meta.audioDescription ||
        /audiodeskription|hörfilm|gebärdensprache|\bdgs\b/i.test(`${characteristics},${track.name}`)
      ) {
        return false;
      }
      return true;
    })
    .sort((a, b) => {
      const defA = a.isDefault ? 0 : 1;
      const defB = b.isDefault ? 0 : 1;
      return defA - defB || (a.uri ?? "").localeCompare(b.uri ?? "");
    })[0];
  const secondaryMeta = secondaryCandidate
    ? arteHlsAudioMetadata(
        secondaryCandidate.language ?? undefined,
        secondaryCandidate.characteristics.join(",")
      )
    : null;
  const secondaryLang2 = secondaryMeta?.audioLanguage
    ? normalizeLanguageIso639_2(secondaryMeta.audioLanguage)
    : null;
  return {
    ...videos[0],
    audioUrl,
    originalVersion: audioMeta.originalVersion,
    clearSpeech: isClearSpeech(chosenAudio),
    ...(secondaryCandidate?.uri && secondaryLang2
      ? {
          secondaryAudio: {
            url: secondaryCandidate.uri,
            language: secondaryLang2,
            ...(secondaryCandidate.name ? { title: secondaryCandidate.name } : {}),
          },
        }
      : {}),
  };
}

export async function resolveArteHls(
  master: string,
  budget = new HttpRequestBudget(),
  signal?: AbortSignal,
  maximumHeight: number | undefined = getStreamHeight(master)
) {
  if (!isArteHls(master)) throw Error("Invalid ARTE manifest");
  const response = await fetchWithRetry(
    master.split("#")[0],
    { signal },
    { requestBudget: budget, maxRetries: 0 }
  );
  if (!response.ok) {
    void response.body?.cancel().catch(() => {});
    throw Error("ARTE manifest unavailable");
  }
  return parseArteHls(
    await readBoundedProviderText(response, budget.deadlineAt, 1024 * 1024, signal),
    master,
    maximumHeight
  );
}

const playerSchema = z.object({
  data: z.object({
    attributes: z.object({
      live: z.boolean().optional(),
      restriction: z
        .object({
          geoblocking: z.object({ restrictedArea: z.boolean().optional() }).optional(),
        })
        .optional(),
      rights: z.object({ begin: z.string().optional(), end: z.string().optional() }).optional(),
      metadata: z.object({
        providerId: z.string(),
        title: z.string(),
        subtitle: z.string().optional(),
        link: z.object({ url: z.string() }),
        duration: z.object({ seconds: z.number().positive().finite() }),
      }),
      streams: z
        .array(
          z.object({
            protocol: z.string(),
            url: z.string(),
            width: z.unknown().optional(),
            height: z.unknown().optional(),
            versions: z
              .array(z.object({ eStat: z.object({ ml5: z.string() }) }))
              .min(1)
              .max(8),
          })
        )
        .max(200),
    }),
  }),
});

function extractCoordinates(title: string): string | null {
  const numbered =
    /\bS(\d{1,3})\s*E(\d{1,4})\b/i.exec(title) ??
    /\bStaffel\s+(\d{1,3})\s*[,/:–-]?\s*(?:Folge|Episode)\s+(\d{1,4})\b/i.exec(title);
  if (numbered) return `season:${Number(numbered[1])}:episode:${Number(numbered[2])}`;
  const part = /\((\d{1,4})\s*\/\s*(\d{1,4})\)/.exec(title);
  if (part && Number(part[1]) > 0 && Number(part[1]) <= Number(part[2]))
    return `part:${Number(part[1])}:total:${Number(part[2])}`;
  return null;
}

/** Resolve ARTE Player v2 editions for shared-topic series candidates. */
export async function resolveArteSeriesEditions(
  items: ApiResultItem[],
  show: TvdbData,
  budget: HttpRequestBudget
): Promise<ApiResultItem[] | null> {
  if (!Number.isSafeInteger(show.id) || show.id <= 0) return null;
  const groups = new Map<string, ApiResultItem[]>();
  const output: ApiResultItem[] = [];
  for (const item of items) {
    const id = arteVideoId(item.url_website);
    if (!id || !isSharedSeriesTopic(item.topic)) {
      output.push(item);
      continue;
    }
    if (!hasSharedTopicSeriesEvidence(item, show)) continue;
    groups.set(id, [...(groups.get(id) ?? []), item]);
  }
  try {
    for (const [id, candidates] of [...groups].sort(([a], [b]) => a.localeCompare(b))) {
      const response = await fetchWithRetry(
        `https://api.arte.tv/api/player/v2/config/de/${id}`,
        { headers: { Accept: "application/json" } },
        { requestBudget: budget }
      );
      if (response.status === 404 || response.status === 410) {
        void response.body?.cancel().catch(() => {});
        continue;
      }
      if (!response.ok) {
        void response.body?.cancel().catch(() => {});
        return null;
      }
      const {
        data: { attributes },
      } = playerSchema.parse(
        await readBoundedProviderJson(response, budget.deadlineAt, 1024 * 1024)
      );
      const { metadata, rights } = attributes;
      if (metadata.providerId !== id || arteVideoId(metadata.link.url) !== id) return null;
      if (attributes.live || attributes.restriction?.geoblocking?.restrictedArea) continue;
      const checkedAt = Date.now() / 1000;
      const beginsAt = sourceInstant(rights?.begin);
      const endsAt = sourceInstant(rights?.end);
      if (
        (rights?.begin !== undefined && beginsAt === null) ||
        (rights?.end !== undefined && endsAt === null) ||
        (beginsAt !== null && endsAt !== null && beginsAt > endsAt)
      ) {
        recordDecision("availability", "rights_conflict", "conflicting");
        return null;
      }
      const sourceAvailability: SourceAvailability =
        beginsAt === null && endsAt === null
          ? { state: "unknown" }
          : {
              state: "declared_rights",
              provenance: "arte_player",
              checkedAt,
              beginsAt,
              endsAt,
              urls: attributes.streams.map((s) => s.url),
            };
      const base = candidates[0];
      const titleParts = [metadata.title, metadata.subtitle].filter(Boolean).join(" - ");
      const baseCoord = extractCoordinates(base.title);
      const nextCoord = extractCoordinates(titleParts);
      if (baseCoord && nextCoord && baseCoord !== nextCoord) continue;

      const byUrl = new Map<string, ApiResultItem>();
      for (const stream of attributes.streams) {
        if (sourceAvailabilityState(sourceAvailability, stream.url) === "expired") continue;
        const version = parseArteVersion(stream.versions[0].eStat.ml5);
        if (!version?.audioLanguage) continue;
        const key = stableUrlIdentity(stream.url);
        const dim =
          typeof stream.width === "number" &&
          typeof stream.height === "number" &&
          stream.width > 0 &&
          stream.height > 0
            ? [{ url: stream.url, width: stream.width, height: stream.height }]
            : undefined;
        byUrl.set(key, {
          ...base,
          title: titleParts || base.title,
          duration: Math.round(metadata.duration.seconds),
          url_website: metadata.link.url,
          url_video: stream.url,
          url_video_hd: "",
          url_video_low: "",
          audioLanguage: version.audioLanguage,
          subtitleLanguage: version.subtitleLanguage,
          originalVersion: version.originalVersion,
          audioDescription: version.audioDescription,
          arteVerifiedVideoId: id,
          sourceAvailability,
          ...(dim ? { sourceVideoDimensions: dim } : {}),
          ...(version.audioLanguage === "de"
            ? {
                sourceAudioEvidence: {
                  provider: "arte_hbbtv",
                  videoId: id,
                  language: "de",
                  mediaIdentity: mediaSourceIdentity(stream.url),
                },
              }
            : {}),
        });
      }
      if (byUrl.size > 0) {
        output.push(...byUrl.values());
      } else {
        output.push(...candidates);
      }
    }
    return output;
  } catch {
    return null;
  }
}

/** Query supplementary ARTE titles for shared-topic series when catalogue rows are French-only. */
export async function findArteCatalogueEditions(
  items: ApiResultItem[],
  budget: HttpRequestBudget
): Promise<ApiResultItem[] | null> {
  const needsLookup = items.filter((item) => {
    const id = arteVideoId(item.url_website);
    return id && isSharedSeriesTopic(item.topic) && /\/fr\/videos\//i.test(item.url_website);
  });
  if (!needsLookup.length) return items;
  const titles = [...new Set(needsLookup.map((item) => item.title.trim()).filter(Boolean))].slice(
    0,
    5
  );
  const extra: ApiResultItem[] = [];
  for (const title of titles) {
    const page = await queryMediathekView(
      [{ fields: ["title"], query: title }],
      MEDIATHEK_VIEW_MAX_PAGE_SIZE,
      { requestBudget: budget }
    );
    if (page === null) return null;
    extra.push(...page);
  }
  return [...items, ...extra];
}

export const arteSource: SourceModule = {
  id: "arte",
  name: "ARTE Mediathek",
  description: "ARTE Player v2 & Multi-Audio HLS Manifeste",
  supportsStreaming: true,
  matches(item: ApiResultItem): boolean {
    if (arteVideoId(item.url_website) !== null) return true;
    const urls = [item.url_video_hd, item.url_video, item.url_video_low].filter(Boolean);
    return urls.some((url) => isArteHls(url) || isArteProgressiveUrl(url));
  },
  async enrich(item: ApiResultItem, ctx: SourceEnrichmentContext): Promise<SourceFacts | null> {
    const id = arteVideoId(item.url_website);
    const urls = [item.url_video_hd, item.url_video, item.url_video_low].filter(Boolean);
    const hlsUrl = urls.find((url) => isArteHls(url, id ?? undefined));
    if (hlsUrl) {
      const budget = ctx.budget ?? new HttpRequestBudget(4, ctx.timeoutMs ?? 5_000);
      const parsed = await resolveArteHls(hlsUrl, budget, ctx.signal);
      return {
        sourceModule: "arte",
        audioLanguage: "de",
        originalVersion: parsed.originalVersion,
        audioDescription: false,
        signLanguage: false,
        clearSpeech: parsed.clearSpeech,
        width: parsed.width,
        height: parsed.height,
        videoDimensions: [{ url: hlsUrl, width: parsed.width, height: parsed.height }],
        arteVerifiedVideoId: id ?? undefined,
        status: "ok",
      };
    }

    const progressive = urls.find((url) => isArteProgressiveUrl(url));
    if (progressive) {
      const edition = parseArteProgressiveEdition(progressive, id ?? undefined);
      if (edition?.audioLanguage) {
        let dim: { width: number; height: number } | null = null;
        if (isProbeableMp4(progressive)) {
          try {
            const probeBudget = ctx.budget ?? new HttpRequestBudget(4, ctx.timeoutMs ?? 4_000);
            const probed = await probeMp4MediaFacts(
              progressive,
              probeBudget,
              true,
              undefined,
              ctx.signal
            );
            dim = probed.videoDimensions;
          } catch {
            /* Keep filename-derived edition even when range probe is unavailable. */
          }
        }
        return {
          sourceModule: "arte",
          audioLanguage: edition.audioLanguage,
          subtitleLanguage: edition.subtitleLanguage,
          originalVersion: edition.originalVersion,
          audioDescription: edition.audioDescription,
          signLanguage: false,
          clearSpeech: false,
          width: dim?.width ?? null,
          height: dim?.height ?? null,
          ...(dim ? { videoDimensions: [{ url: progressive, ...dim }] } : {}),
          arteVerifiedVideoId: id ?? undefined,
          ...(edition.audioLanguage === "de" && id
            ? {
                sourceAudioEvidence: {
                  provider: "arte_hbbtv",
                  videoId: id,
                  language: "de",
                  mediaIdentity: mediaSourceIdentity(progressive),
                },
              }
            : {}),
          status: "ok",
        };
      }
    }

    // Fallback to ARTE Player v2 API (no HbbTV OPA v3 404 endpoint).
    if (!id) return null;
    const budget = ctx.budget ?? new HttpRequestBudget(4, ctx.timeoutMs ?? 5_000);
    const response = await fetchWithRetry(
      `https://api.arte.tv/api/player/v2/config/de/${id}`,
      { headers: { Accept: "application/json" }, ...(ctx.signal ? { signal: ctx.signal } : {}) },
      { requestBudget: budget, maxRetries: 0 }
    );
    if (response.status === 404 || response.status === 410) {
      void response.body?.cancel().catch(() => {});
      return null;
    }
    if (!response.ok) {
      void response.body?.cancel().catch(() => {});
      throw new Error(`ARTE Player v2 returned HTTP ${response.status}`);
    }
    const parsed = playerSchema.safeParse(
      await readBoundedProviderJson(response, budget.deadlineAt, 1024 * 1024, ctx.signal)
    );
    if (!parsed.success) return null;
    const attrs = parsed.data.data.attributes;
    if (attrs.metadata.providerId !== id) return null;
    const matchedStream =
      attrs.streams.find((stream) =>
        urls.some((u) => stableUrlIdentity(u) === stableUrlIdentity(stream.url))
      ) ?? attrs.streams[0];
    if (!matchedStream) return null;
    const version = parseArteVersion(matchedStream.versions[0].eStat.ml5);
    if (!version?.audioLanguage) return null;
    const endsAt = sourceInstant(attrs.rights?.end);
    const width = typeof matchedStream.width === "number" ? matchedStream.width : null;
    const height = typeof matchedStream.height === "number" ? matchedStream.height : null;
    return {
      sourceModule: "arte",
      audioLanguage: version.audioLanguage,
      subtitleLanguage: version.subtitleLanguage,
      originalVersion: version.originalVersion,
      audioDescription: version.audioDescription,
      signLanguage: false,
      clearSpeech: false,
      width,
      height,
      ...(width && height && urls[0] ? { videoDimensions: [{ url: urls[0], width, height }] } : {}),
      availableUntil: endsAt !== null ? new Date(endsAt * 1000) : null,
      arteVerifiedVideoId: id,
      status: "ok",
    };
  },
  async enrichRenditions(
    item: ApiResultItem,
    ctx: SourceEnrichmentContext
  ): Promise<ApiResultItem[] | null> {
    const id = arteVideoId(item.url_website);
    if (!id) return null;
    const slots = ["url_video_hd", "url_video", "url_video_low"] as const;
    const activeSlots = slots.filter((slot) => Boolean(item[slot]));
    if (activeSlots.length === 0) return null;
    // HLS manifests and filename-coded progressive MP4s are enriched via `arteSource.enrich`
    // directly so single-slot ARTE items make at most one upstream call.
    if (activeSlots.some((slot) => isArteHls(item[slot], id) || isArteProgressiveUrl(item[slot]))) {
      const facts = await arteSource.enrich(item, ctx);
      if (!facts) return null;
      return [
        {
          ...item,
          ...(facts.audioLanguage !== null ? { audioLanguage: facts.audioLanguage } : {}),
          ...(facts.subtitleLanguage ? { subtitleLanguage: facts.subtitleLanguage } : {}),
          ...(facts.originalVersion !== undefined
            ? { originalVersion: facts.originalVersion }
            : {}),
          ...(facts.audioDescription ? { audioDescription: true } : {}),
          ...(facts.signLanguage ? { signLanguage: true } : {}),
          ...(facts.clearSpeech ? { clearSpeech: true } : {}),
          ...(facts.videoDimensions?.length
            ? { sourceVideoDimensions: facts.videoDimensions }
            : {}),
          ...(facts.sourceAvailability ? { sourceAvailability: facts.sourceAvailability } : {}),
          ...(facts.sourceAudioEvidence ? { sourceAudioEvidence: facts.sourceAudioEvidence } : {}),
          ...(facts.arteVerifiedVideoId ? { arteVerifiedVideoId: facts.arteVerifiedVideoId } : {}),
        },
      ];
    }

    const budget = ctx.budget ?? new HttpRequestBudget(4, ctx.timeoutMs ?? 5_000);
    const response = await fetchWithRetry(
      `https://api.arte.tv/api/player/v2/config/de/${id}`,
      { headers: { Accept: "application/json" }, ...(ctx.signal ? { signal: ctx.signal } : {}) },
      { requestBudget: budget, maxRetries: 0 }
    );
    if (response.status === 404 || response.status === 410) {
      void response.body?.cancel().catch(() => {});
      return null;
    }
    if (!response.ok) {
      void response.body?.cancel().catch(() => {});
      throw new Error(`ARTE Player v2 returned HTTP ${response.status}`);
    }
    const parsed = playerSchema.safeParse(
      await readBoundedProviderJson(response, budget.deadlineAt, 1024 * 1024, ctx.signal)
    );
    if (!parsed.success) return null;
    const attrs = parsed.data.data.attributes;
    if (attrs.metadata.providerId !== id || attrs.streams.length === 0) return null;

    const checkedAt = Date.now() / 1000;
    const beginsAt = sourceInstant(attrs.rights?.begin);
    const endsAt = sourceInstant(attrs.rights?.end);
    const sourceAvailability: SourceAvailability =
      beginsAt === null && endsAt === null
        ? { state: "unknown" }
        : {
            state: "declared_rights",
            provenance: "arte_player",
            checkedAt,
            beginsAt,
            endsAt,
            urls: attrs.streams.map((s) => s.url),
          };

    const output: ApiResultItem[] = [];
    for (const slot of activeSlots) {
      const url = item[slot];
      const matching = attrs.streams.filter(
        (stream) => stableUrlIdentity(stream.url) === stableUrlIdentity(url)
      );
      if (matching.length === 0) continue;

      const parsedVersions = matching
        .map((stream) => parseArteVersion(stream.versions[0].eStat.ml5))
        .filter((v): v is NonNullable<ReturnType<typeof parseArteVersion>> =>
          Boolean(v?.audioLanguage)
        );
      if (parsedVersions.length === 0) continue;
      // Fail closed if conflicting language editions claim the exact same URL.
      const distinctLangs = new Set(parsedVersions.map((v) => v.audioLanguage));
      if (distinctLangs.size !== 1) continue;
      const version = parsedVersions[0];

      // Only report video dimensions when all stream entries for this URL agree on one resolution.
      const distinctDims = new Map<string, { width: number; height: number }>();
      for (const stream of matching) {
        if (
          typeof stream.width === "number" &&
          typeof stream.height === "number" &&
          Number.isFinite(stream.width) &&
          Number.isFinite(stream.height) &&
          stream.width > 0 &&
          stream.height > 0
        ) {
          distinctDims.set(`${stream.width}x${stream.height}`, {
            width: stream.width,
            height: stream.height,
          });
        }
      }
      const agreedDim = distinctDims.size === 1 ? [...distinctDims.values()][0] : undefined;

      output.push({
        ...item,
        url_video_hd: slot === "url_video_hd" ? url : "",
        url_video: slot === "url_video" ? url : "",
        url_video_low: slot === "url_video_low" ? url : "",
        audioLanguage: version.audioLanguage!,
        ...(version.subtitleLanguage ? { subtitleLanguage: version.subtitleLanguage } : {}),
        originalVersion: version.originalVersion,
        audioDescription: version.audioDescription,
        arteVerifiedVideoId: id,
        sourceAvailability,
        ...(agreedDim ? { sourceVideoDimensions: [{ url, ...agreedDim }] } : {}),
        ...(version.audioLanguage === "de"
          ? {
              sourceAudioEvidence: {
                provider: "arte_hbbtv" as const,
                videoId: id,
                language: "de" as const,
                mediaIdentity: mediaSourceIdentity(url),
              },
            }
          : {}),
      });
    }
    return output.length > 0 ? output : null;
  },
  async resolveStream(url, ctx): Promise<ResolvedStream | null> {
    if (!isArteHls(url)) return null;
    const resolved = await resolveArteHls(url, ctx.budget, ctx.signal, ctx.maxHeight);
    return {
      videoUrl: resolved.videoUrl,
      audioUrl: resolved.audioUrl,
      language: "de",
      width: resolved.width,
      height: resolved.height,
      originalVersion: resolved.originalVersion,
      clearSpeech: resolved.clearSpeech,
      ...(resolved.secondaryAudio ? { secondaryAudio: resolved.secondaryAudio } : {}),
    };
  },
  async isEnabled() {
    return true;
  },
  async getStatus() {
    return { enabled: true, healthy: true };
  },
};

import { z } from "zod";
import { fetchWithRetry, HttpRequestBudget } from "@/lib/fetch-retry";
import { resolveStreamingProxyUrl } from "@/lib/proxy-routing";
import { readBoundedProviderJson, readBoundedProviderText } from "@/lib/bounded-provider-json";
import { parseHlsMasterManifest, type HlsMediaTrack } from "@/lib/hls-manifest";
import { assertPublicHostnameResolves, isPrivateOrLoopbackHostname } from "@/lib/ip-safety";
import { isGermanLanguageCode } from "@/lib/language-policy";
import { stableUrlIdentity } from "@/lib/language-editions";
import { normalizeLanguageIso639_1, normalizeLanguageIso639_2 } from "@/lib/languages";
import { getStreamHeight } from "@/lib/stream-url";
import type { ApiResultItem } from "@/types";
import {
  inferDirectSubtitleFormat,
  type ResolvedStream,
  type SourceAudioKind,
  type SourceAudioTrack,
  type SourceSubtitleTrack,
} from "../types";

const PUBLIC_IL_BASE_URL = "https://il.srgssr.ch/integrationlayer/2.0";
const PUBLIC_COMPOSITION_MAX_BYTES = 2 * 1024 * 1024;
const VIDEO_URN = /^urn:(srf|rts|rsi|rtr|swi):video:([a-zA-Z0-9-]{4,128})$/;
const SRG_WEBSITE_URN_PATTERN = /^urn:(?:srf|rts|rsi|rtr):video:[A-Za-z0-9-]{4,128}$/;
const SRG_WEBSITE_HOST_TO_BU: Record<string, "srf" | "rts" | "rsi" | "rtr"> = {
  "www.srf.ch": "srf",
  "www.rts.ch": "rts",
  "www.rsi.ch": "rsi",
  "www.rtr.ch": "rtr",
};

export const BLOCKING_REASONS = new Set([
  "GEOBLOCK",
  "LEGAL",
  "AGERATING_18",
  "AGERATING_12",
  "STARTDATE",
  "ENDDATE",
]);

const publicSrfSubtitleSchema = z.object({
  locale: z.string().max(32).nullish(),
  language: z.string().max(64).nullish(),
  format: z.string().max(32).nullish(),
  url: z.string().max(16_384),
  type: z.string().max(64).nullish(),
});

const publicSrfResourceSchema = z.object({
  url: z.string().max(16_384),
  quality: z.string().max(32).nullish(),
  protocol: z.string().max(32).nullish(),
  encoding: z.string().max(64).nullish(),
  mimeType: z.string().max(128).nullish(),
  drmList: z.array(z.unknown()).max(16).nullish(),
});

const publicSrfChapterSchema = z.object({
  id: z.string().max(128).optional(),
  urn: z.string().max(256),
  title: z.string().max(512).optional(),
  validFrom: z.string().max(64).nullish(),
  validTo: z.string().max(64).nullish(),
  blockReason: z.string().max(64).nullish(),
  subtitleList: z.array(publicSrfSubtitleSchema).max(32).default([]),
  resourceList: z.array(publicSrfResourceSchema).max(64).default([]),
});

const publicSrfCompositionSchema = z.object({
  chapterUrn: z.string().max(256).optional(),
  chapterList: z.array(publicSrfChapterSchema).max(64),
});

export type PublicSrfChapter = z.infer<typeof publicSrfChapterSchema>;
export type PublicSrfComposition = z.infer<typeof publicSrfCompositionSchema>;

export interface SrfHlsInspection {
  videoUrl: string | null;
  audioUrl?: string;
  secondaryAudio?: ResolvedStream["secondaryAudio"];
  width: number | null;
  height: number | null;
  bandwidthBps: number | null;
  hasExplicitAudio: boolean;
  audioLanguage: string | null;
  originalVersion: boolean;
  audioDescription: boolean;
  signLanguage: boolean;
  clearSpeech: boolean;
  audioTracks: SourceAudioTrack[];
  subtitleTracks: SourceSubtitleTrack[];
  subtitleLanguages: string[];
  hohSubtitleLanguages: Set<string>;
}

/** Strict SSRF boundary for public SRG-SSR Integration Layer requests. */
export function isAllowedPublicSrfUrl(raw: string): boolean {
  if (!raw || /\s/.test(raw)) return false;
  try {
    const url = new URL(raw);
    return (
      url.protocol === "https:" &&
      url.hostname === "il.srgssr.ch" &&
      !url.port &&
      !url.username &&
      !url.password &&
      !url.hash
    );
  } catch {
    return false;
  }
}

function isSafeSrfHttpsUrl(raw: string): boolean {
  if (!raw || /\s/.test(raw)) return false;
  try {
    const url = new URL(raw);
    return (
      url.protocol === "https:" &&
      !url.port &&
      !url.username &&
      !url.password &&
      !url.hash &&
      !isPrivateOrLoopbackHostname(url.hostname)
    );
  } catch {
    return false;
  }
}

export function isHlsPlaylistUrl(raw: string): boolean {
  if (!isSafeSrfHttpsUrl(raw)) return false;
  return /\.m3u8$/i.test(new URL(raw).pathname);
}

/** Strictly parse `srgssr:urn:(srf|rts|rsi|rtr):video:<id>`, `/play/tv/redirect/detail/<id>`, or `?urn=...`. */
export function srfUrnFromReference(raw: string): string | null {
  if (!raw || /\s/.test(raw)) return null;
  const trimmed = raw.trim();
  const clean = getStreamHeight(trimmed) !== undefined ? trimmed.split("#")[0] : trimmed;
  if (clean.startsWith("srgssr:")) {
    const candidate = clean.slice("srgssr:".length);
    return SRG_WEBSITE_URN_PATTERN.test(candidate) ? candidate : null;
  }
  return srfUrnFromWebsite(clean);
}

/** Strictly parse `/play/tv/redirect/detail/<id>` or `?urn=urn:<bu>:video:<id>` across SRF/RTS/RSI/RTR. */
export function srfUrnFromWebsite(website: string): string | null {
  if (!website || /\s/.test(website)) return null;
  try {
    const url = new URL(website);
    const bu = SRG_WEBSITE_HOST_TO_BU[url.hostname.toLowerCase()];
    if (
      url.protocol !== "https:" ||
      !bu ||
      url.port ||
      url.username ||
      url.password ||
      !url.pathname.startsWith("/play/tv/")
    ) {
      return null;
    }
    const redirectMatch = url.pathname.match(
      /^\/play\/tv\/redirect\/detail\/([A-Za-z0-9-]{4,128})\/?$/
    );
    if (redirectMatch) return `urn:${bu}:video:${redirectMatch[1]}`;
    const urn = url.searchParams.get("urn")?.trim();
    return urn && SRG_WEBSITE_URN_PATTERN.test(urn) ? urn : null;
  } catch {
    return null;
  }
}

/** True when a composition chapter declares resources exclusively behind DRM (no clear stream). */
export function hasOnlyDrmResources(chapter: PublicSrfChapter): boolean {
  return (
    chapter.resourceList.length > 0 &&
    chapter.resourceList.every(
      (resource) => Array.isArray(resource.drmList) && resource.drmList.length > 0
    )
  );
}

/**
 * Fetch public SRG-SSR media composition without OAuth credentials via `il.srgssr.ch`.
 * Enforces strict SSRF host check, `redirect: "error"`, 2 MiB JSON cap, and Zod validation.
 */
export async function fetchPublicSrfComposition(
  urn: string,
  budget = new HttpRequestBudget(4, 5_000),
  signal?: AbortSignal
): Promise<PublicSrfComposition | null> {
  const match = urn.trim().match(VIDEO_URN);
  if (!match) return null;
  const [, bu, id] = match;
  const targetUrl = `${PUBLIC_IL_BASE_URL}/${bu}/mediaComposition/video/${encodeURIComponent(id)}.json?onlyChapters=true`;
  if (!isAllowedPublicSrfUrl(targetUrl)) return null;

  const proxyUrl = await resolveStreamingProxyUrl("srf", targetUrl);
  const response = await fetchWithRetry(
    targetUrl,
    {
      redirect: "error",
      headers: { Accept: "application/json" },
      ...(signal ? { signal } : {}),
    },
    { requestBudget: budget, maxRetries: 0, proxyUrl }
  );
  if (response.status === 404 || response.status === 410) {
    void response.body?.cancel().catch(() => {});
    return null;
  }
  if (!response.ok) {
    void response.body?.cancel().catch(() => {});
    throw new Error(`SRF public composition failed (${response.status})`);
  }
  const raw = await readBoundedProviderJson(
    response,
    budget.deadlineAt,
    PUBLIC_COMPOSITION_MAX_BYTES,
    signal
  );
  const parsed = publicSrfCompositionSchema.safeParse(raw);
  if (!parsed.success || parsed.data.chapterList.length === 0) return null;
  return parsed.data;
}

export function normalizeSrfIso1(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const cleaned = raw.trim().toLowerCase();
  if (!cleaned || cleaned === "und" || cleaned === "mul" || cleaned === "zxx") return null;
  const iso1 = normalizeLanguageIso639_1(cleaned);
  return iso1 && iso1 !== "und" && iso1 !== "multi" ? iso1 : null;
}

function normalizeSrfIso2(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const cleaned = raw.trim().toLowerCase();
  if (!cleaned || cleaned === "und" || cleaned === "mul" || cleaned === "zxx") return null;
  return normalizeLanguageIso639_2(cleaned) ?? null;
}

function isHohHint(value: string | null | undefined): boolean {
  if (!value) return false;
  return /hoh|sdh|hearing[-_\s]?impaired|h[öo]rgesch[äa]digt|closed[-_\s]?captions/i.test(value);
}

/** Extract direct downloadable VTT/TTML/XML subtitles (never `.m3u8`) + Filmliste fallback. */
export function extractDirectSubtitles(
  chapter: PublicSrfChapter,
  item: ApiResultItem
): SourceSubtitleTrack[] {
  const tracks: SourceSubtitleTrack[] = [];
  const seen = new Set<string>();

  for (const entry of chapter.subtitleList) {
    if (!isSafeSrfHttpsUrl(entry.url) || isHlsPlaylistUrl(entry.url)) continue;
    const key = stableUrlIdentity(entry.url);
    if (seen.has(key)) continue;
    seen.add(key);
    const language = normalizeSrfIso2(entry.locale) ?? normalizeSrfIso2(entry.language) ?? "deu";
    const hearingImpaired = isHohHint(entry.type) || isHohHint(entry.language);
    tracks.push({
      url: entry.url,
      language,
      format: inferDirectSubtitleFormat(entry.url, entry.format),
      ...(hearingImpaired ? { hearingImpaired: true } : {}),
    });
  }

  const fallbackUrl = item.url_subtitle?.trim();
  if (fallbackUrl && isSafeSrfHttpsUrl(fallbackUrl) && !isHlsPlaylistUrl(fallbackUrl)) {
    const key = stableUrlIdentity(fallbackUrl);
    if (!seen.has(key)) {
      tracks.push({
        url: fallbackUrl,
        language: "deu",
        format: inferDirectSubtitleFormat(fallbackUrl),
      });
    }
  }

  return tracks;
}

export function pickBestPublicHlsUrl(chapter: PublicSrfChapter): string | null {
  const candidates = chapter.resourceList.filter(
    (resource) =>
      resource.protocol?.toUpperCase() === "HLS" &&
      !(resource.drmList && resource.drmList.length > 0) &&
      isSafeSrfHttpsUrl(resource.url)
  );
  if (candidates.length === 0) return null;
  for (const quality of ["HD", "HQ", "SD"]) {
    const found = candidates.find((r) => r.quality?.toUpperCase() === quality);
    if (found) return found.url;
  }
  return candidates[0].url;
}

function classifySrfHlsAudio(track: HlsMediaTrack) {
  const combined = `${track.name} ${track.characteristics.join(" ")} ${track.uri ?? ""}`;
  const audioDescription =
    track.describesVideo ||
    /\b(?:audiodeskription|h[öo]rfilm|h[öo]rfassung)\b|(?:^|[._-])ad(?:[._-]|$)/i.test(combined);
  const signLanguage =
    /\b(?:geb[äa]rdensprache|gebaerdensprache)\b|(?:^|[._-])dgs(?:[._-]|$)/i.test(combined);
  const clearSpeech =
    track.enhancesSpeech || /\b(?:klare\s+sprache|clear\s*speech)\b/i.test(combined);
  const language = normalizeSrfIso1(track.language);
  const languageIso2 = normalizeSrfIso2(language ?? track.language);
  const isGerman = isGermanLanguageCode(language);
  const originalVersion = !audioDescription && !signLanguage && !isGerman && language !== null;

  let kind: SourceAudioKind = "standard";
  if (audioDescription) kind = "audio-description";
  else if (signLanguage) kind = "sign-language";
  else if (clearSpeech) kind = "clear-speech";
  else if (originalVersion) kind = "original";

  return {
    track,
    language,
    languageIso2,
    kind,
    originalVersion,
    audioDescription,
    signLanguage,
    clearSpeech,
  };
}

/** Host/path hint identifying direct Filmliste SRG-SSR HLS master URLs when cache is cold. */
export function hasSrfHlsHint(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    const host = parsed.hostname.toLowerCase();
    const pathname = parsed.pathname.toLowerCase();
    return (
      /(?:^|[.-])(?:srf|rts|rsi|rtr|srgssr|srg-ssr)(?:[.-]|$)/.test(host) ||
      /\/(?:srf|rts|rsi|rtr|srgssr)\//.test(pathname)
    );
  } catch {
    return false;
  }
}

export async function inspectSrfHls(
  masterUrl: string,
  budget: HttpRequestBudget,
  signal?: AbortSignal,
  maximumHeight?: number,
  defaultLanguage: string | null = null
): Promise<SrfHlsInspection | null> {
  if (!isHlsPlaylistUrl(masterUrl)) return null;
  const proxyUrl = await resolveStreamingProxyUrl("srf", masterUrl);
  if (!proxyUrl) await assertPublicHostnameResolves(masterUrl);
  const response = await fetchWithRetry(
    masterUrl,
    { redirect: "error", ...(signal ? { signal } : {}) },
    { requestBudget: budget, maxRetries: 0, proxyUrl }
  );
  if (!response.ok) {
    void response.body?.cancel().catch(() => {});
    return null;
  }
  const text = await readBoundedProviderText(response, budget.deadlineAt, 1024 * 1024, signal);
  const manifest = parseHlsMasterManifest(text, masterUrl);
  if (manifest.variants.length === 0 && manifest.audioTracks.length === 0) return null;

  const eligibleVariants = manifest.variants
    .filter(
      (variant) =>
        maximumHeight === undefined || variant.height === null || variant.height <= maximumHeight
    )
    .sort((a, b) => {
      const hDiff = (b.height ?? 0) - (a.height ?? 0);
      if (hDiff !== 0) return hDiff;
      const wDiff = (b.width ?? 0) - (a.width ?? 0);
      if (wDiff !== 0) return wDiff;
      const bwDiff = (b.bandwidth ?? 0) - (a.bandwidth ?? 0);
      if (bwDiff !== 0) return bwDiff;
      return a.uri.localeCompare(b.uri);
    });
  const bestVariant = eligibleVariants[0] ?? manifest.variants[0] ?? null;

  const subtitleLanguages = new Set<string>();
  const hohSubtitleLanguages = new Set<string>();
  const subtitleTracks: SourceSubtitleTrack[] = [];
  const seenSubUris = new Set<string>();
  for (const sub of manifest.subtitleTracks) {
    const iso1 = normalizeSrfIso1(sub.language) ?? defaultLanguage;
    if (iso1) subtitleLanguages.add(iso1);
    const hearingImpaired =
      sub.transcribesSpokenDialog || sub.describesMusicAndSound || isHohHint(sub.name);
    if (hearingImpaired && iso1) {
      hohSubtitleLanguages.add(iso1);
    }
    if (sub.uri && !seenSubUris.has(sub.uri)) {
      seenSubUris.add(sub.uri);
      subtitleTracks.push({
        url: sub.uri,
        language: (iso1 ? normalizeSrfIso2(iso1) : null) ?? "und",
        format: "hls",
        ...(hearingImpaired ? { hearingImpaired: true } : {}),
        ...(sub.forced ? { forced: true } : {}),
        ...(sub.name ? { label: sub.name } : {}),
      });
    }
  }

  const classified = manifest.audioTracks.map(classifySrfHlsAudio);
  const audioTracks: SourceAudioTrack[] = classified.map((entry) => ({
    language: entry.languageIso2 ?? entry.language ?? "und",
    kind: entry.kind,
    ...(entry.track.name ? { label: entry.track.name } : {}),
    ...(entry.track.uri ? { url: entry.track.uri } : {}),
  }));

  const germanEligible = classified.filter(
    (entry) =>
      isGermanLanguageCode(entry.language) && !entry.audioDescription && !entry.signLanguage
  );
  const germanStd = germanEligible.filter((entry) => !entry.clearSpeech);
  const primaryPool = germanStd.length > 0 ? germanStd : germanEligible;
  const chosen =
    primaryPool[0] ??
    classified.find((entry) => !entry.audioDescription && !entry.signLanguage) ??
    classified[0] ??
    null;

  const secondaryCandidate =
    chosen &&
    isGermanLanguageCode(chosen.language) &&
    !chosen.audioDescription &&
    !chosen.signLanguage
      ? classified.find(
          (entry) =>
            Boolean(entry.track.uri) &&
            !entry.audioDescription &&
            !entry.signLanguage &&
            entry.language !== null &&
            !isGermanLanguageCode(entry.language) &&
            entry.track.uri !== chosen.track.uri
        )
      : undefined;

  return {
    videoUrl: bestVariant?.uri ?? null,
    ...(chosen?.track.uri ? { audioUrl: chosen.track.uri } : {}),
    ...(secondaryCandidate?.track.uri && secondaryCandidate.languageIso2
      ? {
          secondaryAudio: {
            url: secondaryCandidate.track.uri,
            language: secondaryCandidate.languageIso2,
            ...(secondaryCandidate.track.name ? { title: secondaryCandidate.track.name } : {}),
          },
        }
      : {}),
    width: bestVariant?.width ?? null,
    height: bestVariant?.height ?? null,
    bandwidthBps: bestVariant ? (bestVariant.averageBandwidth ?? bestVariant.bandwidth) : null,
    hasExplicitAudio: classified.length > 0,
    audioLanguage: chosen?.language ?? null,
    originalVersion: chosen?.originalVersion ?? false,
    audioDescription: chosen?.audioDescription ?? false,
    signLanguage: chosen?.signLanguage ?? false,
    clearSpeech: chosen?.clearSpeech ?? false,
    audioTracks,
    subtitleTracks,
    subtitleLanguages: [...subtitleLanguages],
    hohSubtitleLanguages,
  };
}

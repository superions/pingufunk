import { fetchWithRetry, HttpRequestBudget } from "@/lib/fetch-retry";
import { resolveStreamingProxyUrl } from "@/lib/proxy-routing";
import { readBoundedProviderText } from "@/lib/bounded-provider-json";
import { sourceInstant } from "@/lib/content-dates";
import { parseHlsMasterManifest, type HlsMediaTrack } from "@/lib/hls-manifest";
import { assertPublicHostnameResolves, isPrivateOrLoopbackHostname } from "@/lib/ip-safety";
import { isGermanLanguageCode } from "@/lib/language-policy";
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

export const MAX_ORF_HTML_BYTES = 2 * 1024 * 1024;
const MAX_ORF_HLS_BYTES = 1024 * 1024;
const JSON_LD_SCRIPT_PATTERN =
  /<script\b[^>]*type\s*=\s*["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi;
const NEXT_DATA_SCRIPT_PATTERN =
  /<script\b[^>]*id\s*=\s*["']__NEXT_DATA__["'][^>]*>([\s\S]*?)<\/script>/i;

/** Strict SSRF boundary for public ORF ON HTML/JSON-LD fetches (zero API salts/secrets). */
export function isAllowedOrfWebsiteUrl(raw: string): boolean {
  if (!raw || /\s/.test(raw)) return false;
  try {
    const url = new URL(raw);
    return (
      url.protocol === "https:" &&
      url.hostname === "on.orf.at" &&
      !url.port &&
      !url.username &&
      !url.password &&
      !url.hash &&
      url.pathname.startsWith("/video/")
    );
  } catch {
    return false;
  }
}

/** Safe HTTPS syntax check for ORF media & subtitle URLs without CDN host allowlists. */
function isSafeOrfMediaUrl(raw: string): boolean {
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

export function isOrfHlsUrl(raw: string): boolean {
  if (!isSafeOrfMediaUrl(raw)) return false;
  return /\.m3u8$/i.test(new URL(raw).pathname);
}

export function isOrfMp4Url(raw: string): boolean {
  if (!isSafeOrfMediaUrl(raw)) return false;
  return /\.mp4$/i.test(new URL(raw).pathname);
}

/** Extract canonical numeric ORF ON video ID from `/video/<id>/...` when present. */
function orfVideoIdFromWebsite(websiteUrl?: string): string | null {
  if (!websiteUrl) return null;
  try {
    const url = new URL(websiteUrl);
    const match = /^\/video\/(\d{4,16})(?:\/|$)/.exec(url.pathname);
    return match ? match[1] : null;
  } catch {
    return null;
  }
}

/** Non-allowlist heuristic for cold-cache HLS stream dispatch without pinning CDN hosts. */
export function hasOrfHlsHint(raw: string): boolean {
  if (!isOrfHlsUrl(raw)) return false;
  const url = new URL(raw);
  return /(?:^|[./_-])(?:orf|ors|orf-on|on\.orf\.at)(?:[./_-]|$)/i.test(
    `${url.hostname}${url.pathname}`
  );
}

export function normalizeOrfIso1(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const cleaned = raw.trim().toLowerCase();
  if (!cleaned || cleaned === "und" || cleaned === "mul" || cleaned === "zxx") return null;
  const iso1 = normalizeLanguageIso639_1(cleaned);
  return iso1 && iso1 !== "und" && iso1 !== "multi" ? iso1 : null;
}

function normalizeIso2(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const cleaned = raw.trim().toLowerCase();
  if (!cleaned || cleaned === "und" || cleaned === "mul" || cleaned === "zxx") return null;
  return normalizeLanguageIso639_2(cleaned) ?? null;
}

function isHohHint(value: string | null | undefined): boolean {
  if (!value) return false;
  return /hoh|sdh|hearing[-_\s]?impaired|h[öo]rgesch[äa]digt|closed[-_\s]?captions/i.test(value);
}

export interface OrfPageFacts {
  drmProtected: boolean;
  expiresEpoch: number | null;
}

function collectJsonLdNodes(value: unknown, out: Record<string, unknown>[]): void {
  if (!value || typeof value !== "object") return;
  if (Array.isArray(value)) {
    for (const item of value) collectJsonLdNodes(item, out);
    return;
  }
  const obj = value as Record<string, unknown>;
  out.push(obj);
  if (Array.isArray(obj["@graph"])) {
    collectJsonLdNodes(obj["@graph"], out);
  }
}

function isVideoObjectType(rawType: unknown): boolean {
  if (typeof rawType === "string") return rawType.toLowerCase() === "videoobject";
  if (Array.isArray(rawType)) {
    return rawType.some(
      (entry) => typeof entry === "string" && entry.toLowerCase() === "videoobject"
    );
  }
  return false;
}

function validOrfVideoId(val: unknown): string | null {
  if (typeof val === "number" && Number.isSafeInteger(val) && val >= 1_000) {
    return String(val);
  }
  if (typeof val === "string" && /^\d{4,16}$/.test(val.trim())) {
    return val.trim();
  }
  return null;
}

function recordSpecificVideoId(record: Record<string, unknown>): string | null {
  for (const key of ["videoId", "video_id", "episodeId"]) {
    const id = validOrfVideoId(record[key]);
    if (id) return id;
  }
  if (typeof record.url === "string") {
    const fromUrl = /\/video\/(\d{4,16})(?:\/|$)/.exec(record.url);
    if (fromUrl) return fromUrl[1];
  }
  return null;
}

/**
 * Inspect parsed JSON trees (BFS) for `is_drm_protected` scoped to the requested video ID.
 * - Never allows a child's generic `id` to overwrite an ancestor's matching `targetVideoId`.
 * - Fails closed (`"truncated"`) if the node cap is hit before confirming `sawTargetExplicitFalse`.
 */
function inspectStructuredOrfDrm(
  roots: unknown[],
  targetVideoId: string | null
): "true" | "false" | "unrelated_only" | "truncated" | "unknown" {
  let sawTargetExplicitFalse = false;
  let sawUnscopedTrue = false;
  let sawUnrelatedTrue = false;
  const queue: Array<{ value: unknown; inheritedId: string | null; depth: number }> = roots.map(
    (value) => ({ value, inheritedId: null, depth: 0 })
  );
  let cursor = 0;
  let visited = 0;
  const MAX_NODES = 16_384;

  while (cursor < queue.length && visited < MAX_NODES) {
    const current = queue[cursor++]!;
    if (!current.value || typeof current.value !== "object" || current.depth > 18) continue;
    visited++;
    if (Array.isArray(current.value)) {
      for (const entry of current.value) {
        queue.push({ value: entry, inheritedId: current.inheritedId, depth: current.depth + 1 });
      }
      continue;
    }
    const obj = current.value as Record<string, unknown>;
    const specificId = recordSpecificVideoId(obj);
    const genericId = validOrfVideoId(obj.id);
    // Preserve an inherited targetVideoId unless a nested object explicitly identifies a different video.
    let effectiveId: string | null;
    if (specificId) {
      effectiveId = specificId;
    } else if (targetVideoId && current.inheritedId === targetVideoId) {
      effectiveId = targetVideoId;
    } else {
      effectiveId = genericId ?? current.inheritedId;
    }

    if (typeof obj.is_drm_protected === "boolean") {
      if (targetVideoId && effectiveId) {
        if (effectiveId === targetVideoId) {
          if (obj.is_drm_protected) return "true";
          sawTargetExplicitFalse = true;
        } else if (obj.is_drm_protected) {
          sawUnrelatedTrue = true;
        }
      } else if (obj.is_drm_protected) {
        sawUnscopedTrue = true;
      }
    }

    for (const val of Object.values(obj)) {
      if (val && typeof val === "object") {
        queue.push({ value: val, inheritedId: effectiveId, depth: current.depth + 1 });
      }
    }
  }

  const truncated = cursor < queue.length;
  if (sawTargetExplicitFalse) return "false";
  if (sawUnscopedTrue) return "true";
  if (truncated) return "truncated";
  if (sawUnrelatedTrue) return "unrelated_only";
  return "unknown";
}

function hasInlineTargetDrmFlag(htmlSlice: string, targetVideoId: string | null): boolean {
  const drmRe = /"is_drm_protected"\s*:\s*true/gi;
  let drmMatch: RegExpExecArray | null;
  while ((drmMatch = drmRe.exec(htmlSlice)) !== null) {
    const idx = drmMatch.index;
    const openBrace = htmlSlice.lastIndexOf("{", idx);
    const closeBrace = htmlSlice.indexOf("}", idx);
    const slice =
      openBrace >= 0 && closeBrace > openBrace && closeBrace - openBrace <= 2048
        ? htmlSlice.slice(openBrace, closeBrace + 1)
        : "";
    const inlineIdMatch = slice
      ? /"(?:id|videoId|video_id|episodeId)"\s*:\s*"?(\d{4,16})"?/i.exec(slice)
      : null;
    if (targetVideoId && inlineIdMatch && inlineIdMatch[1] !== targetVideoId) {
      continue;
    }
    return true;
  }
  return false;
}

/**
 * Extract fail-closed DRM flag and VideoObject `expires` from public `on.orf.at` HTML.
 * Scopes `is_drm_protected` to the requested video's JSON block so unrelated teaser cards
 * on the same page cannot falsely mark a non-DRM video as DRM-protected, while still
 * scanning residual inline scripts and failing closed on truncated/unscoped payloads.
 */
export function extractOrfPageFacts(html: string, websiteUrl?: string): OrfPageFacts {
  const targetVideoId = orfVideoIdFromWebsite(websiteUrl);
  let expiresEpoch: number | null = null;
  const structuredRoots: unknown[] = [];
  const parsedRanges: Array<[number, number]> = [];

  JSON_LD_SCRIPT_PATTERN.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = JSON_LD_SCRIPT_PATTERN.exec(html)) !== null) {
    const rawJson = match[1]?.trim();
    if (!rawJson) continue;
    try {
      const parsed: unknown = JSON.parse(rawJson);
      structuredRoots.push(parsed);
      parsedRanges.push([match.index, match.index + match[0].length]);
      const nodes: Record<string, unknown>[] = [];
      collectJsonLdNodes(parsed, nodes);
      for (const node of nodes) {
        if (!isVideoObjectType(node["@type"])) continue;
        const candidate = sourceInstant(node.expires);
        if (candidate !== null && expiresEpoch === null) {
          expiresEpoch = candidate;
        }
      }
    } catch {
      /* Ignore malformed JSON-LD script blocks cleanly. */
    }
  }

  const nextDataMatch = NEXT_DATA_SCRIPT_PATTERN.exec(html);
  if (nextDataMatch?.[1]) {
    try {
      structuredRoots.push(JSON.parse(nextDataMatch[1].trim()));
      parsedRanges.push([nextDataMatch.index, nextDataMatch.index + nextDataMatch[0].length]);
    } catch {
      /* Ignore malformed __NEXT_DATA__ payloads cleanly. */
    }
  }

  const structuredDrm = inspectStructuredOrfDrm(structuredRoots, targetVideoId);
  let drmProtected = false;
  if (structuredDrm === "true") {
    drmProtected = true;
  } else if (structuredDrm === "truncated") {
    // Fail closed if the JSON tree exceeded the traversal cap without confirming target non-DRM.
    drmProtected = hasInlineTargetDrmFlag(html, targetVideoId);
  } else {
    // Strip already-inspected JSON-LD / __NEXT_DATA__ blocks and still inspect residual inline scripts.
    let residualHtml = html;
    if (parsedRanges.length > 0) {
      parsedRanges.sort((a, b) => a[0] - b[0]);
      const parts: string[] = [];
      let pos = 0;
      for (const [start, end] of parsedRanges) {
        if (start > pos) parts.push(html.slice(pos, start));
        pos = Math.max(pos, end);
      }
      if (pos < html.length) parts.push(html.slice(pos));
      residualHtml = parts.join("");
    }
    if (hasInlineTargetDrmFlag(residualHtml, targetVideoId)) {
      drmProtected = true;
    }
  }

  return { drmProtected, expiresEpoch };
}

export interface OrfHlsInspection {
  geoblocked: boolean;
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

function classifyOrfAudioTrack(track: HlsMediaTrack) {
  const combined = `${track.name} ${track.characteristics.join(" ")} ${track.uri ?? ""}`;
  const audioDescription =
    track.describesVideo ||
    /\b(?:audiodeskription|h[öo]rfilm|h[öo]rfassung)\b|(?:^|[._-])ad(?:[._-]|$)/i.test(combined);
  const signLanguage =
    /\b(?:geb[äa]rdensprache|gebaerdensprache)\b|(?:^|[\s([{._-])(?:ÖGS|OEGS|DGS)(?=$|[\s)\]},._:-])/i.test(
      combined
    );
  const clearSpeech =
    track.enhancesSpeech || /\b(?:klare\s+sprache|clear\s*speech)\b/i.test(combined);
  const language = normalizeOrfIso1(track.language);
  const languageIso2 = normalizeIso2(language ?? track.language);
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

export async function inspectOrfHls(
  masterUrl: string,
  budget: HttpRequestBudget,
  signal?: AbortSignal,
  maximumHeight?: number
): Promise<OrfHlsInspection | null> {
  const hashHeight = getStreamHeight(masterUrl);
  const cleanUrl = hashHeight !== undefined ? masterUrl.split("#")[0] : masterUrl;
  const effectiveMaxHeight = maximumHeight ?? hashHeight;
  if (!isOrfHlsUrl(cleanUrl)) return null;
  const proxyUrl = await resolveStreamingProxyUrl("orf", cleanUrl);
  if (!proxyUrl) await assertPublicHostnameResolves(cleanUrl);
  const response = await fetchWithRetry(
    cleanUrl,
    { redirect: "error", ...(signal ? { signal } : {}) },
    { requestBudget: budget, maxRetries: 0, proxyUrl }
  );
  if (response.status === 403) {
    void response.body?.cancel().catch(() => {});
    return {
      geoblocked: true,
      videoUrl: null,
      width: null,
      height: null,
      bandwidthBps: null,
      hasExplicitAudio: false,
      audioLanguage: null,
      originalVersion: false,
      audioDescription: false,
      signLanguage: false,
      clearSpeech: false,
      audioTracks: [],
      subtitleTracks: [],
      subtitleLanguages: [],
      hohSubtitleLanguages: new Set(),
    };
  }
  if (!response.ok) {
    void response.body?.cancel().catch(() => {});
    return null;
  }

  const text = await readBoundedProviderText(
    response,
    budget.deadlineAt,
    MAX_ORF_HLS_BYTES,
    signal
  );
  const manifest = parseHlsMasterManifest(text, cleanUrl);
  if (manifest.variants.length === 0 && manifest.audioTracks.length === 0) {
    return {
      geoblocked: false,
      videoUrl: cleanUrl,
      width: null,
      height: null,
      bandwidthBps: null,
      hasExplicitAudio: false,
      audioLanguage: null,
      originalVersion: false,
      audioDescription: false,
      signLanguage: false,
      clearSpeech: false,
      audioTracks: [],
      subtitleTracks: [],
      subtitleLanguages: [],
      hohSubtitleLanguages: new Set(),
    };
  }

  const eligibleVariants = manifest.variants
    .filter(
      (variant) =>
        effectiveMaxHeight === undefined ||
        variant.height === null ||
        variant.height <= effectiveMaxHeight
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
    const iso1 = normalizeOrfIso1(sub.language) ?? "de";
    subtitleLanguages.add(iso1);
    const hearingImpaired =
      sub.transcribesSpokenDialog || sub.describesMusicAndSound || isHohHint(sub.name);
    if (hearingImpaired) {
      hohSubtitleLanguages.add(iso1);
    }
    if (sub.uri && !seenSubUris.has(sub.uri)) {
      seenSubUris.add(sub.uri);
      subtitleTracks.push({
        url: sub.uri,
        language: normalizeIso2(iso1) ?? "deu",
        format: "hls",
        ...(hearingImpaired ? { hearingImpaired: true } : {}),
        ...(sub.forced ? { forced: true } : {}),
        ...(sub.name ? { label: sub.name } : {}),
      });
    }
  }

  const classified = manifest.audioTracks.map(classifyOrfAudioTrack);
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
    geoblocked: false,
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

export function extractDirectCatalogueSubtitle(
  item: ApiResultItem,
  hohLanguages: Set<string>
): SourceSubtitleTrack[] {
  const url = item.url_subtitle?.trim();
  if (!url || !isSafeOrfMediaUrl(url) || isOrfHlsUrl(url)) return [];
  const hearingImpaired = hohLanguages.has("de");
  return [
    {
      url,
      language: "deu",
      format: inferDirectSubtitleFormat(url),
      ...(hearingImpaired ? { hearingImpaired: true } : {}),
    },
  ];
}

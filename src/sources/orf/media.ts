import { readBoundedProviderText } from "@/lib/bounded-provider-json";
import { sourceInstant } from "@/lib/content-dates";
import { fetchWithRetry, HttpRequestBudget } from "@/lib/fetch-retry";
import {
  parseHlsCodecsToSourceMediaCodecs,
  parseHlsMasterManifest,
  type HlsMediaTrack,
} from "@/lib/hls-manifest";
import { isPrivateOrLoopbackHostname } from "@/lib/ip-safety";
import { isGermanLanguageCode } from "@/lib/language-policy";
import { normalizeLanguageIso639_1, normalizeLanguageIso639_2 } from "@/lib/languages";
import { getStreamHeight } from "@/lib/stream-url";
import type { ApiResultItem } from "@/types";
import {
  inferDirectSubtitleFormat,
  type SourceAudioKind,
  type SourceAudioTrack,
  type SourceMediaCodecs,
  type SourceSubtitleTrack,
} from "../types";

export const MAX_ORF_HTML_BYTES = 2 * 1024 * 1024;
const MAX_ORF_HLS_BYTES = 1024 * 1024;
const MAX_WALK_NODES = 4_096;
const MAX_WALK_DEPTH = 16;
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

/** Extract the numeric ORF ON video ID from `https://on.orf.at/video/<id>/...`. */
export function extractOrfVideoId(website: string): string | null {
  if (!isAllowedOrfWebsiteUrl(website)) return null;
  const match = new URL(website).pathname.match(/^\/video\/(\d{4,16})(?:\/|$)/);
  return match?.[1] ?? null;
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

/**
 * Inspect structured JSON (`__NEXT_DATA__`) strictly for the target ORF video ID so a DRM-protected
 * teaser/recommendation card elsewhere in the page HTML never triggers a false positive.
 */
function inspectStructuredDrmFlag(root: unknown, targetVideoId: string | null): boolean | null {
  let visited = 0;
  const stack: Array<{ value: unknown; depth: number }> = [{ value: root, depth: 0 }];
  let foundTargetFlag: boolean | null = null;
  let foundAnyIdBearingDrmObject = false;
  let foundUnidentifiedTrue = false;

  while (stack.length > 0 && visited < MAX_WALK_NODES) {
    const current = stack.pop()!;
    if (!current.value || typeof current.value !== "object" || current.depth > MAX_WALK_DEPTH) {
      continue;
    }
    visited++;

    if (Array.isArray(current.value)) {
      for (let i = current.value.length - 1; i >= 0; i--) {
        stack.push({ value: current.value[i], depth: current.depth + 1 });
      }
      continue;
    }

    const record = current.value as Record<string, unknown>;
    const hasDrmField = typeof record.is_drm_protected === "boolean";
    if (hasDrmField) {
      const idVal = record.id ?? record.video_id ?? record.media_id;
      const idStr =
        typeof idVal === "number" || typeof idVal === "string" ? String(idVal).trim() : null;
      if (idStr) {
        foundAnyIdBearingDrmObject = true;
        if (targetVideoId && idStr === targetVideoId) {
          foundTargetFlag = Boolean(record.is_drm_protected);
        }
      } else if (record.is_drm_protected === true) {
        foundUnidentifiedTrue = true;
      }
    }

    for (const val of Object.values(record)) {
      if (val && typeof val === "object") {
        stack.push({ value: val, depth: current.depth + 1 });
      }
    }
  }

  if (foundTargetFlag !== null) return foundTargetFlag;
  if (targetVideoId && foundAnyIdBearingDrmObject) return false;
  return foundUnidentifiedTrue ? true : null;
}

/**
 * Scope DRM detection to the target video JSON object whenever structured payload or video IDs
 * exist in HTML, preventing false positives from DRM-protected sidebar teasers.
 */
function detectScopedOrfDrm(html: string, targetVideoId: string | null): boolean {
  const nextMatch = NEXT_DATA_SCRIPT_PATTERN.exec(html);
  if (nextMatch?.[1]) {
    try {
      const parsed: unknown = JSON.parse(nextMatch[1].trim());
      const structuredResult = inspectStructuredDrmFlag(parsed, targetVideoId);
      if (structuredResult !== null) return structuredResult;
    } catch {
      /* Fall through to bounded object-level inspection. */
    }
  }

  // Inspect flat JSON objects containing `is_drm_protected` without crossing `{ ... }` boundaries.
  const objectPattern = /\{[^{}]*"is_drm_protected"\s*:\s*(true|false)[^{}]*\}/gi;
  let sawAnyObjectWithId = false;
  let matchedTargetDrm: boolean | null = null;
  let sawAnonymousDrmTrue = false;

  for (const match of html.matchAll(objectPattern)) {
    const block = match[0];
    const isTrue = match[1].toLowerCase() === "true";
    const idMatch = /"(?:id|video_id|media_id)"\s*:\s*"?(\d{4,16})"?/i.exec(block);
    if (idMatch) {
      sawAnyObjectWithId = true;
      if (targetVideoId && idMatch[1] === targetVideoId) {
        matchedTargetDrm = isTrue;
      }
    } else if (isTrue) {
      sawAnonymousDrmTrue = true;
    }
  }

  if (matchedTargetDrm !== null) return matchedTargetDrm;
  if (targetVideoId && sawAnyObjectWithId) return false;
  return sawAnonymousDrmTrue;
}

/** Extract scoped DRM flag and VideoObject `expires` from public `on.orf.at` HTML. */
export function extractOrfPageFacts(html: string, targetVideoId?: string | null): OrfPageFacts {
  const drmProtected = detectScopedOrfDrm(html, targetVideoId ?? null);
  let expiresEpoch: number | null = null;

  JSON_LD_SCRIPT_PATTERN.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = JSON_LD_SCRIPT_PATTERN.exec(html)) !== null) {
    const rawJson = match[1]?.trim();
    if (!rawJson) continue;
    try {
      const parsed: unknown = JSON.parse(rawJson);
      const nodes: Record<string, unknown>[] = [];
      collectJsonLdNodes(parsed, nodes);
      for (const node of nodes) {
        if (!isVideoObjectType(node["@type"])) continue;
        const candidate = sourceInstant(node.expires);
        if (candidate !== null) {
          expiresEpoch = candidate;
          break;
        }
      }
      if (expiresEpoch !== null) break;
    } catch {
      /* Ignore malformed JSON-LD script blocks cleanly. */
    }
  }

  return { drmProtected, expiresEpoch };
}

export interface OrfHlsInspection {
  geoblocked: boolean;
  videoUrl: string | null;
  audioUrl?: string;
  width: number | null;
  height: number | null;
  bandwidthBps: number | null;
  hasExplicitAudio: boolean;
  audioLanguage: string | null;
  originalVersion: boolean;
  audioDescription: boolean;
  signLanguage: boolean;
  clearSpeech: boolean;
  secondaryAudio?: {
    url: string;
    language: string;
    title?: string;
  };
  audioTracks: SourceAudioTrack[];
  subtitleTracks: SourceSubtitleTrack[];
  subtitleLanguages: string[];
  hohSubtitleLanguages: Set<string>;
  mediaCodecs?: SourceMediaCodecs;
}

function classifyOrfAudioTrack(track: HlsMediaTrack) {
  const combined = `${track.name} ${track.characteristics.join(" ")} ${track.uri ?? ""}`;
  const audioDescription =
    track.describesVideo ||
    /\b(?:audiodeskription|h[öo]rfilm|h[öo]rfassung)\b|(?:^|[._-])ad(?:[._-]|$)/i.test(combined);
  const signLanguage =
    /\b(?:geb[äa]rdensprache|gebaerdensprache)\b|(?:^|[\s([{._-])(?:ÖGS|OEGS|DGS|DSGS)(?=$|[\s)\]},._:-])/i.test(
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

function rankOrfAudioTrack(
  a: ReturnType<typeof classifyOrfAudioTrack>,
  b: ReturnType<typeof classifyOrfAudioTrack>
): number {
  const defDiff = (a.track.isDefault ? 0 : 1) - (b.track.isDefault ? 0 : 1);
  if (defDiff !== 0) return defDiff;
  const autoDiff = (a.track.autoSelect ? 0 : 1) - (b.track.autoSelect ? 0 : 1);
  if (autoDiff !== 0) return autoDiff;
  return (a.track.uri ?? "").localeCompare(b.track.uri ?? "");
}

/**
 * Inspect an ORF HLS master manifest via the `orf` proxy scope, applying deterministic
 * `DEFAULT`/`AUTOSELECT`/`audioGroupId` ranking, secondary original audio, and HLS subtitles.
 */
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
  const response = await fetchWithRetry(
    cleanUrl,
    { redirect: "error", ...(signal ? { signal } : {}) },
    { requestBudget: budget, maxRetries: 0, proxyScope: "orf" }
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

  const classified = manifest.audioTracks.map(classifyOrfAudioTrack);
  const audioTracks: SourceAudioTrack[] = classified.map((entry) => ({
    language: entry.languageIso2 ?? entry.language ?? "und",
    kind: entry.kind,
    ...(entry.track.name ? { label: entry.track.name } : {}),
    ...(entry.track.uri ? { url: entry.track.uri } : {}),
    ...(entry.track.channels ? { channels: entry.track.channels } : {}),
  }));

  const germanEligible = classified.filter(
    (entry) =>
      isGermanLanguageCode(entry.language) && !entry.audioDescription && !entry.signLanguage
  );
  const germanStd = germanEligible.filter((entry) => !entry.clearSpeech);
  const primaryPool = germanStd.length > 0 ? germanStd : germanEligible;
  const nonAdFallback = classified.filter(
    (entry) => !entry.audioDescription && !entry.signLanguage
  );
  const chosen =
    primaryPool.length > 0
      ? [...primaryPool].sort(rankOrfAudioTrack)[0]
      : nonAdFallback.length > 0
        ? [...nonAdFallback].sort(rankOrfAudioTrack)[0]
        : classified.length > 0
          ? [...classified].sort(rankOrfAudioTrack)[0]
          : null;

  const secondaryCandidate =
    chosen && isGermanLanguageCode(chosen.language) && !chosen.audioDescription
      ? classified
          .filter(
            (entry) =>
              Boolean(entry.track.uri) &&
              entry.track.uri !== chosen.track.uri &&
              !entry.audioDescription &&
              !entry.signLanguage &&
              entry.language !== null &&
              !isGermanLanguageCode(entry.language)
          )
          .sort(rankOrfAudioTrack)[0]
      : undefined;

  const matchingGroups = new Set<string>();
  if (chosen?.track.groupId) matchingGroups.add(chosen.track.groupId);

  const eligibleVariants = manifest.variants
    .filter((variant) => {
      if (
        variant.audioGroupId &&
        matchingGroups.size > 0 &&
        !matchingGroups.has(variant.audioGroupId)
      ) {
        return false;
      }
      if (
        effectiveMaxHeight !== undefined &&
        variant.height !== null &&
        variant.height > effectiveMaxHeight
      ) {
        return false;
      }
      return true;
    })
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
  const seenSubs = new Set<string>();
  for (const sub of manifest.subtitleTracks) {
    const iso1 = normalizeOrfIso1(sub.language) ?? "de";
    subtitleLanguages.add(iso1);
    const hoh = sub.transcribesSpokenDialog || sub.describesMusicAndSound || isHohHint(sub.name);
    if (hoh) hohSubtitleLanguages.add(iso1);
    if (sub.uri && isSafeOrfMediaUrl(sub.uri) && !seenSubs.has(sub.uri)) {
      seenSubs.add(sub.uri);
      const iso2 = normalizeIso2(sub.language) ?? normalizeIso2(iso1) ?? "deu";
      subtitleTracks.push({
        url: sub.uri,
        language: iso2,
        format: isOrfHlsUrl(sub.uri) ? "hls" : inferDirectSubtitleFormat(sub.uri),
        ...(hoh ? { hearingImpaired: true } : {}),
        ...(sub.forced ? { forced: true } : {}),
        ...(sub.name ? { label: sub.name } : {}),
      });
    }
  }

  const mediaCodecs = parseHlsCodecsToSourceMediaCodecs(
    bestVariant?.codecs,
    chosen?.track.channels
  );

  return {
    geoblocked: false,
    videoUrl: bestVariant?.uri ?? null,
    ...(chosen?.track.uri ? { audioUrl: chosen.track.uri } : {}),
    width: bestVariant?.width ?? null,
    height: bestVariant?.height ?? null,
    bandwidthBps: bestVariant ? (bestVariant.averageBandwidth ?? bestVariant.bandwidth) : null,
    hasExplicitAudio: classified.length > 0,
    audioLanguage: chosen?.language ?? null,
    originalVersion: chosen?.originalVersion ?? false,
    audioDescription: chosen?.audioDescription ?? false,
    signLanguage: chosen?.signLanguage ?? false,
    clearSpeech: chosen?.clearSpeech ?? false,
    ...(secondaryCandidate?.track.uri && secondaryCandidate.languageIso2
      ? {
          secondaryAudio: {
            url: secondaryCandidate.track.uri,
            language: secondaryCandidate.languageIso2,
            ...(secondaryCandidate.track.name ? { title: secondaryCandidate.track.name } : {}),
          },
        }
      : {}),
    audioTracks,
    subtitleTracks,
    subtitleLanguages: [...subtitleLanguages],
    hohSubtitleLanguages,
    ...(mediaCodecs ? { mediaCodecs } : {}),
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

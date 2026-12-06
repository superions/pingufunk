import { fetchWithRetry, HttpRequestBudget } from "@/lib/fetch-retry";
import { readBoundedProviderText } from "@/lib/bounded-provider-json";
import { sourceInstant } from "@/lib/content-dates";
import { parseHlsMasterManifest, type HlsMediaTrack } from "@/lib/hls-manifest";
import { isPrivateOrLoopbackHostname } from "@/lib/ip-safety";
import { isGermanLanguageCode } from "@/lib/language-policy";
import { normalizeLanguageIso639_1, normalizeLanguageIso639_2 } from "@/lib/languages";
import { getStreamHeight } from "@/lib/stream-url";
import type { ApiResultItem } from "@/types";
import type {
  SourceAudioKind,
  SourceAudioTrack,
  SourceSubtitleFormat,
  SourceSubtitleTrack,
} from "../types";

export const MAX_ORF_HTML_BYTES = 2 * 1024 * 1024;
const MAX_ORF_HLS_BYTES = 1024 * 1024;
const JSON_LD_SCRIPT_PATTERN =
  /<script\b[^>]*type\s*=\s*["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi;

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

function inferDirectSubtitleFormat(url: string): SourceSubtitleFormat {
  const lower = url.toLowerCase();
  if (lower.includes(".vtt")) return "vtt";
  if (lower.includes(".srt")) return "srt";
  if (lower.includes(".ttml") || lower.includes("ttml")) return "ttml";
  return "xml";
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

/** Extract fail-closed DRM flag and VideoObject `expires` from public `on.orf.at` HTML. */
export function extractOrfPageFacts(html: string): OrfPageFacts {
  const drmProtected = /"is_drm_protected"\s*:\s*true/i.test(html);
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
  audioTracks: SourceAudioTrack[];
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
  const response = await fetchWithRetry(
    cleanUrl,
    { redirect: "error", ...(signal ? { signal } : {}) },
    { requestBudget: budget, maxRetries: 0 }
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
  for (const sub of manifest.subtitleTracks) {
    const iso1 = normalizeOrfIso1(sub.language) ?? "de";
    subtitleLanguages.add(iso1);
    if (sub.transcribesSpokenDialog || sub.describesMusicAndSound || isHohHint(sub.name)) {
      hohSubtitleLanguages.add(iso1);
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
    audioTracks,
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

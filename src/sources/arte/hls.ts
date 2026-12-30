import { fetchWithRetry, HttpRequestBudget } from "@/lib/fetch-retry";
import { isPrivateOrLoopbackHostname } from "@/lib/ip-safety";
import { getStreamHeight } from "@/lib/stream-url";
import { readBoundedProviderText } from "@/lib/bounded-provider-json";
import {
  parseHlsCodecsToSourceMediaCodecs,
  parseHlsMasterManifest,
  type HlsMediaTrack,
} from "@/lib/hls-manifest";
import { isGermanLanguageCode } from "@/lib/language-policy";
import { normalizeLanguageIso639_1, normalizeLanguageIso639_2 } from "@/lib/languages";
import type { SourceMediaCodecs, SourceSubtitleTrack } from "../types";

const VIDEO_ID_PATTERN = /^\d{6}-\d{3}-[AF]$/;
export type ArteLocale = "de" | "fr" | "en" | "es" | "it" | "pl";
const ARTE_LOCALES = new Set<ArteLocale>(["de", "fr", "en", "es", "it", "pl"]);

/** Extract the Player v2 locale (`/de/`, `/fr/`, `/en/`, `/es/`, `/it/`, `/pl/`) from an ARTE URL, defaulting to `"de"`. */
export function arteLocaleFromWebsite(website: string | null | undefined): ArteLocale {
  if (!website) return "de";
  try {
    const url = new URL(website);
    if (!["arte.tv", "www.arte.tv"].includes(url.hostname.toLowerCase())) return "de";
    const match = url.pathname.match(/^\/([a-z]{2})(?:\/|$)/i);
    const candidate = match?.[1]?.toLowerCase() as ArteLocale | undefined;
    return candidate && ARTE_LOCALES.has(candidate) ? candidate : "de";
  } catch {
    return "de";
  }
}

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
      !isPrivateOrLoopbackHostname(url.hostname) &&
      /\.mp4$/i.test(url.pathname) &&
      /\/\d{6}-\d{3}-[A-Z]_/.test(url.pathname)
    );
  } catch {
    return false;
  }
}

/**
 * Parse anchored ARTE version codes (`VA`, `VF`, `VO`, `VOA`, `VOF`, `VA-STA`, `VAAUD`,
 * `VFAUD`, `VALSF`/`VADGS`, `VE[ANG]`, `VO-STA`, `VOF-STMA`, etc.).
 */
export function parseArteVersion(code: string) {
  const normalized = code.trim().toUpperCase();
  const match =
    /^V(O?)(A|F|E\[(?:ANG|ESP|ITA|POL)\]|EU|V)?(AUD)?(LSF|DGS)?(?:-ST(M?)(A|F|E\[(?:ANG|ESP|ITA|POL)\]|EU))?(?:-(LSF|DGS))?$/.exec(
      normalized
    );
  if (!match) return null;
  if (!match[1] && !match[2] && !match[3] && !match[4] && !match[6] && !match[7]) return null;
  const language = (value: string | undefined) => {
    const languages: Record<string, string> = {
      A: "de",
      F: "fr",
      "E[ANG]": "en",
      "E[ESP]": "es",
      "E[ITA]": "it",
      "E[POL]": "pl",
      EU: "mul",
      V: "und",
    };
    return value ? (languages[value] ?? null) : null;
  };
  const rawAudioLang = language(match[2]);
  const audioLanguage = rawAudioLang === "und" ? null : rawAudioLang;
  const signLanguage = Boolean(match[4] || match[7]);
  return {
    audioLanguage,
    originalVersion: match[1] === "O",
    audioDescription: match[3] === "AUD",
    ...(signLanguage ? { signLanguage: true } : {}),
    subtitleLanguage: language(match[6]),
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
  const signLanguage =
    Boolean(complete?.signLanguage || mapped?.signLanguage) ||
    /\b(?:geb[äa]rdensprache|gebaerdensprache|langue\s+des\s+signes|sign\s+language)\b|(?:^|[._,-])(?:dgs|lsf)(?:[._,-]|$)/i.test(
      characteristics
    );
  return {
    audioLanguage,
    originalVersion: explicitLang && isGermanAudio ? false : (mapped?.originalVersion ?? false),
    audioDescription: mapped?.audioDescription ?? false,
    ...(signLanguage ? { signLanguage: true } : {}),
  };
}

/** Any valid HTTPS ARTE HLS manifest URL — no restrictive Akamai host allowlist. */
export function isArteHls(value: string, programmeId?: string): boolean {
  try {
    const url = new URL(value);
    if (
      url.protocol !== "https:" ||
      url.username ||
      url.password ||
      url.port ||
      isPrivateOrLoopbackHostname(url.hostname)
    )
      return false;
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

export interface ParseArteHlsOptions {
  /**
   * Allow inspecting manifests that lack a German standard/clear-speech audio track
   * (e.g. French-only VOF or Audio-Description VAAUD manifests) so enrichment can
   * persist truthful language/AD facts instead of failing into an untagged fallback.
   */
  allowFallbackAudio?: boolean;
  /** Allow resolving non-German OV/OmU manifests (`VOF`, `VO`, `OmU`) when language policy permits. */
  allowOriginalAudio?: boolean;
  /** Allow resolving audio-description-only manifests when language policy permits. */
  allowAudioDescription?: boolean;
  /** Allow resolving sign-language-only manifests when language policy permits. */
  allowSignLanguage?: boolean;
}

/**
 * Parse an ARTE HLS master manifest via the shared RFC-8216 parser.
 * - Accepts any valid HTTPS rendition host (no Akamai lock)
 * - Explicit LANGUAGE="de" wins over version codes
 * - Deterministic selection when multiple German audio tracks exist (Standard > Clear Speech, AD excluded)
 * - Video codecs are not restricted to avc1.*
 */
export function parseArteHls(
  text: string,
  master: string,
  maximumHeight?: number,
  options?: ParseArteHlsOptions
) {
  if (!isArteHls(master)) throw Error("Invalid ARTE manifest");
  let manifest;
  try {
    manifest = parseHlsMasterManifest(text, master, { requireM3u8Renditions: true });
  } catch (error) {
    const message = error instanceof Error ? error.message : "";
    if (message.includes("#EXTM3U")) throw Error("Invalid ARTE manifest");
    throw Error("Invalid ARTE rendition");
  }

  const isClearSpeech = (track: HlsMediaTrack) =>
    track.enhancesSpeech ||
    /enhances-speech-intelligibility|klare\s+sprache/i.test(
      `${track.characteristics.join(",")},${track.name}`
    );

  const isAudioDescription = (
    track: HlsMediaTrack,
    meta: ReturnType<typeof arteHlsAudioMetadata>,
    characteristics: string
  ) =>
    meta.audioDescription ||
    track.describesVideo ||
    /audiodeskription|hörfilm|audio\s*description/i.test(`${characteristics},${track.name}`);

  const isSignLanguage = (
    track: HlsMediaTrack,
    meta: ReturnType<typeof arteHlsAudioMetadata>,
    characteristics: string
  ) =>
    Boolean(meta.signLanguage) ||
    /\b(?:geb[äa]rdensprache|gebaerdensprache|langue\s+des\s+signes|sign\s+language)\b|(?:^|[._,-])(?:dgs|lsf)(?:[._,-]|$)/i.test(
      `${characteristics},${track.name}`
    );

  const audioCandidates = manifest.audioTracks
    .filter((track) => Boolean(track.uri))
    .map((track) => {
      const characteristics = track.characteristics.join(",");
      const meta = arteHlsAudioMetadata(track.language ?? undefined, characteristics);
      return {
        track,
        meta,
        isGerman: isGermanLanguageCode(meta.audioLanguage),
        isAd: isAudioDescription(track, meta, characteristics),
        isSign: isSignLanguage(track, meta, characteristics),
        isClear: isClearSpeech(track),
      };
    });

  const germanStandard = audioCandidates
    .filter(
      (candidate) =>
        candidate.isGerman && !candidate.isAd && !candidate.isSign && !candidate.isClear
    )
    .map((candidate) => candidate.track);
  const germanClear = audioCandidates
    .filter(
      (candidate) => candidate.isGerman && !candidate.isAd && !candidate.isSign && candidate.isClear
    )
    .map((candidate) => candidate.track);

  let preferredPool: HlsMediaTrack[] = germanStandard.length ? germanStandard : germanClear;
  if (!preferredPool.length && options?.allowFallbackAudio) {
    const germanAd = audioCandidates
      .filter((candidate) => candidate.isGerman && candidate.isAd)
      .map((candidate) => candidate.track);
    const otherStandard = audioCandidates
      .filter((candidate) => !candidate.isGerman && !candidate.isAd && !candidate.isSign)
      .map((candidate) => candidate.track);
    const signTracks = audioCandidates
      .filter((candidate) => candidate.isSign)
      .map((candidate) => candidate.track);
    const otherAd = audioCandidates
      .filter((candidate) => !candidate.isGerman && candidate.isAd)
      .map((candidate) => candidate.track);
    preferredPool = germanAd.length
      ? germanAd
      : otherStandard.length
        ? otherStandard
        : signTracks.length
          ? signTracks
          : otherAd;
  } else if (!preferredPool.length) {
    if (options?.allowOriginalAudio) {
      const otherStandard = audioCandidates
        .filter((candidate) => !candidate.isGerman && !candidate.isAd && !candidate.isSign)
        .map((candidate) => candidate.track);
      if (otherStandard.length) preferredPool = otherStandard;
    }
    if (!preferredPool.length && options?.allowAudioDescription) {
      const adPool = audioCandidates
        .filter((candidate) => candidate.isAd && (candidate.isGerman || options.allowOriginalAudio))
        .map((candidate) => candidate.track);
      if (adPool.length) preferredPool = adPool;
    }
    if (!preferredPool.length && options?.allowSignLanguage) {
      const signPool = audioCandidates
        .filter((candidate) => candidate.isSign)
        .map((candidate) => candidate.track);
      if (signPool.length) preferredPool = signPool;
    }
  }
  if (!preferredPool.length) throw Error("German standard audio unavailable");

  // Deterministic choice across multiple tracks (DEFAULT=YES first, then URI order).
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
      bandwidthBps: variant.averageBandwidth ?? variant.bandwidth,
      codecs: variant.codecs,
    }))
    .sort(
      (a, b) =>
        b.height - a.height ||
        b.width - a.width ||
        (b.bandwidthBps ?? 0) - (a.bandwidthBps ?? 0) ||
        a.videoUrl.localeCompare(b.videoUrl)
    );

  if (!videos.length) throw Error("ARTE video rendition unavailable");

  const subtitleLanguageSet = new Set<string>();
  const hohSubtitleLanguages = new Set<string>();
  const subtitleTracks: SourceSubtitleTrack[] = [];
  const seenSubtitleUris = new Set<string>();
  for (const sub of manifest.subtitleTracks) {
    const rawLang = sub.language?.trim().toLowerCase();
    const iso1 =
      rawLang && !["und", "unknown", "zxx", "mul"].includes(rawLang)
        ? normalizeLanguageIso639_1(rawLang)
        : null;
    if (iso1 && iso1 !== "und" && iso1 !== "multi") {
      subtitleLanguageSet.add(iso1);
    }
    const hearingImpaired =
      sub.transcribesSpokenDialog ||
      sub.describesMusicAndSound ||
      /hoh|sdh|h[öo]rgesch[äa]digt|sourd|malentendant/i.test(sub.name);
    if (hearingImpaired && iso1 && iso1 !== "und" && iso1 !== "multi") {
      hohSubtitleLanguages.add(iso1);
    }
    if (sub.uri && !seenSubtitleUris.has(sub.uri)) {
      seenSubtitleUris.add(sub.uri);
      const iso2 = (iso1 ? normalizeLanguageIso639_2(iso1) : null) ?? "deu";
      subtitleTracks.push({
        url: sub.uri,
        language: iso2,
        format: "hls",
        ...(hearingImpaired ? { hearingImpaired: true } : {}),
        ...(sub.forced ? { forced: true } : {}),
        ...(sub.name ? { label: sub.name } : {}),
      });
    }
  }
  const chosenCharacteristics = chosenAudio.characteristics.join(",");
  const audioMeta = arteHlsAudioMetadata(chosenAudio.language ?? undefined, chosenCharacteristics);
  const normalizedAudioLang = audioMeta.audioLanguage
    ? normalizeLanguageIso639_1(audioMeta.audioLanguage)
    : null;
  const audioLanguage =
    normalizedAudioLang && normalizedAudioLang !== "und" && normalizedAudioLang !== "multi"
      ? normalizedAudioLang
      : null;
  const audioDescription = isAudioDescription(chosenAudio, audioMeta, chosenCharacteristics);
  const signLanguage = isSignLanguage(chosenAudio, audioMeta, chosenCharacteristics);
  const primaryIsGermanStandard =
    isGermanLanguageCode(audioMeta.audioLanguage) && !audioDescription && !signLanguage;
  const mediaCodecs: SourceMediaCodecs | undefined = parseHlsCodecsToSourceMediaCodecs(
    videos[0].codecs,
    chosenAudio.channels
  );

  // Optional verified non-German original audio track for dual-audio MKV (E2.2); never AD/DGS.
  const secondaryCandidate = primaryIsGermanStandard
    ? manifest.audioTracks
        .filter((track) => {
          if (!track.uri || track.uri === audioUrl || track.describesVideo) return false;
          const characteristics = track.characteristics.join(",");
          const meta = arteHlsAudioMetadata(track.language ?? undefined, characteristics);
          if (
            !meta.audioLanguage ||
            isGermanLanguageCode(meta.audioLanguage) ||
            meta.audioDescription ||
            /audiodeskription|hörfilm|gebärdensprache|\bdgs\b/i.test(
              `${characteristics},${track.name}`
            )
          ) {
            return false;
          }
          return true;
        })
        .sort((a, b) => {
          const defA = a.isDefault ? 0 : 1;
          const defB = b.isDefault ? 0 : 1;
          return defA - defB || (a.uri ?? "").localeCompare(b.uri ?? "");
        })[0]
    : undefined;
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
    videoUrl: videos[0].videoUrl,
    width: videos[0].width,
    height: videos[0].height,
    bandwidthBps: videos[0].bandwidthBps,
    audioUrl,
    audioLanguage,
    audioDescription,
    signLanguage,
    originalVersion: audioMeta.originalVersion,
    clearSpeech: isClearSpeech(chosenAudio),
    subtitleLanguages: [...subtitleLanguageSet],
    hohSubtitleLanguages: [...hohSubtitleLanguages],
    subtitleTracks,
    ...(mediaCodecs ? { mediaCodecs } : {}),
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

async function fetchArteHlsManifest(
  master: string,
  budget: HttpRequestBudget,
  signal?: AbortSignal
): Promise<string> {
  if (!isArteHls(master)) throw Error("Invalid ARTE manifest");
  const cleanUrl = master.split("#")[0];
  const response = await fetchWithRetry(
    cleanUrl,
    { signal, redirect: "error" },
    { requestBudget: budget, maxRetries: 0 }
  );
  if (!response.ok) {
    void response.body?.cancel().catch(() => {});
    throw Error("ARTE manifest unavailable");
  }
  return readBoundedProviderText(response, budget.deadlineAt, 1024 * 1024, signal);
}

/** Inspect an ARTE HLS manifest for enrichment, returning truthful audio language/AD even on non-German or AD-only manifests. */
export async function inspectArteHls(
  master: string,
  budget = new HttpRequestBudget(),
  signal?: AbortSignal,
  maximumHeight: number | undefined = getStreamHeight(master)
) {
  const text = await fetchArteHlsManifest(master, budget, signal);
  return parseArteHls(text, master, maximumHeight, { allowFallbackAudio: true });
}

export async function resolveArteHls(
  master: string,
  budget = new HttpRequestBudget(),
  signal?: AbortSignal,
  maximumHeight: number | undefined = getStreamHeight(master),
  options?: ParseArteHlsOptions
) {
  const text = await fetchArteHlsManifest(master, budget, signal);
  return parseArteHls(text, master, maximumHeight, options);
}

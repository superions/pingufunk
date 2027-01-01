import { z } from "zod";
import { sourceInstant, type SourceAvailability } from "@/lib/content-dates";
import { isGermanLanguageCode } from "@/lib/language-policy";
import { normalizeLanguageIso639_1, normalizeLanguageIso639_2 } from "@/lib/languages";
import type {
  SourceAudioKind,
  SourceAudioTrack,
  SourceSubtitleFormat,
  SourceSubtitleTrack,
} from "../types";
import type { ZdfDocumentData, ZdfMediaRendition } from "./types";
import { isSafeHttpsMediaUrl, isZdfHlsUrl, isZdfProgressiveMp4 } from "./urls";

const ptmdAudioTrackSchema = z.object({
  uri: z.string().max(16_384),
  language: z.string().max(64).nullish(),
  class: z.string().max(64).nullish(),
  cdn: z.string().max(64).nullish(),
  label: z.string().max(128).nullish(),
});

const ptmdQualitySchema = z.object({
  quality: z.string().max(64).nullish(),
  hd: z.boolean().nullish(),
  width: z.number().int().positive().max(65_536).nullish(),
  height: z.number().int().positive().max(65_536).nullish(),
  bitrate: z.number().positive().finite().nullish(),
  audio: z
    .object({
      tracks: z.array(ptmdAudioTrackSchema).max(32).default([]),
    })
    .nullish(),
});

const ptmdFormitaetSchema = z.object({
  type: z.string().max(128).nullish(),
  mimeType: z.string().max(128).nullish(),
  url: z.string().max(16_384).nullish(),
  language: z.string().max(64).nullish(),
  class: z.string().max(64).nullish(),
  width: z.number().int().positive().max(65_536).nullish(),
  height: z.number().int().positive().max(65_536).nullish(),
  qualities: z.array(ptmdQualitySchema).max(32).default([]),
});

const ptmdCaptionSchema = z.object({
  uri: z.string().max(16_384),
  language: z.string().max(64).nullish(),
  format: z.string().max(64).nullish(),
  class: z.string().max(64).nullish(),
  label: z.string().max(128).nullish(),
});

const ptmdPayloadSchema = z.object({
  documentId: z.string().max(256).nullish(),
  basename: z.string().max(256).nullish(),
  status: z
    .object({
      statusCode: z.string().max(64).nullish(),
    })
    .nullish(),
  attributes: z
    .object({
      beginDate: z.string().max(64).nullish(),
      endDate: z.string().max(64).nullish(),
      visibleFrom: z.string().max(64).nullish(),
      visibleTo: z.string().max(64).nullish(),
      geoblocked: z.boolean().nullish(),
      geoLocation: z.union([z.string(), z.object({ value: z.string().nullish() })]).nullish(),
      blockedByFsk: z.boolean().nullish(),
      fsk: z
        .union([
          z.string(),
          z.boolean(),
          z.object({
            blocked: z.boolean().nullish(),
            minimumAge: z.number().int().min(0).max(21).nullish(),
            fsk: z.string().max(32).nullish(),
          }),
        ])
        .nullish(),
      drm: z.boolean().nullish(),
      originalLanguage: z.string().max(64).nullish(),
    })
    .nullish(),
  priorityList: z
    .array(
      z.object({
        formitaeten: z.array(ptmdFormitaetSchema).max(64).default([]),
      })
    )
    .max(16)
    .default([]),
  captions: z.array(ptmdCaptionSchema).max(32).default([]),
});

function normalizeLang1(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const cleaned = raw.trim().toLowerCase();
  if (!cleaned || ["und", "unknown", "zxx", "mul"].includes(cleaned)) return null;
  const iso1 = normalizeLanguageIso639_1(cleaned);
  return iso1 && iso1 !== "und" && iso1 !== "multi" ? iso1 : null;
}

function normalizeLang2(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const cleaned = raw.trim().toLowerCase();
  if (!cleaned || ["und", "unknown", "zxx", "mul"].includes(cleaned)) return null;
  return normalizeLanguageIso639_2(cleaned) ?? null;
}

function inferCaptionFormat(format: string | null | undefined, uri: string): SourceSubtitleFormat {
  const lower = `${format ?? ""} ${uri}`.toLowerCase();
  if (lower.includes("vtt")) return "vtt";
  if (lower.includes("ttml") || lower.includes("ebu-tt")) return "ttml";
  if (lower.includes("srt")) return "srt";
  if (lower.includes("m3u8")) return "hls";
  return "xml";
}

function classifyTrackEdition(
  languageRaw: string | null | undefined,
  classRaw: string | null | undefined,
  labelRaw: string | null | undefined,
  uri: string,
  originalLanguage: string | null
): {
  audioLanguage: string | null;
  audioKind: SourceAudioKind;
  originalVersion: boolean;
  audioDescription: boolean;
  signLanguage: boolean;
  clearSpeech: boolean;
} {
  const cls = (classRaw ?? "").trim().toLowerCase();
  const label = (labelRaw ?? "").trim().toLowerCase();
  const combined = `${cls} ${label} ${uri.toLowerCase()}`;

  const audioDescription =
    cls === "ad" ||
    cls === "audio-description" ||
    /\b(?:audiodeskription|h[öo]rfilm|h[öo]rfassung)\b|(?:^|[._-])ad(?:[._-]|$)/i.test(combined);
  const signLanguage =
    cls === "dgs" ||
    cls === "sign-language" ||
    /\b(?:geb[äa]rdensprache|gebaerdensprache)\b|(?:^|[._-])dgs(?:[._-]|$)/i.test(combined);
  const clearSpeech =
    cls === "ks" ||
    cls === "clear" ||
    cls === "clear-speech" ||
    cls === "speech-optimized" ||
    /\b(?:klare[\s_-]+sprache|clear[\s_-]*speech)\b/i.test(combined);

  let audioLanguage = normalizeLang1(languageRaw);
  if (!audioLanguage && /\b(?:englisch|english)\b/i.test(label)) audioLanguage = "en";
  else if (!audioLanguage && /\b(?:franz[öo]sisch|french)\b/i.test(label)) audioLanguage = "fr";
  else if (!audioLanguage && /\b(?:deutsch|german)\b/i.test(label)) audioLanguage = "de";

  const isGerman = isGermanLanguageCode(audioLanguage);
  const explicitOvClass =
    cls === "ov" ||
    cls === "ot" ||
    cls === "original" ||
    cls === "omu" ||
    /\b(?:originalton|originalfassung|originalversion)\b/i.test(label);

  // German standard audio is never flagged as OV even when originalLanguage is German.
  const originalVersion =
    !audioDescription &&
    !signLanguage &&
    !isGerman &&
    (explicitOvClass ||
      (audioLanguage !== null &&
        (originalLanguage === null || audioLanguage === originalLanguage)));

  let audioKind: SourceAudioKind = "standard";
  if (audioDescription) audioKind = "audio-description";
  else if (signLanguage) audioKind = "sign-language";
  else if (clearSpeech) audioKind = "clear-speech";
  else if (originalVersion) audioKind = "original";

  return {
    audioLanguage,
    audioKind,
    originalVersion,
    audioDescription,
    signLanguage,
    clearSpeech,
  };
}

function buildZdfAvailability(
  beginsAt: number | null,
  endsAt: number | null,
  urls: string[],
  nowSec: number
): SourceAvailability {
  if (beginsAt === null && endsAt === null) return { state: "unknown" };
  if (beginsAt !== null && endsAt !== null && beginsAt > endsAt) return { state: "unknown" };
  const uniqueUrls = [...new Set(urls.filter(Boolean))].slice(0, 200);
  if (uniqueUrls.length === 0) return { state: "unknown" };
  return {
    state: "declared_rights",
    provenance: "zdf_player",
    checkedAt: nowSec,
    beginsAt,
    endsAt,
    urls: uniqueUrls,
  };
}

/** Preserve page-declared expiry and include Filmliste URLs alongside PTMD rendition URLs. */
export function buildEffectiveZdfAvailability(
  doc: ZdfDocumentData | null,
  urls: string[]
): SourceAvailability | undefined {
  if (!doc) return undefined;
  const beginsSec = doc.availableFrom ? doc.availableFrom.getTime() / 1000 : null;
  const endsSec = doc.availableUntil ? doc.availableUntil.getTime() / 1000 : null;
  if (beginsSec === null && endsSec === null) {
    return doc.availability.state === "declared_rights" ? doc.availability : undefined;
  }
  const combinedUrls = [...doc.renditions.map((r) => r.url), ...urls];
  return buildZdfAvailability(beginsSec, endsSec, combinedUrls, Date.now() / 1000);
}

/** Parse a validated ZDF/3sat PTMD v2 payload into structured renditions, captions, and rights. */
export function parseZdfPtmdPayload(
  raw: unknown,
  websiteUrl: string,
  nowMs = Date.now()
): ZdfDocumentData | null {
  const parsed = ptmdPayloadSchema.safeParse(raw);
  if (!parsed.success) return null;
  const data = parsed.data;
  const attrs = data.attributes;
  const statusCode = (data.status?.statusCode ?? "ok").toLowerCase();

  const beginsSec = sourceInstant(attrs?.beginDate ?? attrs?.visibleFrom ?? undefined);
  const endsSec = sourceInstant(attrs?.endDate ?? attrs?.visibleTo ?? undefined);
  const nowSec = nowMs / 1000;

  const geoblocked = statusCode === "wronglocation" || attrs?.geoblocked === true;
  const fskBlocked =
    statusCode === "blockedbyfsk" ||
    attrs?.blockedByFsk === true ||
    (typeof attrs?.fsk === "object" && attrs.fsk !== null && attrs.fsk.blocked === true);
  let fskMinimumAge: number | null = null;
  if (typeof attrs?.fsk === "string") {
    const ageMatch = /(\d{1,2})/.exec(attrs.fsk);
    if (ageMatch) fskMinimumAge = Number(ageMatch[1]);
  } else if (typeof attrs?.fsk === "object" && attrs.fsk !== null) {
    if (typeof attrs.fsk.minimumAge === "number") {
      fskMinimumAge = attrs.fsk.minimumAge;
    } else if (typeof attrs.fsk.fsk === "string") {
      const ageMatch = /(\d{1,2})/.exec(attrs.fsk.fsk);
      if (ageMatch) fskMinimumAge = Number(ageMatch[1]);
    }
  }
  const drmProtected = attrs?.drm === true;
  const expired =
    statusCode === "expired" || statusCode === "notfound" || (endsSec !== null && endsSec < nowSec);

  const originalLanguage = normalizeLang1(attrs?.originalLanguage);
  const subtitleTracks: SourceSubtitleTrack[] = [];
  const seenCaptions = new Set<string>();
  for (const caption of data.captions) {
    if (!isSafeHttpsMediaUrl(caption.uri) || seenCaptions.has(caption.uri)) continue;
    seenCaptions.add(caption.uri);
    const cls = (caption.class ?? "").trim().toLowerCase();
    const label = caption.label?.trim();
    const hearingImpaired =
      cls === "hoh" ||
      cls === "sdh" ||
      cls === "hearing-impaired" ||
      /\b(?:h[öo]rgesch[äa]digt|hoh|sdh)\b/i.test(label ?? "");
    const forced = cls === "forced";
    subtitleTracks.push({
      url: caption.uri,
      language: normalizeLang2(caption.language) ?? "deu",
      format: inferCaptionFormat(caption.format, caption.uri),
      ...(hearingImpaired ? { hearingImpaired: true } : {}),
      ...(forced ? { forced: true } : {}),
      ...(label ? { label } : {}),
    });
  }

  const defaultSubtitleLang = subtitleTracks[0] ? normalizeLang1(subtitleTracks[0].language) : null;
  const renditions: ZdfMediaRendition[] = [];
  const audioTracksMap = new Map<string, SourceAudioTrack>();
  const seenRenditionKeys = new Set<string>();

  const pushRendition = (
    uri: string,
    mimeType: string,
    lang: string | null | undefined,
    cls: string | null | undefined,
    label: string | null | undefined,
    width: number | null,
    height: number | null,
    bandwidthBps: number | null
  ) => {
    if (!isSafeHttpsMediaUrl(uri)) return;
    const isHls = isZdfHlsUrl(uri) || /mpegurl/i.test(mimeType);
    const isMp4 = isZdfProgressiveMp4(uri) || /video\/mp4/i.test(mimeType);
    if (!isHls && !isMp4) return;
    const edition = classifyTrackEdition(lang, cls, label, uri, originalLanguage);
    const dedupeKey = `${uri}|${edition.audioLanguage ?? ""}|${edition.audioKind}`;
    if (seenRenditionKeys.has(dedupeKey)) return;
    seenRenditionKeys.add(dedupeKey);

    renditions.push({
      url: uri,
      protocol: isHls ? "hls" : "mp4",
      mimeType: mimeType || (isHls ? "application/x-mpegURL" : "video/mp4"),
      width,
      height,
      bandwidthBps,
      audioLanguage: edition.audioLanguage,
      audioKind: edition.audioKind,
      originalVersion: edition.originalVersion,
      audioDescription: edition.audioDescription,
      signLanguage: edition.signLanguage,
      clearSpeech: edition.clearSpeech,
      subtitleLanguage: defaultSubtitleLang,
    });

    // Record only HLS audio track declarations here; progressive OV-MP4 selection is handled
    // deterministically by `extractZdfOriginalAudioTrack` (smallest bitrate/resolution) so
    // PTMD never attaches a high-bitrate 1080p OV MP4 into `audioTracks` for progressive jobs.
    if (isHls) {
      const audioLang2 = normalizeLang2(edition.audioLanguage) ?? edition.audioLanguage ?? "und";
      const trackKey = `${audioLang2}:${edition.audioKind}`;
      if (!audioTracksMap.has(trackKey)) {
        audioTracksMap.set(trackKey, {
          language: audioLang2,
          kind: edition.audioKind,
          ...(label?.trim() ? { label: label.trim() } : {}),
          url: uri,
        });
      }
    }
  };

  for (const priority of data.priorityList) {
    for (const formitaet of priority.formitaeten) {
      const mimeType = formitaet.mimeType ?? "";
      if (formitaet.url) {
        pushRendition(
          formitaet.url,
          mimeType,
          formitaet.language,
          formitaet.class,
          null,
          formitaet.width ?? null,
          formitaet.height ?? null,
          null
        );
      }
      for (const quality of formitaet.qualities) {
        for (const track of quality.audio?.tracks ?? []) {
          pushRendition(
            track.uri,
            mimeType,
            track.language ?? formitaet.language,
            track.class ?? formitaet.class,
            track.label,
            quality.width ?? formitaet.width ?? null,
            quality.height ?? formitaet.height ?? null,
            quality.bitrate ?? null
          );
        }
      }
    }
  }

  return {
    canonicalId: data.documentId ?? data.basename ?? null,
    websiteUrl,
    title: null,
    durationSeconds: null,
    availableFrom: beginsSec !== null ? new Date(beginsSec * 1000) : null,
    availableUntil: endsSec !== null ? new Date(endsSec * 1000) : null,
    geoblocked,
    fskBlocked,
    ...(fskMinimumAge !== null ? { fskMinimumAge } : {}),
    drmProtected,
    expired,
    ptmdUrl: null,
    originalLanguage,
    renditions,
    subtitleTracks,
    audioTracks: [...audioTracksMap.values()],
    availability: buildZdfAvailability(
      beginsSec,
      endsSec,
      renditions.map((r) => r.url),
      nowSec
    ),
  };
}

import type { LanguageEdition } from "@/lib/language-editions";
import type { ApiResultItem } from "@/types";

export type MatchExplainRequest =
  | { kind: "series"; tvdbId: number; season?: number; episode?: number }
  | { kind: "movie"; tmdbId: number };

export interface MatchExplainEnrichmentSummary {
  cached: boolean;
  sourceModule: string | null;
  audioLanguage: string | null;
  resolution: string | null;
  audioDescription: boolean;
  signLanguage: boolean;
  originalVersion: boolean;
  clearSpeech: boolean;
  availableUntil: string | null;
}

export interface MatchExplainCandidate {
  channel: string;
  topic: string;
  title: string;
  durationSeconds: number;
  broadcastAt: number;
  enrichment: MatchExplainEnrichmentSummary;
  languagePolicy: {
    allowed: boolean;
    audioEvidence: "german" | "other" | "unknown";
    reason: string;
  };
  matching: {
    matched: boolean;
    detail: string;
    matchedEpisode?: string;
  };
  verdict: "matched" | "rejected";
  releaseTitle: string | null;
  rejectionStage: "stream" | "matching" | "language_policy" | null;
  rejectionReason: string | null;
}

export interface MatchExplainResult {
  query: MatchExplainRequest;
  target: {
    found: boolean;
    source: "arr_inventory" | "metadata_cache" | "missing";
    title: string | null;
    year: number | null;
    runtimeMinutes: number | null;
    aliases: string[];
  };
  catalogueCount: number;
  matchedCount: number;
  rejectedCount: number;
  candidates: MatchExplainCandidate[];
}

export interface StoredEnrichmentLike {
  sourceModule: string | null;
  audioLanguage: string | null;
  subtitleLanguagesJson?: string | null;
  width: number | null;
  height: number | null;
  audioDescription: boolean;
  signLanguage: boolean;
  originalVersion: boolean;
  clearSpeech: boolean;
  availableUntil: Date | null;
}

export function primaryUrl(item: ApiResultItem): string {
  return item.url_video_hd || item.url_video || item.url_video_low || item.url_website || "";
}

export function parseJsonStringArray(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed)
      ? parsed.filter((entry): entry is string => typeof entry === "string" && entry.trim() !== "")
      : [];
  } catch {
    return [];
  }
}

export function summarizeEnrichment(
  item: ApiResultItem,
  edition: LanguageEdition,
  enriched?: StoredEnrichmentLike
): MatchExplainEnrichmentSummary {
  return {
    cached: Boolean(enriched),
    sourceModule: enriched?.sourceModule ?? null,
    audioLanguage: enriched?.audioLanguage ?? item.audioLanguage ?? null,
    resolution: enriched?.width && enriched?.height ? `${enriched.width}x${enriched.height}` : null,
    audioDescription: Boolean(enriched?.audioDescription || edition.audioDescription),
    signLanguage: Boolean(enriched?.signLanguage || edition.signLanguage),
    originalVersion: Boolean(enriched?.originalVersion || edition.originalVersion),
    clearSpeech: Boolean(enriched?.clearSpeech || edition.clearSpeech),
    availableUntil: enriched?.availableUntil?.toISOString() ?? null,
  };
}

export function explainLanguageRejection(edition: LanguageEdition, allowed: boolean): string {
  if (allowed) {
    if (edition.audioEvidence === "german") return "Deutsch nachgewiesen (zugelassen)";
    if (edition.audioEvidence === "unknown") return "Ungeprüfte Fassung (per Policy zugelassen)";
    return "Fremdsprache (per Policy zugelassen)";
  }
  if (edition.audioDescription) return "Ausgeschlossen durch LanguagePolicy: Audiodeskription (AD)";
  if (edition.signLanguage) return "Ausgeschlossen durch LanguagePolicy: Gebärdensprache (DGS)";
  if (edition.clearSpeech) return "Ausgeschlossen durch LanguagePolicy: Klare Sprache";
  if (edition.originalVersion || edition.audioEvidence === "other") {
    return edition.germanSubtitles
      ? "Ausgeschlossen durch LanguagePolicy: Originalton mit deutschen Untertiteln (OmU)"
      : "Ausgeschlossen durch LanguagePolicy: Originalton / Fremdsprache (OV)";
  }
  return "Ausgeschlossen durch LanguagePolicy: Ungeprüfte Fassung ohne Sprachnachweis";
}

function sanitizeReleaseSegment(text: string): string {
  return text
    .replace(/ä/g, "ae")
    .replace(/ö/g, "oe")
    .replace(/ü/g, "ue")
    .replace(/Ä/g, "Ae")
    .replace(/Ö/g, "Oe")
    .replace(/Ü/g, "Ue")
    .replace(/ß/g, "ss")
    .replace(/[^A-Za-z0-9]+/g, ".")
    .replace(/^\.+|\.+$/g, "");
}

export function previewReleaseTitle(
  baseTitle: string,
  suffix: string,
  item: ApiResultItem,
  edition: LanguageEdition
): string {
  const tokens = [sanitizeReleaseSegment(baseTitle), suffix];
  // `edition.titleTokens` already prepends `GERMAN` when `audioEvidence === "german"`.
  if (edition.titleTokens.length > 0) tokens.push(...edition.titleTokens);
  tokens.push(item.url_video_hd ? "1080p" : "720p", "WEB", "H264-Pingufunk");
  return tokens.filter(Boolean).join(".");
}

export function buildExplainCandidate(
  item: ApiResultItem,
  enrichment: MatchExplainEnrichmentSummary,
  edition: LanguageEdition,
  policyAllowed: boolean,
  policyReason: string,
  outcome: Pick<
    MatchExplainCandidate,
    "matching" | "verdict" | "releaseTitle" | "rejectionStage" | "rejectionReason"
  >
): MatchExplainCandidate {
  return {
    channel: item.channel,
    topic: item.topic,
    title: item.title,
    durationSeconds: item.duration,
    broadcastAt: item.contentDates?.broadcastAt ?? item.filmlisteTimestamp,
    enrichment,
    languagePolicy: {
      allowed: policyAllowed,
      audioEvidence: edition.audioEvidence,
      reason: policyReason,
    },
    ...outcome,
  };
}

export function missingExplainResult(query: MatchExplainRequest): MatchExplainResult {
  return {
    query,
    target: {
      found: false,
      source: "missing",
      title: null,
      year: null,
      runtimeMinutes: null,
      aliases: [],
    },
    catalogueCount: 0,
    matchedCount: 0,
    rejectedCount: 0,
    candidates: [],
  };
}

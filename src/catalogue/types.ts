import { createHash } from "node:crypto";
import { catalogueMetadata } from "@/lib/catalogue-metadata";
import type { ApiResultItem } from "@/types";
import type { ContentQueryField } from "@/types/provider";

export interface CatalogueEntry {
  /** Deterministic SHA-256 hex digest over channel + topic + title + primary video URL. */
  id: string;
  channel: string;
  topic: string;
  title: string;
  description: string;
  duration: number;
  size: number;
  /** Unix epoch seconds of original broadcast date (0 if unknown). */
  broadcastAt: number;
  /** Unix epoch seconds of Filmliste update timestamp (0 if unknown). */
  catalogueUpdatedAt: number;
  urlWebsite: string;
  urlVideo: string;
  urlVideoHd: string;
  urlVideoLow: string;
  urlSubtitle: string;
  isNew: boolean;
}

export interface CatalogueSearchQuery {
  queries: ContentQueryField[];
  limit?: number;
  offset?: number;
  minDurationSeconds?: number;
  channels?: string[];
  excludeChannels?: string[];
  sortBy?: "broadcastAt" | "catalogueUpdatedAt" | "timestamp" | "filmlisteTimestamp";
  sortOrder?: "asc" | "desc";
  /** Include future broadcast timestamps (default true, matching MediathekViewWeb). */
  future?: boolean;
}

export interface CatalogueRecentOptions {
  limit?: number;
  offset?: number;
  sinceTimestamp?: number;
  minDurationSeconds?: number;
  channels?: string[];
  excludeChannels?: string[];
  sortBy?: "broadcastAt" | "catalogueUpdatedAt";
}

export interface CatalogueSyncMeta {
  etag?: string | null;
  lastModified?: string | null;
  syncedAt?: Date;
  error?: string | null;
}

export interface CatalogueStatus {
  backend: "sqlite" | "postgresql";
  itemCount: number;
  lastFullSyncAt: string | null;
  lastDiffSyncAt: string | null;
  fullEtag: string | null;
  fullLastModified: string | null;
  diffEtag: string | null;
  diffLastModified: string | null;
  lastError: string | null;
  updatedAt: string | null;
}

export interface CatalogueReplaceResult {
  itemCount: number;
  durationMs: number;
}

export interface CatalogueDiffResult {
  upsertedCount: number;
  itemCount: number;
  durationMs: number;
}

export interface CatalogueDownloadMetadata {
  urlSubtitle: string | null;
  channel: string;
  broadcastAt: number;
}

export interface CatalogueStore {
  readonly backend: "sqlite" | "postgresql";
  replaceAll(
    entries: AsyncIterable<CatalogueEntry> | Iterable<CatalogueEntry>,
    meta?: CatalogueSyncMeta
  ): Promise<CatalogueReplaceResult>;
  applyDiff(
    entries: AsyncIterable<CatalogueEntry> | Iterable<CatalogueEntry>,
    meta?: CatalogueSyncMeta
  ): Promise<CatalogueDiffResult>;
  touchSyncTimestamp(mode: "full" | "diff", syncedAt?: Date): Promise<void>;
  recordSyncError(message: string): Promise<void>;
  search(query: CatalogueSearchQuery): Promise<CatalogueEntry[]>;
  recent(options?: CatalogueRecentOptions): Promise<CatalogueEntry[]>;
  /** Look up optional Filmliste subtitle URL, broadcaster, and broadcast date in one local query. */
  findDownloadMetadataByVideoUrl(videoUrl: string): Promise<CatalogueDownloadMetadata | null>;
  /** Look up an optional Filmliste subtitle URL by canonical video URL (token-free fallback). */
  findSubtitleUrlByVideoUrl(videoUrl: string): Promise<string | null>;
  status(): Promise<CatalogueStatus>;
  close(): Promise<void>;
}

/** Deterministic SHA-256 identity for a Filmliste entry without autoincrement sequences. */
export function catalogueEntryId(
  entry: Pick<CatalogueEntry, "channel" | "topic" | "title" | "urlVideo" | "urlVideoHd">
): string {
  const mediaKey = entry.urlVideo || entry.urlVideoHd || "";
  return createHash("sha256")
    .update(`${entry.channel}\0${entry.topic}\0${entry.title}\0${mediaKey}`)
    .digest("hex");
}

/** Convert a local CatalogueEntry into Pingufunk's canonical ApiResultItem contract. */
export function catalogueEntryToApiItem(entry: CatalogueEntry): ApiResultItem {
  return {
    id: entry.id,
    channel: entry.channel,
    topic: entry.topic,
    title: entry.title,
    description: entry.description,
    filmlisteTimestamp: entry.catalogueUpdatedAt || entry.broadcastAt,
    ...catalogueMetadata({
      url_subtitle: entry.urlSubtitle || undefined,
      contentDates: {
        catalogueUpdatedAt: entry.catalogueUpdatedAt || entry.broadcastAt,
        broadcastAt: entry.broadcastAt || undefined,
      },
    }),
    duration: entry.duration,
    size: entry.size,
    url_website: entry.urlWebsite,
    url_video: entry.urlVideo,
    url_video_hd: entry.urlVideoHd,
    url_video_low: entry.urlVideoLow,
  };
}

/** Normalize text for backend-parity token and substring matching (preserves umlauts, folds hyphens). */
export function normalizeCatalogueText(value: string): string {
  return value
    .normalize("NFC")
    .toLocaleLowerCase("de-DE")
    .replace(/[-–—_/]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/** Fold combining diacritics and German ß so ASCII-stripped Arr queries match umlaut catalogue entries. */
export function foldCatalogueDiacritics(value: string): string {
  return normalizeCatalogueText(value)
    .replaceAll("ß", "ss")
    .normalize("NFD")
    .replace(/\p{Diacritic}/gu, "")
    .normalize("NFC");
}

/** Extract safe Unicode alphanumeric search tokens (preserving umlauts and ß). */
export function extractSearchTokens(value: string): string[] {
  const normalized = value.normalize("NFC").toLocaleLowerCase("de-DE");
  const matches = normalized.match(/[\p{L}\p{N}]+/gu);
  if (!matches) return [];
  return [...new Set(matches.filter((token) => token.length > 0))];
}

function fieldValue(entry: CatalogueEntry, field: string): string {
  switch (field) {
    case "channel":
      return entry.channel;
    case "topic":
      return entry.topic;
    case "title":
      return entry.title;
    case "description":
      return entry.description;
    default:
      return "";
  }
}

/**
 * Shared exact post-filter applied on both SQLite and PostgreSQL backends so both
 * return identical domain matches for topic/title/channel clauses, hyphens and umlauts.
 */
export function matchesCatalogueQueries(
  entry: CatalogueEntry,
  queries: ContentQueryField[]
): boolean {
  for (const clause of queries) {
    const raw = clause.query.trim();
    if (!raw) continue;
    const tokens = extractSearchTokens(raw);
    const normalizedNeedle = normalizeCatalogueText(raw);
    const foldedNeedle = foldCatalogueDiacritics(raw);
    const foldedTokens = extractSearchTokens(foldedNeedle);
    const fields = clause.fields.length > 0 ? clause.fields : ["topic", "title"];
    const matched = fields.some((field) => {
      const rawField = fieldValue(entry, field);
      const hay = normalizeCatalogueText(rawField);
      if (!hay) return false;
      if (normalizedNeedle && hay.includes(normalizedNeedle)) return true;
      if (tokens.length > 0 && tokens.every((token) => hay.includes(token))) return true;
      const foldedHay = foldCatalogueDiacritics(rawField);
      if (foldedNeedle && foldedHay.includes(foldedNeedle)) return true;
      if (foldedTokens.length === 0) return false;
      return foldedTokens.every((token) => foldedHay.includes(token));
    });
    if (!matched) return false;
  }
  return true;
}

export function resolveSortColumn(
  sortBy?: CatalogueSearchQuery["sortBy"]
): "broadcastAt" | "catalogueUpdatedAt" {
  if (sortBy === "broadcastAt" || sortBy === "timestamp") return "broadcastAt";
  return "catalogueUpdatedAt";
}

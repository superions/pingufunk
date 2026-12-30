import { createHash } from "node:crypto";
import { catalogueMetadata } from "@/lib/catalogue-metadata";
import type { ApiResultItem } from "@/types";
import type { ContentQueryField } from "@/types/provider";
import {
  escapeSqlLikeLiteral,
  extractFoldedQueryVariants,
  foldBasicDiacritics,
  foldCatalogueSearchText,
} from "./search-fold";

export { escapeSqlLikeLiteral, extractFoldedQueryVariants, foldCatalogueSearchText };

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
  /** Optional MediathekView Filmliste geo code (`DE`, `AT`, `CH`, `DE-AT-CH`, `EU`, or `""`). */
  geo?: string;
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
  topic?: string;
  title?: string;
  description?: string;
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
  entry: Pick<CatalogueEntry, "channel" | "topic" | "title" | "urlVideo" | "urlVideoHd"> & {
    urlVideoLow?: string;
  }
): string {
  const mediaKey = entry.urlVideo || entry.urlVideoHd || entry.urlVideoLow || "";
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
    ...(entry.geo ? { geo: entry.geo } : {}),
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

/** Build the indexed title+topic+channel search text stored on PostgreSQL `CatalogueItem.searchText`. */
export function buildCatalogueSearchText(
  entry: Pick<CatalogueEntry, "title" | "topic" | "channel">
): string {
  return foldCatalogueSearchText(`${entry.title} ${entry.topic} ${entry.channel}`);
}

/** Build the indexed description search text stored on PostgreSQL `CatalogueItem.descriptionSearch`. */
export function buildCatalogueDescriptionSearchText(
  entry: Pick<CatalogueEntry, "description">
): string {
  return foldCatalogueSearchText(entry.description);
}

/** Extract safe Unicode alphanumeric search tokens (preserving umlauts and ß). */
function extractSearchTokens(value: string): string[] {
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
 * return identical domain matches for topic/title/channel/description clauses,
 * umlauts/digraphs, ß/ss, accents, hyphens/punctuation, and German compounds.
 */
function matchesCatalogueQueries(entry: CatalogueEntry, queries: ContentQueryField[]): boolean {
  for (const clause of queries) {
    const raw = clause.query.trim();
    if (!raw) continue;
    const tokens = extractSearchTokens(raw);
    const normalizedNeedle = normalizeCatalogueText(raw);
    const foldedNeedle = foldBasicDiacritics(normalizeCatalogueText(raw));
    const queryVariants = extractFoldedQueryVariants(raw);
    const fields = clause.fields.length > 0 ? clause.fields : ["topic", "title"];
    const matched = fields.some((field) => {
      const rawField = fieldValue(entry, field);
      const hay = normalizeCatalogueText(rawField);
      if (!hay) return false;
      if (normalizedNeedle && hay.includes(normalizedNeedle)) return true;
      if (tokens.length > 0 && tokens.every((token) => hay.includes(token))) return true;
      const foldedHay = foldCatalogueSearchText(rawField);
      if (!foldedHay) return false;
      if (foldedNeedle && foldedHay.includes(foldedNeedle)) return true;
      return queryVariants.some(
        (variant) => variant.length > 0 && variant.every((token) => foldedHay.includes(token))
      );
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

const MAX_CATALOGUE_INT32 = 2_147_483_647;
const MAX_CATALOGUE_BIGINT = 9_223_372_036_854_775_807n;

/** Strip NUL bytes that PostgreSQL UTF-8 text columns reject so both backends stay identical. */
function stripCatalogueNul(value: string): string {
  return value.includes("\0") ? value.replaceAll("\0", "") : value;
}

export function toCatalogueNonNegativeInt32(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return 0;
  const truncated = Math.trunc(value);
  return truncated > MAX_CATALOGUE_INT32 ? MAX_CATALOGUE_INT32 : truncated;
}

/**
 * Reject bogus future timestamps beyond signed 32-bit Unix epoch (e.g. year 2204)
 * as unknown (0) on both SQLite and PostgreSQL so newest-first ordering stays clean.
 */
function toCatalogueEpochInt32(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return 0;
  const truncated = Math.trunc(value);
  return truncated > MAX_CATALOGUE_INT32 ? 0 : truncated;
}

function toCatalogueNonNegativeSize(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return 0;
  const truncated = Math.trunc(value);
  return Number.isSafeInteger(truncated) ? truncated : 0;
}

export function toCatalogueNonNegativeBigInt(value: number): bigint {
  const safe = toCatalogueNonNegativeSize(value);
  if (safe === 0) return 0n;
  const asBigInt = BigInt(safe);
  return asBigInt > MAX_CATALOGUE_BIGINT ? MAX_CATALOGUE_BIGINT : asBigInt;
}

/** Apply identical text and numeric boundary normalization before SQLite or PostgreSQL writes. */
export function normalizeCatalogueInputEntry(entry: CatalogueEntry): CatalogueEntry {
  return {
    id: stripCatalogueNul(entry.id),
    channel: stripCatalogueNul(entry.channel),
    topic: stripCatalogueNul(entry.topic),
    title: stripCatalogueNul(entry.title),
    description: stripCatalogueNul(entry.description),
    duration: toCatalogueNonNegativeInt32(entry.duration),
    size: toCatalogueNonNegativeSize(entry.size),
    broadcastAt: toCatalogueEpochInt32(entry.broadcastAt),
    catalogueUpdatedAt: toCatalogueEpochInt32(entry.catalogueUpdatedAt),
    urlWebsite: stripCatalogueNul(entry.urlWebsite),
    urlVideo: stripCatalogueNul(entry.urlVideo),
    urlVideoHd: stripCatalogueNul(entry.urlVideoHd),
    urlVideoLow: stripCatalogueNul(entry.urlVideoLow),
    urlSubtitle: stripCatalogueNul(entry.urlSubtitle),
    geo: stripCatalogueNul(entry.geo ?? "").trim(),
    isNew: Boolean(entry.isNew),
  };
}

export interface CatalogueSearchWindow {
  limit: number;
  offset: number;
  fetchLimit: number;
}

/** Compute bounded SQL fetch window shared by SQLite and PostgreSQL search implementations. */
export function resolveSearchWindow(query: CatalogueSearchQuery): CatalogueSearchWindow {
  const limit = Math.max(1, Math.min(query.limit ?? 100, 10_000));
  const offset = Math.max(0, query.offset ?? 0);
  const hasQueryTerms = query.queries.some((clause) => clause.query.trim().length > 0);
  const fetchLimit = hasQueryTerms
    ? Math.min(limit * 4 + offset + 200, 20_000)
    : Math.min(limit + offset, 20_000);
  return { limit, offset, fetchLimit };
}

/** Apply exact domain post-filtering and slice the requested offset/limit page. */
export function filterMatchedCatalogueEntries(
  entries: Iterable<CatalogueEntry>,
  queries: ContentQueryField[],
  offset: number,
  limit: number
): CatalogueEntry[] {
  const matched: CatalogueEntry[] = [];
  for (const entry of entries) {
    if (matchesCatalogueQueries(entry, queries)) {
      matched.push(entry);
      if (matched.length >= offset + limit) break;
    }
  }
  return matched.slice(offset, offset + limit);
}

import type { DatabaseSync } from "node:sqlite";
import { rmSync } from "node:fs";
import {
  extractFoldedSearchTokens,
  extractSearchTokens,
  foldCatalogueSearchText,
  type CatalogueEntry,
  type CatalogueSearchQuery,
} from "./types";

const SYNC_KEY = "filmliste";

export interface SqliteSyncStateRow {
  lastFullSyncAt: string | null;
  lastDiffSyncAt: string | null;
  fullEtag: string | null;
  fullLastModified: string | null;
  diffEtag: string | null;
  diffLastModified: string | null;
  lastError: string | null;
  updatedAt: string | null;
}

export const EMPTY_SYNC_STATE: SqliteSyncStateRow = {
  lastFullSyncAt: null,
  lastDiffSyncAt: null,
  fullEtag: null,
  fullLastModified: null,
  diffEtag: null,
  diffLastModified: null,
  lastError: null,
  updatedAt: null,
};

const FTS_REBUILD_BATCH_SIZE = 2_000;

/**
 * Populate the contentless-delete FTS5 index with diacritic- and ligature-folded
 * `title`, `topic`, and `channel` values in bounded O(1)-memory keyset batches so
 * no read cursor stays open across write transactions.
 */
export function populateSqliteFtsIndex(
  db: DatabaseSync,
  options: { manageTransaction?: boolean } = {}
): void {
  const manageTransaction = options.manageTransaction ?? true;
  const selectBatch = db.prepare(
    "SELECT rowid, title, topic, channel FROM items WHERE rowid > ? ORDER BY rowid ASC LIMIT ?"
  );
  const insertFts = db.prepare(
    "INSERT INTO items_fts(rowid, title, topic, channel) VALUES(?, ?, ?, ?)"
  );

  let lastRowid = 0;
  for (;;) {
    const batch = selectBatch.all(lastRowid, FTS_REBUILD_BATCH_SIZE) as Array<{
      rowid: number;
      title: string;
      topic: string;
      channel: string;
    }>;
    if (batch.length === 0) break;

    if (manageTransaction) db.exec("BEGIN");
    try {
      for (const row of batch) {
        insertFts.run(
          row.rowid,
          foldCatalogueSearchText(row.title),
          foldCatalogueSearchText(row.topic),
          foldCatalogueSearchText(row.channel)
        );
      }
      if (manageTransaction) db.exec("COMMIT");
    } catch (error) {
      if (manageTransaction) {
        try {
          db.exec("ROLLBACK");
        } catch {
          /* Ignore secondary rollback failure; rethrow primary error. */
        }
      }
      throw error;
    }

    lastRowid = Number(batch[batch.length - 1].rowid);
    if (batch.length < FTS_REBUILD_BATCH_SIZE) break;
  }
}

/**
 * Initialize or idempotently upgrade the local SQLite catalogue schema, including
 * video URL B-tree indexes and contentless-delete FTS5 indexing folded text (`ß/æ/œ/ø/ł/đ`).
 */
export function initCatalogueSchema(db: DatabaseSync): void {
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;
    PRAGMA temp_store = MEMORY;
    PRAGMA busy_timeout = 5000;
  `);

  const ftsMetaBefore = db
    .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'items_fts'")
    .get() as { sql?: string } | undefined;

  db.exec(`
    CREATE TABLE IF NOT EXISTS items (
      id TEXT PRIMARY KEY NOT NULL,
      channel TEXT NOT NULL,
      topic TEXT NOT NULL,
      title TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      duration INTEGER NOT NULL DEFAULT 0,
      size INTEGER NOT NULL DEFAULT 0,
      broadcast_at INTEGER NOT NULL DEFAULT 0,
      catalogue_updated_at INTEGER NOT NULL DEFAULT 0,
      url_website TEXT NOT NULL DEFAULT '',
      url_video TEXT NOT NULL DEFAULT '',
      url_video_hd TEXT NOT NULL DEFAULT '',
      url_video_low TEXT NOT NULL DEFAULT '',
      url_subtitle TEXT NOT NULL DEFAULT '',
      is_new INTEGER NOT NULL DEFAULT 0
    );

    CREATE INDEX IF NOT EXISTS items_channel_topic_idx ON items(channel, topic);
    CREATE INDEX IF NOT EXISTS items_broadcast_at_idx ON items(broadcast_at);
    CREATE INDEX IF NOT EXISTS items_catalogue_updated_at_idx ON items(catalogue_updated_at);
    CREATE INDEX IF NOT EXISTS items_url_video_hd_idx ON items(url_video_hd);
    CREATE INDEX IF NOT EXISTS items_url_video_idx ON items(url_video);
    CREATE INDEX IF NOT EXISTS items_url_video_low_idx ON items(url_video_low);

    CREATE TABLE IF NOT EXISTS sync_state (
      key TEXT PRIMARY KEY NOT NULL,
      item_count INTEGER NOT NULL DEFAULT 0,
      last_full_sync_at TEXT,
      last_diff_sync_at TEXT,
      full_etag TEXT,
      full_last_modified TEXT,
      diff_etag TEXT,
      diff_last_modified TEXT,
      last_error TEXT,
      updated_at TEXT NOT NULL
    );
  `);

  // Create or atomically upgrade `items_fts` when missing (including on a populated `items`
  // table) or when still on legacy external-content (`content='items'`) / `remove_diacritics 0`.
  const needsFtsCreateOrUpgrade =
    !ftsMetaBefore?.sql ||
    !ftsMetaBefore.sql.includes("remove_diacritics 2") ||
    !ftsMetaBefore.sql.includes("contentless_delete=1");

  if (needsFtsCreateOrUpgrade) {
    db.exec("BEGIN IMMEDIATE");
    try {
      db.exec(`
        DROP TABLE IF EXISTS items_fts;
        CREATE VIRTUAL TABLE items_fts USING fts5(
          title,
          topic,
          channel,
          content='',
          contentless_delete=1,
          tokenize='unicode61 remove_diacritics 2'
        );
      `);
      populateSqliteFtsIndex(db, { manageTransaction: false });
      db.exec("COMMIT");
    } catch (error) {
      try {
        db.exec("ROLLBACK");
      } catch {
        /* Ignore secondary rollback failure; rethrow primary error. */
      }
      throw error;
    }
  }
}

/** Detect an un-upgraded legacy FTS5 table when opened read-only under PINGUFUNK_WRITES_ENABLED=0. */
export function isLegacyUnfoldedSqliteFts(db: DatabaseSync): boolean {
  const ftsMeta = db
    .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'items_fts'")
    .get() as { sql?: string } | undefined;
  return Boolean(ftsMeta?.sql && !ftsMeta.sql.includes("contentless_delete=1"));
}

export function removeDbFiles(filePath: string): void {
  for (const suffix of ["", "-wal", "-shm"]) {
    try {
      rmSync(`${filePath}${suffix}`, { force: true });
    } catch {
      /* Ignore missing sidecars. */
    }
  }
}

export function readSqliteSyncState(db: DatabaseSync): SqliteSyncStateRow {
  const row = db
    .prepare(
      "SELECT last_full_sync_at, last_diff_sync_at, full_etag, full_last_modified, diff_etag, diff_last_modified, last_error, updated_at FROM sync_state WHERE key = ?"
    )
    .get(SYNC_KEY) as Record<string, unknown> | undefined;
  if (!row) return { ...EMPTY_SYNC_STATE };
  return {
    lastFullSyncAt: typeof row.last_full_sync_at === "string" ? row.last_full_sync_at : null,
    lastDiffSyncAt: typeof row.last_diff_sync_at === "string" ? row.last_diff_sync_at : null,
    fullEtag: typeof row.full_etag === "string" ? row.full_etag : null,
    fullLastModified: typeof row.full_last_modified === "string" ? row.full_last_modified : null,
    diffEtag: typeof row.diff_etag === "string" ? row.diff_etag : null,
    diffLastModified: typeof row.diff_last_modified === "string" ? row.diff_last_modified : null,
    lastError: typeof row.last_error === "string" ? row.last_error : null,
    updatedAt: typeof row.updated_at === "string" ? row.updated_at : null,
  };
}

export function upsertSqliteSyncState(
  db: DatabaseSync,
  state: {
    itemCount: number;
    lastFullSyncAt: string | null;
    lastDiffSyncAt: string | null;
    fullEtag: string | null;
    fullLastModified: string | null;
    diffEtag: string | null;
    diffLastModified: string | null;
    lastError: string | null;
    updatedAt: string;
  }
): void {
  db.prepare(
    `INSERT OR REPLACE INTO sync_state (
      key, item_count, last_full_sync_at, last_diff_sync_at,
      full_etag, full_last_modified, diff_etag, diff_last_modified,
      last_error, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    SYNC_KEY,
    state.itemCount,
    state.lastFullSyncAt,
    state.lastDiffSyncAt,
    state.fullEtag,
    state.fullLastModified,
    state.diffEtag,
    state.diffLastModified,
    state.lastError,
    state.updatedAt
  );
}

export function toSqliteItemParams(
  entry: CatalogueEntry
): [
  string,
  string,
  string,
  string,
  string,
  number,
  number,
  number,
  number,
  string,
  string,
  string,
  string,
  string,
  number,
] {
  return [
    entry.id,
    entry.channel,
    entry.topic,
    entry.title,
    entry.description,
    entry.duration,
    entry.size,
    entry.broadcastAt,
    entry.catalogueUpdatedAt,
    entry.urlWebsite,
    entry.urlVideo,
    entry.urlVideoHd,
    entry.urlVideoLow,
    entry.urlSubtitle,
    entry.isNew ? 1 : 0,
  ];
}

export function mapSqliteRow(row: Record<string, unknown>): CatalogueEntry {
  return {
    id: String(row.id),
    channel: String(row.channel),
    topic: String(row.topic),
    title: String(row.title),
    description: String(row.description ?? ""),
    duration: Number(row.duration ?? 0),
    size: Number(row.size ?? 0),
    broadcastAt: Number(row.broadcast_at ?? 0),
    catalogueUpdatedAt: Number(row.catalogue_updated_at ?? 0),
    urlWebsite: String(row.url_website ?? ""),
    urlVideo: String(row.url_video ?? ""),
    urlVideoHd: String(row.url_video_hd ?? ""),
    urlVideoLow: String(row.url_video_low ?? ""),
    urlSubtitle: String(row.url_subtitle ?? ""),
    isNew: Boolean(row.is_new),
  };
}

export function buildFtsMatchExpression(
  queries: CatalogueSearchQuery["queries"],
  options: { folded?: boolean } = {}
): string | null {
  const useFolded = options.folded ?? true;
  const tokenGroups: string[] = [];
  for (const clause of queries) {
    const raw = clause.query.trim();
    if (!raw) continue;
    const tokens = useFolded ? extractFoldedSearchTokens(raw) : extractSearchTokens(raw);
    if (tokens.length === 0) continue;
    const fields = clause.fields.filter((f) => ["title", "topic", "channel"].includes(f));
    const quoted = tokens.map((token) => `"${token.replaceAll('"', '""')}"*`);
    if (fields.length === 1) {
      tokenGroups.push(`(${quoted.map((q) => `${fields[0]}:${q}`).join(" AND ")})`);
    } else if (fields.length > 1 && fields.length < 3) {
      const perField = fields.map(
        (field) => `(${quoted.map((q) => `${field}:${q}`).join(" AND ")})`
      );
      tokenGroups.push(`(${perField.join(" OR ")})`);
    } else {
      tokenGroups.push(`(${quoted.join(" AND ")})`);
    }
  }
  return tokenGroups.length > 0 ? tokenGroups.join(" AND ") : null;
}

export function buildSqliteFilterConditions(
  options: {
    minDurationSeconds?: number;
    future?: boolean;
    sinceTimestamp?: number;
    sortCol?: string;
    channels?: string[];
    excludeChannels?: string[];
  },
  columnPrefix = ""
): { conditions: string[]; params: Array<string | number> } {
  const conditions: string[] = [];
  const params: Array<string | number> = [];

  if (options.sinceTimestamp && options.sinceTimestamp > 0 && options.sortCol) {
    conditions.push(`${columnPrefix}${options.sortCol} >= ?`);
    params.push(options.sinceTimestamp);
  }
  if (options.minDurationSeconds && options.minDurationSeconds > 0) {
    conditions.push(`${columnPrefix}duration >= ?`);
    params.push(options.minDurationSeconds);
  }
  if (options.future === false) {
    conditions.push(`${columnPrefix}broadcast_at <= ?`);
    params.push(Math.floor(Date.now() / 1000));
  }
  if (options.channels && options.channels.length > 0) {
    conditions.push(
      `LOWER(${columnPrefix}channel) IN (${options.channels.map(() => "?").join(", ")})`
    );
    params.push(...options.channels.map((c) => c.toLowerCase()));
  }
  if (options.excludeChannels && options.excludeChannels.length > 0) {
    conditions.push(
      `LOWER(${columnPrefix}channel) NOT IN (${options.excludeChannels.map(() => "?").join(", ")})`
    );
    params.push(...options.excludeChannels.map((c) => c.toLowerCase()));
  }

  return { conditions, params };
}

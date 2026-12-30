import type { DatabaseSync } from "node:sqlite";
import { rmSync } from "node:fs";
import {
  escapeSqlLikeLiteral,
  extractFoldedQueryVariants,
  foldCatalogueSearchText,
  type CatalogueEntry,
  type CatalogueSearchQuery,
} from "./types";

const SYNC_KEY = "filmliste";
const FTS_SCHEMA_MARKER = "description";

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

/**
 * Initialize or idempotently upgrade the local SQLite catalogue schema, including
 * video URL B-tree indexes and a 4-column pre-folded FTS5 index (`title`, `topic`,
 * `channel`, `description`) with full SQLite/PostgreSQL search parity.
 */
export function initCatalogueSchema(db: DatabaseSync): void {
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;
    PRAGMA temp_store = MEMORY;
    PRAGMA busy_timeout = 5000;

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
      geo TEXT NOT NULL DEFAULT '',
      is_new INTEGER NOT NULL DEFAULT 0
    );

    CREATE INDEX IF NOT EXISTS items_channel_topic_idx ON items(channel, topic);
    CREATE INDEX IF NOT EXISTS items_broadcast_at_idx ON items(broadcast_at);
    CREATE INDEX IF NOT EXISTS items_catalogue_updated_at_idx ON items(catalogue_updated_at);
    CREATE INDEX IF NOT EXISTS items_url_video_hd_idx ON items(url_video_hd);
    CREATE INDEX IF NOT EXISTS items_url_video_idx ON items(url_video);
    CREATE INDEX IF NOT EXISTS items_url_video_low_idx ON items(url_video_low);

    CREATE VIRTUAL TABLE IF NOT EXISTS items_fts USING fts5(
      title,
      topic,
      channel,
      description,
      tokenize='unicode61 remove_diacritics 2'
    );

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

  // Upgrade existing SQLite catalogue files created before the `geo` column existed.
  const itemCols = db.prepare("PRAGMA table_info(items)").all() as Array<{ name?: string }>;
  if (itemCols.length > 0 && !itemCols.some((col) => col.name === "geo")) {
    db.exec("ALTER TABLE items ADD COLUMN geo TEXT NOT NULL DEFAULT ''");
  }

  // Upgrade existing SQLite catalogue files created with legacy external-content FTS5
  // (`content='items'` / missing `description` / `remove_diacritics 0`) to pre-folded FTS5.
  const ftsMeta = db
    .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'items_fts'")
    .get() as { sql?: string } | undefined;
  const needsUpgrade =
    Boolean(ftsMeta?.sql) &&
    (ftsMeta!.sql!.includes("content='items'") ||
      !ftsMeta!.sql!.includes("remove_diacritics 2") ||
      !ftsMeta!.sql!.includes(FTS_SCHEMA_MARKER));
  if (needsUpgrade) {
    db.exec(`
      DROP TABLE items_fts;
      CREATE VIRTUAL TABLE items_fts USING fts5(
        title,
        topic,
        channel,
        description,
        tokenize='unicode61 remove_diacritics 2'
      );
    `);
    rebuildFoldedSqliteFts(db);
  }
}

/** Populate the standalone 4-column FTS5 table from `items` using `foldCatalogueSearchText`. */
export function rebuildFoldedSqliteFts(db: DatabaseSync): void {
  const selectStmt = db.prepare("SELECT rowid, title, topic, channel, description FROM items");
  const insertFtsStmt = db.prepare(
    "INSERT INTO items_fts(rowid, title, topic, channel, description) VALUES (?, ?, ?, ?, ?)"
  );
  db.exec("BEGIN");
  try {
    db.exec("DELETE FROM items_fts");
    for (const row of selectStmt.iterate() as Iterable<{
      rowid: number;
      title: string;
      topic: string;
      channel: string;
      description: string;
    }>) {
      insertFtsStmt.run(
        row.rowid,
        foldCatalogueSearchText(row.title),
        foldCatalogueSearchText(row.topic),
        foldCatalogueSearchText(row.channel),
        foldCatalogueSearchText(row.description)
      );
    }
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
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
    entry.geo ?? "",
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
    geo: String(row.geo ?? ""),
    isNew: Boolean(row.is_new),
  };
}

function formatFtsVariantForField(variant: readonly string[], field?: string): string {
  const terms = variant.map((token) => {
    const quoted = `"${token.replaceAll('"', '""')}"*`;
    return field ? `${field}:${quoted}` : quoted;
  });
  return `(${terms.join(" AND ")})`;
}

/**
 * Build a column-accurate FTS5 MATCH expression over the pre-folded `(title, topic, channel, description)`
 * table. Clauses targeting `["description"]` match strictly the `description` column and are never
 * pushed into `title`/`topic`/`channel`.
 */
export function buildFtsMatchExpression(queries: CatalogueSearchQuery["queries"]): string | null {
  const clauseGroups: string[] = [];
  for (const clause of queries) {
    const raw = clause.query.trim();
    if (!raw) continue;
    const variants = extractFoldedQueryVariants(raw);
    if (variants.length === 0) continue;
    const requestedFields = clause.fields.length > 0 ? clause.fields : ["topic", "title"];
    const validFields = [
      ...new Set(
        requestedFields.filter((f) => ["title", "topic", "channel", "description"].includes(f))
      ),
    ];
    if (validFields.length === 0) continue;

    const perField = validFields.map((field) => {
      const variantExprs = variants.map((variant) => formatFtsVariantForField(variant, field));
      return variantExprs.length === 1 ? variantExprs[0] : `(${variantExprs.join(" OR ")})`;
    });
    clauseGroups.push(perField.length === 1 ? perField[0] : `(${perField.join(" OR ")})`);
  }
  return clauseGroups.length > 0 ? clauseGroups.join(" AND ") : null;
}

/**
 * Build a relevance-ranking `CASE` expression (0 = exact title/topic match, 1 = boundary prefix match,
 * 2 = other FTS match) so short titles (`"M"`, `"24"`) are never truncated behind newer prefix hits.
 */
export function buildSqliteRelevanceOrder(
  queries: CatalogueSearchQuery["queries"]
): { sql: string; params: string[] } | null {
  for (const clause of queries) {
    const raw = clause.query.trim();
    if (!raw) continue;
    const fields = clause.fields.length > 0 ? clause.fields : ["topic", "title"];
    const cols: string[] = [];
    if (fields.includes("title")) cols.push("i.title");
    if (fields.includes("topic")) cols.push("i.topic");
    if (cols.length === 0) continue;

    const lowerNeedle = raw.toLocaleLowerCase("de-DE");
    const escaped = escapeSqlLikeLiteral(lowerNeedle);
    const exactConds: string[] = [];
    const exactParams: string[] = [];
    const prefixConds: string[] = [];
    const prefixParams: string[] = [];

    for (const col of cols) {
      exactConds.push(`LOWER(${col}) = ?`);
      exactParams.push(lowerNeedle);
      prefixConds.push(
        `LOWER(${col}) LIKE ? ESCAPE '\\'`,
        `LOWER(${col}) LIKE ? ESCAPE '\\'`,
        `LOWER(${col}) LIKE ? ESCAPE '\\'`
      );
      prefixParams.push(`${escaped} %`, `${escaped}-%`, `${escaped}:%`);
    }

    return {
      sql: `CASE WHEN ${exactConds.join(" OR ")} THEN 0 WHEN ${prefixConds.join(" OR ")} THEN 1 ELSE 2 END`,
      params: [...exactParams, ...prefixParams],
    };
  }
  return null;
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

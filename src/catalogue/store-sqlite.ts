import { DatabaseSync } from "node:sqlite";
import { existsSync, mkdirSync, renameSync, rmSync } from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { logger } from "@/lib/logger";
import { assertWritesEnabled, writesEnabled } from "@/lib/write-gate";
import {
  extractSearchTokens,
  matchesCatalogueQueries,
  resolveSortColumn,
  type CatalogueDiffResult,
  type CatalogueDownloadMetadata,
  type CatalogueEntry,
  type CatalogueRecentOptions,
  type CatalogueReplaceResult,
  type CatalogueSearchQuery,
  type CatalogueStatus,
  type CatalogueStore,
  type CatalogueSyncMeta,
} from "./types";

const BATCH_SIZE = 2_000;
const SYNC_KEY = "filmliste";

function initCatalogueSchema(db: DatabaseSync): void {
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
      is_new INTEGER NOT NULL DEFAULT 0
    );

    CREATE INDEX IF NOT EXISTS items_channel_topic_idx ON items(channel, topic);
    CREATE INDEX IF NOT EXISTS items_broadcast_at_idx ON items(broadcast_at);
    CREATE INDEX IF NOT EXISTS items_catalogue_updated_at_idx ON items(catalogue_updated_at);

    CREATE VIRTUAL TABLE IF NOT EXISTS items_fts USING fts5(
      title,
      topic,
      channel,
      content='items',
      content_rowid='rowid',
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

  // Upgrade existing SQLite catalogue files created with `remove_diacritics 0` so
  // ASCII-stripped German umlaut queries match with SQLite/PostgreSQL parity.
  const ftsMeta = db
    .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'items_fts'")
    .get() as { sql?: string } | undefined;
  if (ftsMeta?.sql && !ftsMeta.sql.includes("remove_diacritics 2")) {
    db.exec(`
      DROP TABLE items_fts;
      CREATE VIRTUAL TABLE items_fts USING fts5(
        title,
        topic,
        channel,
        content='items',
        content_rowid='rowid',
        tokenize='unicode61 remove_diacritics 2'
      );
      INSERT INTO items_fts(items_fts) VALUES('rebuild');
    `);
  }
}

function removeDbFiles(filePath: string): void {
  for (const suffix of ["", "-wal", "-shm"]) {
    try {
      rmSync(`${filePath}${suffix}`, { force: true });
    } catch {
      /* Ignore missing sidecars. */
    }
  }
}

function mapSqliteRow(row: Record<string, unknown>): CatalogueEntry {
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

function buildFtsMatchExpression(queries: CatalogueSearchQuery["queries"]): string | null {
  const tokenGroups: string[] = [];
  for (const clause of queries) {
    const raw = clause.query.trim();
    if (!raw) continue;
    const tokens = extractSearchTokens(raw);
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

/**
 * Separate reconstructible SQLite catalogue (WAL + FTS5) kept beside the main DB so
 * 500k-row Filmliste imports never contend with Download/Config writes or checkSqliteSchema.
 */
export class SqliteCatalogueStore implements CatalogueStore {
  readonly backend = "sqlite" as const;
  private db: DatabaseSync | null = null;
  private dbReadOnly = false;
  private readonly filePath: string;

  constructor(filePath: string) {
    this.filePath = filePath;
  }

  private ensureOpen(): DatabaseSync {
    if (this.db && !this.dbReadOnly) return this.db;
    assertWritesEnabled();
    if (this.db && this.dbReadOnly) {
      try {
        this.db.close();
      } catch {
        /* Ignore close errors when upgrading from read-only handle. */
      }
      this.db = null;
      this.dbReadOnly = false;
    }
    mkdirSync(path.dirname(this.filePath), { recursive: true });
    try {
      const db = new DatabaseSync(this.filePath);
      const check = db.prepare("PRAGMA quick_check").get() as { quick_check?: string } | undefined;
      if (check?.quick_check !== "ok") {
        db.close();
        throw new Error("Catalogue SQLite quick_check failed");
      }
      initCatalogueSchema(db);
      this.db = db;
      this.dbReadOnly = false;
      return db;
    } catch {
      logger.warn("Catalogue", "Recreating missing or corrupt local catalogue.sqlite");
      removeDbFiles(this.filePath);
      const db = new DatabaseSync(this.filePath);
      initCatalogueSchema(db);
      this.db = db;
      this.dbReadOnly = false;
      return db;
    }
  }

  /**
   * Open an existing catalogue.sqlite for read queries without ever creating or
   * rewriting files on disk when PINGUFUNK_WRITES_ENABLED=0 or before the first sync.
   */
  private ensureOpenForRead(): DatabaseSync | null {
    if (this.db) return this.db;
    if (!existsSync(this.filePath)) return null;
    if (!writesEnabled()) {
      try {
        const db = new DatabaseSync(this.filePath, { readOnly: true });
        this.db = db;
        this.dbReadOnly = true;
        return db;
      } catch {
        return null;
      }
    }
    return this.ensureOpen();
  }

  private async readCurrentSyncState(): Promise<{
    lastFullSyncAt: string | null;
    lastDiffSyncAt: string | null;
    fullEtag: string | null;
    fullLastModified: string | null;
    diffEtag: string | null;
    diffLastModified: string | null;
  }> {
    if (!existsSync(this.filePath)) {
      return {
        lastFullSyncAt: null,
        lastDiffSyncAt: null,
        fullEtag: null,
        fullLastModified: null,
        diffEtag: null,
        diffLastModified: null,
      };
    }
    try {
      const db = this.ensureOpen();
      const row = db
        .prepare(
          "SELECT last_full_sync_at, last_diff_sync_at, full_etag, full_last_modified, diff_etag, diff_last_modified FROM sync_state WHERE key = ?"
        )
        .get(SYNC_KEY) as Record<string, unknown> | undefined;
      return {
        lastFullSyncAt: typeof row?.last_full_sync_at === "string" ? row.last_full_sync_at : null,
        lastDiffSyncAt: typeof row?.last_diff_sync_at === "string" ? row.last_diff_sync_at : null,
        fullEtag: typeof row?.full_etag === "string" ? row.full_etag : null,
        fullLastModified:
          typeof row?.full_last_modified === "string" ? row.full_last_modified : null,
        diffEtag: typeof row?.diff_etag === "string" ? row.diff_etag : null,
        diffLastModified:
          typeof row?.diff_last_modified === "string" ? row.diff_last_modified : null,
      };
    } catch {
      return {
        lastFullSyncAt: null,
        lastDiffSyncAt: null,
        fullEtag: null,
        fullLastModified: null,
        diffEtag: null,
        diffLastModified: null,
      };
    }
  }

  /** Atomic file swap: build fresh SQLite + FTS5 in a sibling temp file, then rename into place. */
  async replaceAll(
    entries: AsyncIterable<CatalogueEntry> | Iterable<CatalogueEntry>,
    meta?: CatalogueSyncMeta
  ): Promise<CatalogueReplaceResult> {
    assertWritesEnabled();
    const started = Date.now();
    const prev = await this.readCurrentSyncState();
    mkdirSync(path.dirname(this.filePath), { recursive: true });
    const tempPath = `${this.filePath}.tmp.${process.pid}.${randomUUID()}`;
    let tempDb: DatabaseSync | null = null;
    try {
      tempDb = new DatabaseSync(tempPath);
      initCatalogueSchema(tempDb);

      const insertStmt = tempDb.prepare(`
        INSERT OR REPLACE INTO items (
          id, channel, topic, title, description, duration, size,
          broadcast_at, catalogue_updated_at, url_website, url_video,
          url_video_hd, url_video_low, url_subtitle, is_new
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);

      let batch: CatalogueEntry[] = [];
      const flush = () => {
        if (batch.length === 0) return;
        tempDb!.exec("BEGIN");
        try {
          for (const entry of batch) {
            insertStmt.run(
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
              entry.isNew ? 1 : 0
            );
          }
          tempDb!.exec("COMMIT");
        } catch (error) {
          tempDb!.exec("ROLLBACK");
          throw error;
        }
        batch = [];
      };

      for await (const entry of entries) {
        batch.push(entry);
        if (batch.length >= BATCH_SIZE) flush();
      }
      flush();

      // Build FTS5 index in one fast bulk pass after all rows are loaded.
      tempDb.exec("INSERT INTO items_fts(items_fts) VALUES('rebuild')");

      const countRow = tempDb.prepare("SELECT COUNT(*) AS count FROM items").get() as {
        count: number;
      };
      const itemCount = Number(countRow.count);
      const nowIso = (meta?.syncedAt ?? new Date()).toISOString();
      tempDb
        .prepare(
          `INSERT OR REPLACE INTO sync_state (
            key, item_count, last_full_sync_at, last_diff_sync_at,
            full_etag, full_last_modified, diff_etag, diff_last_modified,
            last_error, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          SYNC_KEY,
          itemCount,
          nowIso,
          prev.lastDiffSyncAt,
          meta?.etag ?? prev.fullEtag,
          meta?.lastModified ?? prev.fullLastModified,
          prev.diffEtag,
          prev.diffLastModified,
          meta?.error ?? null,
          nowIso
        );

      // Checkpoint WAL into the main temp file before atomic rename.
      tempDb.exec("PRAGMA wal_checkpoint(TRUNCATE)");
      tempDb.close();
      tempDb = null;
      for (const suffix of ["-wal", "-shm"]) {
        rmSync(`${tempPath}${suffix}`, { force: true });
      }

      if (this.db) {
        try {
          this.db.close();
        } catch {
          /* Ignore close error during swap. */
        }
        this.db = null;
        this.dbReadOnly = false;
      }
      for (const suffix of ["-wal", "-shm"]) {
        rmSync(`${this.filePath}${suffix}`, { force: true });
      }
      renameSync(tempPath, this.filePath);
      this.ensureOpen();

      return { itemCount, durationMs: Date.now() - started };
    } catch (error) {
      if (tempDb) {
        try {
          tempDb.close();
        } catch {
          /* Ignore close error. */
        }
      }
      removeDbFiles(tempPath);
      throw error;
    }
  }

  /** Incremental upsert for hourly Filmliste-diff.xz updates. */
  async applyDiff(
    entries: AsyncIterable<CatalogueEntry> | Iterable<CatalogueEntry>,
    meta?: CatalogueSyncMeta
  ): Promise<CatalogueDiffResult> {
    assertWritesEnabled();
    const started = Date.now();
    const db = this.ensureOpen();
    const prev = await this.readCurrentSyncState();

    const findRowidStmt = db.prepare("SELECT rowid, title, topic, channel FROM items WHERE id = ?");
    const deleteFtsStmt = db.prepare(
      "INSERT INTO items_fts(items_fts, rowid, title, topic, channel) VALUES('delete', ?, ?, ?, ?)"
    );
    const insertFtsStmt = db.prepare(
      "INSERT INTO items_fts(rowid, title, topic, channel) VALUES(?, ?, ?, ?)"
    );
    const upsertStmt = db.prepare(`
      INSERT INTO items (
        id, channel, topic, title, description, duration, size,
        broadcast_at, catalogue_updated_at, url_website, url_video,
        url_video_hd, url_video_low, url_subtitle, is_new
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        channel = excluded.channel,
        topic = excluded.topic,
        title = excluded.title,
        description = excluded.description,
        duration = excluded.duration,
        size = excluded.size,
        broadcast_at = excluded.broadcast_at,
        catalogue_updated_at = excluded.catalogue_updated_at,
        url_website = excluded.url_website,
        url_video = excluded.url_video,
        url_video_hd = excluded.url_video_hd,
        url_video_low = excluded.url_video_low,
        url_subtitle = excluded.url_subtitle,
        is_new = excluded.is_new
    `);

    let upsertedCount = 0;
    let batch: CatalogueEntry[] = [];
    const flush = () => {
      if (batch.length === 0) return;
      db.exec("BEGIN");
      try {
        for (const entry of batch) {
          const existing = findRowidStmt.get(entry.id) as
            { rowid: number; title: string; topic: string; channel: string } | undefined;
          if (existing) {
            deleteFtsStmt.run(existing.rowid, existing.title, existing.topic, existing.channel);
          }
          upsertStmt.run(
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
            entry.isNew ? 1 : 0
          );
          const updated = findRowidStmt.get(entry.id) as { rowid: number };
          insertFtsStmt.run(updated.rowid, entry.title, entry.topic, entry.channel);
          upsertedCount++;
        }
        db.exec("COMMIT");
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
      batch = [];
    };

    for await (const entry of entries) {
      batch.push(entry);
      if (batch.length >= BATCH_SIZE) flush();
    }
    flush();

    const countRow = db.prepare("SELECT COUNT(*) AS count FROM items").get() as { count: number };
    const itemCount = Number(countRow.count);
    const nowIso = (meta?.syncedAt ?? new Date()).toISOString();
    db.prepare(
      `INSERT OR REPLACE INTO sync_state (
        key, item_count, last_full_sync_at, last_diff_sync_at,
        full_etag, full_last_modified, diff_etag, diff_last_modified,
        last_error, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      SYNC_KEY,
      itemCount,
      prev.lastFullSyncAt,
      nowIso,
      prev.fullEtag,
      prev.fullLastModified,
      meta?.etag ?? prev.diffEtag,
      meta?.lastModified ?? prev.diffLastModified,
      meta?.error ?? null,
      nowIso
    );

    return { upsertedCount, itemCount, durationMs: Date.now() - started };
  }

  async touchSyncTimestamp(mode: "full" | "diff", syncedAt = new Date()): Promise<void> {
    assertWritesEnabled();
    const db = this.ensureOpen();
    const prev = await this.readCurrentSyncState();
    const countRow = db.prepare("SELECT COUNT(*) AS count FROM items").get() as { count: number };
    const nowIso = syncedAt.toISOString();
    db.prepare(
      `INSERT OR REPLACE INTO sync_state (
        key, item_count, last_full_sync_at, last_diff_sync_at,
        full_etag, full_last_modified, diff_etag, diff_last_modified,
        last_error, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      SYNC_KEY,
      Number(countRow.count),
      mode === "full" ? nowIso : prev.lastFullSyncAt,
      mode === "diff" ? nowIso : prev.lastDiffSyncAt,
      prev.fullEtag,
      prev.fullLastModified,
      prev.diffEtag,
      prev.diffLastModified,
      null,
      nowIso
    );
  }

  async recordSyncError(message: string): Promise<void> {
    assertWritesEnabled();
    const db = this.ensureOpen();
    const prev = await this.readCurrentSyncState();
    const countRow = db.prepare("SELECT COUNT(*) AS count FROM items").get() as { count: number };
    const nowIso = new Date().toISOString();
    db.prepare(
      `INSERT OR REPLACE INTO sync_state (
        key, item_count, last_full_sync_at, last_diff_sync_at,
        full_etag, full_last_modified, diff_etag, diff_last_modified,
        last_error, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      SYNC_KEY,
      Number(countRow.count),
      prev.lastFullSyncAt,
      prev.lastDiffSyncAt,
      prev.fullEtag,
      prev.fullLastModified,
      prev.diffEtag,
      prev.diffLastModified,
      message.slice(0, 500),
      nowIso
    );
  }

  async search(query: CatalogueSearchQuery): Promise<CatalogueEntry[]> {
    const db = this.ensureOpenForRead();
    if (!db) return [];
    const limit = Math.max(1, Math.min(query.limit ?? 100, 10_000));
    const offset = Math.max(0, query.offset ?? 0);
    const resolvedSort = resolveSortColumn(query.sortBy);
    const sortDir = query.sortOrder === "asc" ? "ASC" : "DESC";
    // Break equal full-sync `catalogue_updated_at` header timestamps by `broadcast_at` instead of SHA-256 `id`.
    const orderByClause =
      resolvedSort === "broadcastAt"
        ? `i.broadcast_at ${sortDir}, i.id ASC`
        : `i.catalogue_updated_at ${sortDir}, i.broadcast_at ${sortDir}, i.id ASC`;

    const conditions: string[] = [];
    const params: Array<string | number> = [];

    if (query.minDurationSeconds && query.minDurationSeconds > 0) {
      conditions.push("i.duration >= ?");
      params.push(query.minDurationSeconds);
    }
    if (query.future === false) {
      conditions.push("i.broadcast_at <= ?");
      params.push(Math.floor(Date.now() / 1000));
    }
    if (query.channels && query.channels.length > 0) {
      conditions.push(`LOWER(i.channel) IN (${query.channels.map(() => "?").join(", ")})`);
      params.push(...query.channels.map((c) => c.toLowerCase()));
    }
    if (query.excludeChannels && query.excludeChannels.length > 0) {
      conditions.push(
        `LOWER(i.channel) NOT IN (${query.excludeChannels.map(() => "?").join(", ")})`
      );
      params.push(...query.excludeChannels.map((c) => c.toLowerCase()));
    }

    const ftsExpr = buildFtsMatchExpression(query.queries);
    const hasQueryTerms = query.queries.some((clause) => clause.query.trim().length > 0);
    const fetchLimit = hasQueryTerms
      ? Math.min(limit * 4 + offset + 200, 20_000)
      : Math.min(limit + offset, 20_000);
    let rows: Record<string, unknown>[];
    if (ftsExpr) {
      conditions.push("items_fts MATCH ?");
      params.push(ftsExpr);
      const sql = `
        SELECT i.*
        FROM items_fts
        JOIN items i ON i.rowid = items_fts.rowid
        WHERE ${conditions.join(" AND ")}
        ORDER BY ${orderByClause}
        LIMIT ?
      `;
      rows = db.prepare(sql).all(...params, fetchLimit) as Record<string, unknown>[];
    } else {
      const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
      const sql = `
        SELECT i.*
        FROM items i
        ${whereClause}
        ORDER BY ${orderByClause}
        LIMIT ?
      `;
      rows = db.prepare(sql).all(...params, fetchLimit) as Record<string, unknown>[];
    }

    const matched: CatalogueEntry[] = [];
    for (const row of rows) {
      const entry = mapSqliteRow(row);
      if (matchesCatalogueQueries(entry, query.queries)) {
        matched.push(entry);
        if (matched.length >= offset + limit) break;
      }
    }
    return matched.slice(offset, offset + limit);
  }

  async recent(options: CatalogueRecentOptions = {}): Promise<CatalogueEntry[]> {
    const db = this.ensureOpenForRead();
    if (!db) return [];
    const limit = Math.max(1, Math.min(options.limit ?? 500, 10_000));
    const offset = Math.max(0, options.offset ?? 0);
    const sortCol = options.sortBy === "broadcastAt" ? "broadcast_at" : "catalogue_updated_at";
    const conditions: string[] = [];
    const params: Array<string | number> = [];

    if (options.sinceTimestamp && options.sinceTimestamp > 0) {
      conditions.push(`${sortCol} >= ?`);
      params.push(options.sinceTimestamp);
    }
    if (options.minDurationSeconds && options.minDurationSeconds > 0) {
      conditions.push("duration >= ?");
      params.push(options.minDurationSeconds);
    }
    if (options.channels && options.channels.length > 0) {
      conditions.push(`LOWER(channel) IN (${options.channels.map(() => "?").join(", ")})`);
      params.push(...options.channels.map((c) => c.toLowerCase()));
    }
    if (options.excludeChannels && options.excludeChannels.length > 0) {
      conditions.push(
        `LOWER(channel) NOT IN (${options.excludeChannels.map(() => "?").join(", ")})`
      );
      params.push(...options.excludeChannels.map((c) => c.toLowerCase()));
    }

    const orderByClause =
      options.sortBy === "broadcastAt"
        ? "broadcast_at DESC, id ASC"
        : "catalogue_updated_at DESC, broadcast_at DESC, id ASC";
    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
    const rows = db
      .prepare(`SELECT * FROM items ${whereClause} ORDER BY ${orderByClause} LIMIT ? OFFSET ?`)
      .all(...params, limit, offset) as Record<string, unknown>[];
    return rows.map(mapSqliteRow);
  }

  async findDownloadMetadataByVideoUrl(
    videoUrl: string
  ): Promise<CatalogueDownloadMetadata | null> {
    if (!videoUrl) return null;
    const db = this.ensureOpenForRead();
    if (!db) return null;
    const bare = videoUrl.split("#", 1)[0];
    const row = db
      .prepare(
        "SELECT url_subtitle, channel, broadcast_at FROM items WHERE url_video_hd = ? OR url_video = ? OR url_video_low = ? ORDER BY CASE WHEN url_subtitle <> '' THEN 0 ELSE 1 END LIMIT 1"
      )
      .get(bare, bare, bare) as
      { url_subtitle?: string; channel?: string; broadcast_at?: number } | undefined;
    if (!row) return null;
    return {
      urlSubtitle:
        typeof row.url_subtitle === "string" && row.url_subtitle.trim()
          ? row.url_subtitle.trim()
          : null,
      channel: typeof row.channel === "string" ? row.channel.trim() : "",
      broadcastAt: Number.isFinite(Number(row.broadcast_at)) ? Number(row.broadcast_at) : 0,
    };
  }

  async findSubtitleUrlByVideoUrl(videoUrl: string): Promise<string | null> {
    const meta = await this.findDownloadMetadataByVideoUrl(videoUrl);
    return meta?.urlSubtitle ?? null;
  }

  async status(): Promise<CatalogueStatus> {
    const db = this.ensureOpenForRead();
    if (!db) {
      return {
        backend: "sqlite",
        itemCount: 0,
        lastFullSyncAt: null,
        lastDiffSyncAt: null,
        fullEtag: null,
        fullLastModified: null,
        diffEtag: null,
        diffLastModified: null,
        lastError: null,
        updatedAt: null,
      };
    }
    const countRow = db.prepare("SELECT COUNT(*) AS count FROM items").get() as { count: number };
    const state = db
      .prepare(
        "SELECT last_full_sync_at, last_diff_sync_at, full_etag, full_last_modified, diff_etag, diff_last_modified, last_error, updated_at FROM sync_state WHERE key = ?"
      )
      .get(SYNC_KEY) as Record<string, unknown> | undefined;
    return {
      backend: "sqlite",
      itemCount: Number(countRow.count),
      lastFullSyncAt: typeof state?.last_full_sync_at === "string" ? state.last_full_sync_at : null,
      lastDiffSyncAt: typeof state?.last_diff_sync_at === "string" ? state.last_diff_sync_at : null,
      fullEtag: typeof state?.full_etag === "string" ? state.full_etag : null,
      fullLastModified:
        typeof state?.full_last_modified === "string" ? state.full_last_modified : null,
      diffEtag: typeof state?.diff_etag === "string" ? state.diff_etag : null,
      diffLastModified:
        typeof state?.diff_last_modified === "string" ? state.diff_last_modified : null,
      lastError: typeof state?.last_error === "string" ? state.last_error : null,
      updatedAt: typeof state?.updated_at === "string" ? state.updated_at : null,
    };
  }

  async close(): Promise<void> {
    if (this.db) {
      try {
        this.db.close();
      } catch {
        /* Ignore close errors on shutdown. */
      }
      this.db = null;
      this.dbReadOnly = false;
    }
  }
}

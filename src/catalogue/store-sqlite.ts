import { DatabaseSync } from "node:sqlite";
import { existsSync, mkdirSync, renameSync, rmSync } from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { logger } from "@/lib/logger";
import { assertWritesEnabled, writesEnabled } from "@/lib/write-gate";
import {
  filterMatchedCatalogueEntries,
  foldCatalogueSearchText,
  normalizeCatalogueInputEntry,
  resolveSearchWindow,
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
import {
  buildFtsMatchExpression,
  buildSqliteFilterConditions,
  EMPTY_SYNC_STATE,
  initCatalogueSchema,
  isLegacyUnfoldedSqliteFts,
  mapSqliteRow,
  populateSqliteFtsIndex,
  readSqliteSyncState,
  removeDbFiles,
  toSqliteItemParams,
  upsertSqliteSyncState,
  type SqliteSyncStateRow,
} from "./store-sqlite-schema";

const BATCH_SIZE = 2_000;

function isTransientSqliteLockError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const record = error as { errcode?: unknown; errstr?: unknown; message?: unknown };
  const errcode = typeof record.errcode === "number" ? record.errcode & 0xff : null;
  if (errcode === 5 || errcode === 6) return true; // SQLITE_BUSY (5), SQLITE_LOCKED (6)
  const text = `${String(record.errstr ?? "")} ${String(record.message ?? "")}`.toLowerCase();
  return (
    text.includes("sqlite_busy") ||
    text.includes("sqlite_locked") ||
    text.includes("database is locked") ||
    text.includes("database table is locked")
  );
}

/**
 * Separate reconstructible SQLite catalogue (WAL + FTS5) kept beside the main DB so
 * 500k-row Filmliste imports never contend with Download/Config writes or checkSqliteSchema.
 */
export class SqliteCatalogueStore implements CatalogueStore {
  readonly backend = "sqlite" as const;
  private db: DatabaseSync | null = null;
  private dbReadOnly = false;
  private legacyUnfoldedFts = false;
  private readonly filePath: string;

  constructor(filePath: string) {
    this.filePath = filePath;
  }

  private closeCurrentHandle(): void {
    if (!this.db) return;
    try {
      this.db.close();
    } catch {
      /* Ignore close errors on handle reset or shutdown. */
    }
    this.db = null;
    this.dbReadOnly = false;
    this.legacyUnfoldedFts = false;
  }

  private ensureOpen(): DatabaseSync {
    if (this.db && !this.dbReadOnly) return this.db;
    assertWritesEnabled();
    if (this.db && this.dbReadOnly) this.closeCurrentHandle();
    mkdirSync(path.dirname(this.filePath), { recursive: true });
    let opened: DatabaseSync | null = null;
    try {
      opened = new DatabaseSync(this.filePath);
      const check = opened.prepare("PRAGMA quick_check").get() as
        { quick_check?: string } | undefined;
      if (check?.quick_check !== "ok") {
        throw new Error("Catalogue SQLite quick_check failed");
      }
      initCatalogueSchema(opened);
      this.db = opened;
      this.dbReadOnly = false;
      this.legacyUnfoldedFts = false;
      return opened;
    } catch (error) {
      if (opened) {
        try {
          opened.close();
        } catch {
          /* Ignore close error before recovery or rethrow. */
        }
        opened = null;
      }
      if (isTransientSqliteLockError(error)) {
        throw error;
      }
      logger.warn("Catalogue", "Recreating missing or corrupt local catalogue.sqlite");
      removeDbFiles(this.filePath);
      const db = new DatabaseSync(this.filePath);
      initCatalogueSchema(db);
      this.db = db;
      this.dbReadOnly = false;
      this.legacyUnfoldedFts = false;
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
      let opened: DatabaseSync | null = null;
      try {
        opened = new DatabaseSync(this.filePath, { readOnly: true });
        const legacyUnfolded = isLegacyUnfoldedSqliteFts(opened);
        this.db = opened;
        this.dbReadOnly = true;
        this.legacyUnfoldedFts = legacyUnfolded;
        return opened;
      } catch {
        if (opened) {
          try {
            opened.close();
          } catch {
            /* Ignore close error on unreadable read-only handle. */
          }
        }
        return null;
      }
    }
    return this.ensureOpen();
  }

  private readCurrentSyncState(): SqliteSyncStateRow {
    if (!existsSync(this.filePath)) return { ...EMPTY_SYNC_STATE };
    try {
      return readSqliteSyncState(this.ensureOpen());
    } catch {
      return { ...EMPTY_SYNC_STATE };
    }
  }

  private countItems(db: DatabaseSync): number {
    const countRow = db.prepare("SELECT COUNT(*) AS count FROM items").get() as { count: number };
    return Number(countRow.count);
  }

  /** Atomic file swap: build fresh SQLite + FTS5 in a sibling temp file, then rename into place. */
  async replaceAll(
    entries: AsyncIterable<CatalogueEntry> | Iterable<CatalogueEntry>,
    meta?: CatalogueSyncMeta
  ): Promise<CatalogueReplaceResult> {
    assertWritesEnabled();
    const started = Date.now();
    const prev = this.readCurrentSyncState();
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
          for (const rawEntry of batch) {
            insertStmt.run(...toSqliteItemParams(normalizeCatalogueInputEntry(rawEntry)));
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

      // Build folded FTS5 index in bounded batches after all rows (and any duplicate-ID replaces) settle.
      populateSqliteFtsIndex(tempDb);

      const itemCount = this.countItems(tempDb);
      const nowIso = (meta?.syncedAt ?? new Date()).toISOString();
      upsertSqliteSyncState(tempDb, {
        itemCount,
        lastFullSyncAt: nowIso,
        lastDiffSyncAt: prev.lastDiffSyncAt,
        fullEtag: meta?.etag ?? prev.fullEtag,
        fullLastModified: meta?.lastModified ?? prev.fullLastModified,
        diffEtag: prev.diffEtag,
        diffLastModified: prev.diffLastModified,
        lastError: meta?.error ?? null,
        updatedAt: nowIso,
      });

      // Checkpoint WAL into the main temp file before atomic rename.
      tempDb.exec("PRAGMA wal_checkpoint(TRUNCATE)");
      tempDb.close();
      tempDb = null;
      for (const suffix of ["-wal", "-shm"]) {
        rmSync(`${tempPath}${suffix}`, { force: true });
      }

      this.closeCurrentHandle();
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
    const prev = this.readCurrentSyncState();

    const findRowidStmt = db.prepare("SELECT rowid FROM items WHERE id = ?");
    const deleteFtsStmt = db.prepare("DELETE FROM items_fts WHERE rowid = ?");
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
        for (const rawEntry of batch) {
          const entry = normalizeCatalogueInputEntry(rawEntry);
          const existing = findRowidStmt.get(entry.id) as { rowid: number } | undefined;
          if (existing) {
            deleteFtsStmt.run(existing.rowid);
          }
          upsertStmt.run(...toSqliteItemParams(entry));
          const updated = findRowidStmt.get(entry.id) as { rowid: number };
          insertFtsStmt.run(
            updated.rowid,
            foldCatalogueSearchText(entry.title),
            foldCatalogueSearchText(entry.topic),
            foldCatalogueSearchText(entry.channel)
          );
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

    const itemCount = this.countItems(db);
    const nowIso = (meta?.syncedAt ?? new Date()).toISOString();
    upsertSqliteSyncState(db, {
      ...prev,
      itemCount,
      lastDiffSyncAt: nowIso,
      diffEtag: meta?.etag ?? prev.diffEtag,
      diffLastModified: meta?.lastModified ?? prev.diffLastModified,
      lastError: meta?.error ?? null,
      updatedAt: nowIso,
    });

    return { upsertedCount, itemCount, durationMs: Date.now() - started };
  }

  async touchSyncTimestamp(mode: "full" | "diff", syncedAt = new Date()): Promise<void> {
    assertWritesEnabled();
    const db = this.ensureOpen();
    const prev = this.readCurrentSyncState();
    const nowIso = syncedAt.toISOString();
    upsertSqliteSyncState(db, {
      ...prev,
      itemCount: this.countItems(db),
      lastFullSyncAt: mode === "full" ? nowIso : prev.lastFullSyncAt,
      lastDiffSyncAt: mode === "diff" ? nowIso : prev.lastDiffSyncAt,
      lastError: null,
      updatedAt: nowIso,
    });
  }

  async recordSyncError(message: string): Promise<void> {
    assertWritesEnabled();
    const db = this.ensureOpen();
    const prev = this.readCurrentSyncState();
    upsertSqliteSyncState(db, {
      ...prev,
      itemCount: this.countItems(db),
      lastError: message.slice(0, 500),
      updatedAt: new Date().toISOString(),
    });
  }

  async search(query: CatalogueSearchQuery): Promise<CatalogueEntry[]> {
    const db = this.ensureOpenForRead();
    if (!db) return [];
    const { limit, offset, fetchLimit } = resolveSearchWindow(query);
    const resolvedSort = resolveSortColumn(query.sortBy);
    const sortDir = query.sortOrder === "asc" ? "ASC" : "DESC";
    // Break equal full-sync `catalogue_updated_at` header timestamps by `broadcast_at` instead of SHA-256 `id`.
    const orderByClause =
      resolvedSort === "broadcastAt"
        ? `i.broadcast_at ${sortDir}, i.id ASC`
        : `i.catalogue_updated_at ${sortDir}, i.broadcast_at ${sortDir}, i.id ASC`;

    const { conditions, params } = buildSqliteFilterConditions(query, "i.");
    const ftsExpr = buildFtsMatchExpression(query.queries, { folded: !this.legacyUnfoldedFts });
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

    return filterMatchedCatalogueEntries(rows.map(mapSqliteRow), query.queries, offset, limit);
  }

  async recent(options: CatalogueRecentOptions = {}): Promise<CatalogueEntry[]> {
    const db = this.ensureOpenForRead();
    if (!db) return [];
    const limit = Math.max(1, Math.min(options.limit ?? 500, 10_000));
    const offset = Math.max(0, options.offset ?? 0);
    const sortCol = options.sortBy === "broadcastAt" ? "broadcast_at" : "catalogue_updated_at";
    const { conditions, params } = buildSqliteFilterConditions({ ...options, sortCol });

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
    const bare = videoUrl.split("#", 1)[0];
    if (!bare) return null;
    const db = this.ensureOpenForRead();
    if (!db) return null;
    const row = db
      .prepare(
        "SELECT url_subtitle, channel, broadcast_at FROM items WHERE url_video_hd = ? OR url_video = ? OR url_video_low = ? ORDER BY CASE WHEN url_subtitle <> '' THEN 0 ELSE 1 END, broadcast_at DESC, id ASC LIMIT 1"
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
      return { backend: "sqlite", itemCount: 0, ...EMPTY_SYNC_STATE };
    }
    return {
      backend: "sqlite",
      itemCount: this.countItems(db),
      ...readSqliteSyncState(db),
    };
  }

  async close(): Promise<void> {
    this.closeCurrentHandle();
  }
}

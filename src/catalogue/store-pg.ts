import { Prisma, type PrismaClient as PostgresqlClient } from "../../generated/postgresql/client";
import { prisma } from "@/lib/db";
import { describeError, logger } from "@/lib/logger";
import { assertWritesEnabled } from "@/lib/write-gate";
import {
  extractFoldedSearchTokens,
  filterMatchedCatalogueEntries,
  normalizeCatalogueInputEntry,
  resolveSearchWindow,
  resolveSortColumn,
  toCatalogueNonNegativeBigInt,
  toCatalogueNonNegativeInt32,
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

const BATCH_SIZE = 1_500;
const SYNC_KEY = "filmliste";

const PG_FTS_FIELD_COLUMNS: Record<string, Prisma.Sql> = {
  title: Prisma.raw('"title"'),
  topic: Prisma.raw('"topic"'),
  channel: Prisma.raw('"channel"'),
};

interface PgCatalogueRow {
  id: string;
  channel: string;
  topic: string;
  title: string;
  description: string;
  duration: number;
  size: bigint | number;
  broadcastAt: number;
  catalogueUpdatedAt: number;
  urlWebsite: string;
  urlVideo: string;
  urlVideoHd: string;
  urlVideoLow: string;
  urlSubtitle: string;
  isNew: boolean;
}

function pgClient(): PostgresqlClient {
  return prisma as unknown as PostgresqlClient;
}

function mapPgRow(row: PgCatalogueRow): CatalogueEntry {
  return {
    id: row.id,
    channel: row.channel,
    topic: row.topic,
    title: row.title,
    description: row.description,
    duration: row.duration,
    size: Number(row.size),
    broadcastAt: row.broadcastAt,
    catalogueUpdatedAt: row.catalogueUpdatedAt,
    urlWebsite: row.urlWebsite,
    urlVideo: row.urlVideo,
    urlVideoHd: row.urlVideoHd,
    urlVideoLow: row.urlVideoLow,
    urlSubtitle: row.urlSubtitle,
    isNew: row.isNew,
  };
}

// PostgreSQL `tsquery` rejects lexemes >= 2047 UTF-8 bytes with SQLSTATE 54000.
// Capping at 256 Unicode code points (<= 1024 UTF-8 bytes) stays safely below the
// limit without splitting surrogate pairs; prefix matching (`:*`) plus JS exact
// post-filtering preserves zero false negatives and zero PG errors on overlong input.
const MAX_PG_TSQUERY_TOKEN_CODEPOINTS = 256;

function boundPgTsQueryToken(token: string): string {
  if (token.length <= MAX_PG_TSQUERY_TOKEN_CODEPOINTS) return token;
  return [...token].slice(0, MAX_PG_TSQUERY_TOKEN_CODEPOINTS).join("");
}

function tokensToPgTsQuery(tokens: readonly string[]): string | null {
  const unique = [...new Set(tokens.map(boundPgTsQueryToken).filter((t) => t.length > 0))];
  if (unique.length === 0) return null;
  // Prefix matching (`:*`) hits the language-neutral `simple` GIN index with zero stopwords
  // and matches SQLite FTS5 prefix semantics across DE/EN/European titles.
  return unique.map((token) => `${token}:*`).join(" & ");
}

function buildPgTsQuery(queries: CatalogueSearchQuery["queries"]): string | null {
  const allTokens: string[] = [];
  for (const clause of queries) {
    const raw = clause.query.trim();
    if (!raw) continue;
    allTokens.push(...extractFoldedSearchTokens(raw));
  }
  return tokensToPgTsQuery(allTokens);
}

function buildPgFilterConditions(options: {
  minDurationSeconds?: number;
  future?: boolean;
  sinceTimestamp?: number;
  sortColumn?: Prisma.Sql;
  channels?: string[];
  excludeChannels?: string[];
}): Prisma.Sql[] {
  const conditions: Prisma.Sql[] = [];
  if (options.sinceTimestamp && options.sinceTimestamp > 0 && options.sortColumn) {
    conditions.push(Prisma.sql`${options.sortColumn} >= ${options.sinceTimestamp}`);
  }
  if (options.minDurationSeconds && options.minDurationSeconds > 0) {
    conditions.push(Prisma.sql`"duration" >= ${options.minDurationSeconds}`);
  }
  if (options.future === false) {
    conditions.push(Prisma.sql`"broadcastAt" <= ${Math.floor(Date.now() / 1000)}`);
  }
  if (options.channels && options.channels.length > 0) {
    const lowered = options.channels.map((c) => c.toLowerCase());
    conditions.push(Prisma.sql`LOWER("channel") IN (${Prisma.join(lowered)})`);
  }
  if (options.excludeChannels && options.excludeChannels.length > 0) {
    const lowered = options.excludeChannels.map((c) => c.toLowerCase());
    conditions.push(Prisma.sql`LOWER("channel") NOT IN (${Prisma.join(lowered)})`);
  }
  return conditions;
}

async function upsertBatch(entries: CatalogueEntry[], generation: number): Promise<void> {
  if (entries.length === 0) return;
  const deduped = [
    ...new Map(entries.map((entry) => [entry.id, normalizeCatalogueInputEntry(entry)])).values(),
  ];
  const values = deduped.map(
    (entry) =>
      Prisma.sql`(
      ${entry.id},
      ${entry.channel},
      ${entry.topic},
      ${entry.title},
      ${entry.description},
      ${entry.duration}::integer,
      ${toCatalogueNonNegativeBigInt(entry.size)}::bigint,
      ${entry.broadcastAt}::integer,
      ${entry.catalogueUpdatedAt}::integer,
      ${entry.urlWebsite},
      ${entry.urlVideo},
      ${entry.urlVideoHd},
      ${entry.urlVideoLow},
      ${entry.urlSubtitle},
      ${entry.isNew}::boolean,
      ${toCatalogueNonNegativeInt32(generation)}::integer
    )`
  );
  await prisma.$executeRaw(Prisma.sql`
    INSERT INTO "CatalogueItem" (
      "id", "channel", "topic", "title", "description", "duration", "size",
      "broadcastAt", "catalogueUpdatedAt", "urlWebsite", "urlVideo",
      "urlVideoHd", "urlVideoLow", "urlSubtitle", "isNew", "syncGeneration"
    )
    VALUES ${Prisma.join(values)}
    ON CONFLICT ("id") DO UPDATE SET
      "channel" = EXCLUDED."channel",
      "topic" = EXCLUDED."topic",
      "title" = EXCLUDED."title",
      "description" = EXCLUDED."description",
      "duration" = EXCLUDED."duration",
      "size" = EXCLUDED."size",
      "broadcastAt" = EXCLUDED."broadcastAt",
      -- Preserve indexed catalogueUpdatedAt when all content columns are unchanged so daily
      -- full syncs only mutate unindexed syncGeneration and execute as PostgreSQL HOT updates.
      "catalogueUpdatedAt" = CASE
        WHEN (
          "CatalogueItem"."channel",
          "CatalogueItem"."topic",
          "CatalogueItem"."title",
          "CatalogueItem"."description",
          "CatalogueItem"."duration",
          "CatalogueItem"."size",
          "CatalogueItem"."broadcastAt",
          "CatalogueItem"."urlWebsite",
          "CatalogueItem"."urlVideo",
          "CatalogueItem"."urlVideoHd",
          "CatalogueItem"."urlVideoLow",
          "CatalogueItem"."urlSubtitle",
          "CatalogueItem"."isNew"
        ) IS DISTINCT FROM (
          EXCLUDED."channel",
          EXCLUDED."topic",
          EXCLUDED."title",
          EXCLUDED."description",
          EXCLUDED."duration",
          EXCLUDED."size",
          EXCLUDED."broadcastAt",
          EXCLUDED."urlWebsite",
          EXCLUDED."urlVideo",
          EXCLUDED."urlVideoHd",
          EXCLUDED."urlVideoLow",
          EXCLUDED."urlSubtitle",
          EXCLUDED."isNew"
        ) THEN EXCLUDED."catalogueUpdatedAt"
        ELSE "CatalogueItem"."catalogueUpdatedAt"
      END,
      "urlWebsite" = EXCLUDED."urlWebsite",
      "urlVideo" = EXCLUDED."urlVideo",
      "urlVideoHd" = EXCLUDED."urlVideoHd",
      "urlVideoLow" = EXCLUDED."urlVideoLow",
      "urlSubtitle" = EXCLUDED."urlSubtitle",
      "isNew" = EXCLUDED."isNew",
      "syncGeneration" = EXCLUDED."syncGeneration"
  `);
}

/**
 * PostgreSQL-native CatalogueStore backed by CatalogueItem + language-neutral `simple` GIN index
 * over `pingufunk_fold_search(...)` (no stopwords, full diacritic/ligature parity with SQLite).
 * Uses streaming batched upserts with generation swap (no triggers, no sequences, no TRUNCATE lock).
 */
export class PostgresqlCatalogueStore implements CatalogueStore {
  readonly backend = "postgresql" as const;

  async replaceAll(
    entries: AsyncIterable<CatalogueEntry> | Iterable<CatalogueEntry>,
    meta?: CatalogueSyncMeta
  ): Promise<CatalogueReplaceResult> {
    assertWritesEnabled();
    const started = Date.now();
    const pg = pgClient();
    const [existingState, maxGenAgg] = await Promise.all([
      pg.catalogueSyncState.findUnique({ where: { key: SYNC_KEY } }),
      pg.catalogueItem.aggregate({ _max: { syncGeneration: true } }),
    ]);
    // Advance past both the last committed state and any rows left by an aborted partial sync
    // so deleteMany(syncGeneration < nextGen) always purges orphaned rows cleanly.
    const nextGen =
      Math.max(existingState?.syncGeneration ?? 0, maxGenAgg._max.syncGeneration ?? 0) + 1;

    let batch: CatalogueEntry[] = [];
    for await (const entry of entries) {
      batch.push(entry);
      if (batch.length >= BATCH_SIZE) {
        await upsertBatch(batch, nextGen);
        batch = [];
      }
    }
    if (batch.length > 0) {
      await upsertBatch(batch, nextGen);
    }

    // Purge expired/delisted entries from previous generations atomically after upsert completes.
    await pg.catalogueItem.deleteMany({ where: { syncGeneration: { lt: nextGen } } });
    const itemCount = await pg.catalogueItem.count();
    const syncedAt = meta?.syncedAt ?? new Date();
    await pg.catalogueSyncState.upsert({
      where: { key: SYNC_KEY },
      create: {
        key: SYNC_KEY,
        itemCount,
        syncGeneration: nextGen,
        lastFullSyncAt: syncedAt,
        fullEtag: meta?.etag ?? null,
        fullLastModified: meta?.lastModified ?? null,
        lastError: meta?.error ?? null,
        updatedAt: syncedAt,
      },
      update: {
        itemCount,
        syncGeneration: nextGen,
        lastFullSyncAt: syncedAt,
        fullEtag: meta?.etag ?? existingState?.fullEtag ?? null,
        fullLastModified: meta?.lastModified ?? existingState?.fullLastModified ?? null,
        lastError: meta?.error ?? null,
        updatedAt: syncedAt,
      },
    });
    // Refresh planner statistics after bulk full-sync without risking rollback of committed sync.
    try {
      await prisma.$executeRawUnsafe('ANALYZE "CatalogueItem"');
    } catch (error) {
      logger.warn("Catalogue", "Post-sync ANALYZE CatalogueItem failed; keeping synced data", {
        ...describeError(error),
      });
    }
    return { itemCount, durationMs: Date.now() - started };
  }

  async applyDiff(
    entries: AsyncIterable<CatalogueEntry> | Iterable<CatalogueEntry>,
    meta?: CatalogueSyncMeta
  ): Promise<CatalogueDiffResult> {
    assertWritesEnabled();
    const started = Date.now();
    const pg = pgClient();
    const existingState = await pg.catalogueSyncState.findUnique({ where: { key: SYNC_KEY } });
    const gen = existingState?.syncGeneration ?? 1;

    let upsertedCount = 0;
    let batch: CatalogueEntry[] = [];
    for await (const entry of entries) {
      batch.push(entry);
      upsertedCount++;
      if (batch.length >= BATCH_SIZE) {
        await upsertBatch(batch, gen);
        batch = [];
      }
    }
    if (batch.length > 0) {
      await upsertBatch(batch, gen);
    }

    const itemCount = await pg.catalogueItem.count();
    const syncedAt = meta?.syncedAt ?? new Date();
    await pg.catalogueSyncState.upsert({
      where: { key: SYNC_KEY },
      create: {
        key: SYNC_KEY,
        itemCount,
        syncGeneration: gen,
        lastDiffSyncAt: syncedAt,
        diffEtag: meta?.etag ?? null,
        diffLastModified: meta?.lastModified ?? null,
        lastError: meta?.error ?? null,
        updatedAt: syncedAt,
      },
      update: {
        itemCount,
        lastDiffSyncAt: syncedAt,
        diffEtag: meta?.etag ?? existingState?.diffEtag ?? null,
        diffLastModified: meta?.lastModified ?? existingState?.diffLastModified ?? null,
        lastError: meta?.error ?? null,
        updatedAt: syncedAt,
      },
    });
    return { upsertedCount, itemCount, durationMs: Date.now() - started };
  }

  async touchSyncTimestamp(mode: "full" | "diff", syncedAt = new Date()): Promise<void> {
    assertWritesEnabled();
    const pg = pgClient();
    const itemCount = await pg.catalogueItem.count();
    const stamp = mode === "full" ? { lastFullSyncAt: syncedAt } : { lastDiffSyncAt: syncedAt };
    await pg.catalogueSyncState.upsert({
      where: { key: SYNC_KEY },
      create: { key: SYNC_KEY, itemCount, ...stamp, lastError: null, updatedAt: syncedAt },
      update: { itemCount, ...stamp, lastError: null, updatedAt: syncedAt },
    });
  }

  async recordSyncError(message: string): Promise<void> {
    assertWritesEnabled();
    const pg = pgClient();
    const itemCount = await pg.catalogueItem.count();
    const now = new Date();
    const clipped = message.slice(0, 500);
    await pg.catalogueSyncState.upsert({
      where: { key: SYNC_KEY },
      create: { key: SYNC_KEY, itemCount, lastError: clipped, updatedAt: now },
      update: { itemCount, lastError: clipped, updatedAt: now },
    });
  }

  async search(query: CatalogueSearchQuery): Promise<CatalogueEntry[]> {
    const { limit, offset, fetchLimit } = resolveSearchWindow(query);
    const resolvedSort = resolveSortColumn(query.sortBy);
    const sortDir = query.sortOrder === "asc" ? Prisma.raw("ASC") : Prisma.raw("DESC");
    // Break equal full-sync `catalogueUpdatedAt` header timestamps by `broadcastAt` instead of SHA-256 `id`.
    const orderBySql =
      resolvedSort === "broadcastAt"
        ? Prisma.sql`ORDER BY "broadcastAt" ${sortDir}, "id" ASC`
        : Prisma.sql`ORDER BY "catalogueUpdatedAt" ${sortDir}, "broadcastAt" ${sortDir}, "id" ASC`;

    const conditions = buildPgFilterConditions(query);
    const tsQuery = buildPgTsQuery(query.queries);
    if (tsQuery) {
      // Keep the composite GIN predicate (`CatalogueItem_fts_idx`) as the index pre-filter,
      // then push per-field filters down in SQL so non-matching fields cannot starve `fetchLimit`.
      // `simple` has zero stopwords, so any non-empty alphanumeric token list produces a valid tsquery.
      conditions.push(
        Prisma.sql`to_tsvector('simple', "pingufunk_fold_search"(coalesce("title", '') || ' ' || coalesce("topic", '') || ' ' || coalesce("channel", ''))) @@ to_tsquery('simple', ${tsQuery})`
      );
      for (const clause of query.queries) {
        const raw = clause.query.trim();
        if (!raw) continue;
        const indexedCols = clause.fields
          .map((f) => PG_FTS_FIELD_COLUMNS[f])
          .filter((col): col is Prisma.Sql => Boolean(col));
        if (indexedCols.length === 0 || indexedCols.length >= 3) continue;
        if (indexedCols.length !== clause.fields.length) continue;
        const clauseTsQuery = tokensToPgTsQuery(extractFoldedSearchTokens(raw));
        if (!clauseTsQuery) continue;
        const perFieldPredicates = indexedCols.map(
          (col) =>
            Prisma.sql`to_tsvector('simple', "pingufunk_fold_search"(coalesce(${col}, ''))) @@ to_tsquery('simple', ${clauseTsQuery})`
        );
        conditions.push(Prisma.sql`(${Prisma.join(perFieldPredicates, " OR ")})`);
      }
    }

    const whereSql =
      conditions.length > 0 ? Prisma.sql`WHERE ${Prisma.join(conditions, " AND ")}` : Prisma.empty;
    const rows = await prisma.$queryRaw<PgCatalogueRow[]>(Prisma.sql`
      SELECT "id", "channel", "topic", "title", "description", "duration", "size",
             "broadcastAt", "catalogueUpdatedAt", "urlWebsite", "urlVideo",
             "urlVideoHd", "urlVideoLow", "urlSubtitle", "isNew"
      FROM "CatalogueItem"
      ${whereSql}
      ${orderBySql}
      LIMIT ${fetchLimit}
    `);

    return filterMatchedCatalogueEntries(rows.map(mapPgRow), query.queries, offset, limit);
  }

  async recent(options: CatalogueRecentOptions = {}): Promise<CatalogueEntry[]> {
    const limit = Math.max(1, Math.min(options.limit ?? 500, 10_000));
    const offset = Math.max(0, options.offset ?? 0);
    const sortColumn =
      options.sortBy === "broadcastAt"
        ? Prisma.raw('"broadcastAt"')
        : Prisma.raw('"catalogueUpdatedAt"');

    const conditions = buildPgFilterConditions({ ...options, sortColumn });
    const orderBySql =
      options.sortBy === "broadcastAt"
        ? Prisma.sql`ORDER BY "broadcastAt" DESC, "id" ASC`
        : Prisma.sql`ORDER BY "catalogueUpdatedAt" DESC, "broadcastAt" DESC, "id" ASC`;
    const whereSql =
      conditions.length > 0 ? Prisma.sql`WHERE ${Prisma.join(conditions, " AND ")}` : Prisma.empty;
    const rows = await prisma.$queryRaw<PgCatalogueRow[]>(Prisma.sql`
      SELECT "id", "channel", "topic", "title", "description", "duration", "size",
             "broadcastAt", "catalogueUpdatedAt", "urlWebsite", "urlVideo",
             "urlVideoHd", "urlVideoLow", "urlSubtitle", "isNew"
      FROM "CatalogueItem"
      ${whereSql}
      ${orderBySql}
      LIMIT ${limit} OFFSET ${offset}
    `);
    return rows.map(mapPgRow);
  }

  async findDownloadMetadataByVideoUrl(
    videoUrl: string
  ): Promise<CatalogueDownloadMetadata | null> {
    if (!videoUrl) return null;
    const bare = videoUrl.split("#", 1)[0];
    if (!bare) return null;
    // Match the partial md5() expression B-trees first, then verify exact URL equality against collisions.
    const rows = await prisma.$queryRaw<
      Array<{ urlSubtitle: string; channel: string; broadcastAt: number }>
    >(Prisma.sql`
      SELECT "urlSubtitle", "channel", "broadcastAt"
      FROM "CatalogueItem"
      WHERE ("urlVideoHd" <> '' AND md5("urlVideoHd") = md5(${bare}) AND "urlVideoHd" = ${bare})
         OR ("urlVideo" <> '' AND md5("urlVideo") = md5(${bare}) AND "urlVideo" = ${bare})
         OR ("urlVideoLow" <> '' AND md5("urlVideoLow") = md5(${bare}) AND "urlVideoLow" = ${bare})
      ORDER BY CASE WHEN "urlSubtitle" <> '' THEN 0 ELSE 1 END, "broadcastAt" DESC, "id" ASC
      LIMIT 1
    `);
    const preferred = rows[0];
    if (!preferred) return null;
    return {
      urlSubtitle: preferred.urlSubtitle.trim() ? preferred.urlSubtitle.trim() : null,
      channel: preferred.channel.trim(),
      broadcastAt: Number.isFinite(Number(preferred.broadcastAt))
        ? Number(preferred.broadcastAt)
        : 0,
    };
  }

  async findSubtitleUrlByVideoUrl(videoUrl: string): Promise<string | null> {
    const meta = await this.findDownloadMetadataByVideoUrl(videoUrl);
    return meta?.urlSubtitle ?? null;
  }

  async status(): Promise<CatalogueStatus> {
    const pg = pgClient();
    const [itemCount, state] = await Promise.all([
      pg.catalogueItem.count(),
      pg.catalogueSyncState.findUnique({ where: { key: SYNC_KEY } }),
    ]);
    return {
      backend: "postgresql",
      itemCount,
      lastFullSyncAt: state?.lastFullSyncAt?.toISOString() ?? null,
      lastDiffSyncAt: state?.lastDiffSyncAt?.toISOString() ?? null,
      fullEtag: state?.fullEtag ?? null,
      fullLastModified: state?.fullLastModified ?? null,
      diffEtag: state?.diffEtag ?? null,
      diffLastModified: state?.diffLastModified ?? null,
      lastError: state?.lastError ?? null,
      updatedAt: state?.updatedAt?.toISOString() ?? null,
    };
  }

  async close(): Promise<void> {
    /* Shared Prisma pool lifecycle is managed by src/lib/db.ts. */
  }
}

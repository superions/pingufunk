import { Prisma, type PrismaClient as PostgresqlClient } from "../../generated/postgresql/client";
import { prisma } from "@/lib/db";
import { assertWritesEnabled } from "@/lib/write-gate";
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

const BATCH_SIZE = 1_500;
const SYNC_KEY = "filmliste";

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

function buildPgTsQuery(queries: CatalogueSearchQuery["queries"]): string | null {
  const allTokens: string[] = [];
  for (const clause of queries) {
    const raw = clause.query.trim();
    if (!raw) continue;
    allTokens.push(...extractSearchTokens(raw));
  }
  const unique = [...new Set(allTokens)];
  if (unique.length === 0) return null;
  // Prefix matching (`:*`) hits the German GIN tsvector index and matches FTS5 prefix semantics.
  return unique.map((token) => `${token}:*`).join(" & ");
}

const MAX_PG_INT32 = 2_147_483_647;
const MAX_PG_BIGINT = 9_223_372_036_854_775_807n;

function stripPgNul(value: string): string {
  return value.includes("\0") ? value.replaceAll("\0", "") : value;
}

function toPgNonNegativeInt32(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return 0;
  const truncated = Math.trunc(value);
  return truncated > MAX_PG_INT32 ? MAX_PG_INT32 : truncated;
}

function toPgEpochInt32(value: number): number {
  // Reject bogus future timestamps beyond signed 32-bit Unix epoch (e.g. year 2204) as unknown (0)
  // rather than clamping to 2038 and polluting newest-first catalogue ordering.
  if (!Number.isFinite(value) || value <= 0) return 0;
  const truncated = Math.trunc(value);
  return truncated > MAX_PG_INT32 ? 0 : truncated;
}

function toPgNonNegativeBigInt(value: number): bigint {
  if (!Number.isFinite(value) || value <= 0) return 0n;
  const truncated = Math.trunc(value);
  if (!Number.isSafeInteger(truncated)) return 0n;
  const asBigInt = BigInt(truncated);
  return asBigInt > MAX_PG_BIGINT ? MAX_PG_BIGINT : asBigInt;
}

async function upsertBatch(entries: CatalogueEntry[], generation: number): Promise<void> {
  if (entries.length === 0) return;
  const deduped = [...new Map(entries.map((entry) => [entry.id, entry])).values()];
  const values = deduped.map(
    (entry) =>
      Prisma.sql`(
      ${stripPgNul(entry.id)},
      ${stripPgNul(entry.channel)},
      ${stripPgNul(entry.topic)},
      ${stripPgNul(entry.title)},
      ${stripPgNul(entry.description)},
      ${toPgNonNegativeInt32(entry.duration)}::integer,
      ${toPgNonNegativeBigInt(entry.size)}::bigint,
      ${toPgEpochInt32(entry.broadcastAt)}::integer,
      ${toPgEpochInt32(entry.catalogueUpdatedAt)}::integer,
      ${stripPgNul(entry.urlWebsite)},
      ${stripPgNul(entry.urlVideo)},
      ${stripPgNul(entry.urlVideoHd)},
      ${stripPgNul(entry.urlVideoLow)},
      ${stripPgNul(entry.urlSubtitle)},
      ${entry.isNew}::boolean,
      ${toPgNonNegativeInt32(generation)}::integer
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
      "catalogueUpdatedAt" = EXCLUDED."catalogueUpdatedAt",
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
 * PostgreSQL-native CatalogueStore backed by CatalogueItem + German GIN tsvector index.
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
    await pg.catalogueSyncState.upsert({
      where: { key: SYNC_KEY },
      create: {
        key: SYNC_KEY,
        itemCount,
        ...(mode === "full" ? { lastFullSyncAt: syncedAt } : { lastDiffSyncAt: syncedAt }),
        lastError: null,
        updatedAt: syncedAt,
      },
      update: {
        itemCount,
        ...(mode === "full" ? { lastFullSyncAt: syncedAt } : { lastDiffSyncAt: syncedAt }),
        lastError: null,
        updatedAt: syncedAt,
      },
    });
  }

  async recordSyncError(message: string): Promise<void> {
    assertWritesEnabled();
    const pg = pgClient();
    const itemCount = await pg.catalogueItem.count();
    const now = new Date();
    await pg.catalogueSyncState.upsert({
      where: { key: SYNC_KEY },
      create: {
        key: SYNC_KEY,
        itemCount,
        lastError: message.slice(0, 500),
        updatedAt: now,
      },
      update: {
        itemCount,
        lastError: message.slice(0, 500),
        updatedAt: now,
      },
    });
  }

  async search(query: CatalogueSearchQuery): Promise<CatalogueEntry[]> {
    const limit = Math.max(1, Math.min(query.limit ?? 100, 10_000));
    const offset = Math.max(0, query.offset ?? 0);
    const resolvedSort = resolveSortColumn(query.sortBy);
    const sortDir = query.sortOrder === "asc" ? Prisma.raw("ASC") : Prisma.raw("DESC");
    // Break equal full-sync `catalogueUpdatedAt` header timestamps by `broadcastAt` instead of SHA-256 `id`.
    const orderBySql =
      resolvedSort === "broadcastAt"
        ? Prisma.sql`ORDER BY "broadcastAt" ${sortDir}, "id" ASC`
        : Prisma.sql`ORDER BY "catalogueUpdatedAt" ${sortDir}, "broadcastAt" ${sortDir}, "id" ASC`;

    const conditions: Prisma.Sql[] = [];
    if (query.minDurationSeconds && query.minDurationSeconds > 0) {
      conditions.push(Prisma.sql`"duration" >= ${query.minDurationSeconds}`);
    }
    if (query.future === false) {
      conditions.push(Prisma.sql`"broadcastAt" <= ${Math.floor(Date.now() / 1000)}`);
    }
    if (query.channels && query.channels.length > 0) {
      const lowered = query.channels.map((c) => c.toLowerCase());
      conditions.push(Prisma.sql`LOWER("channel") IN (${Prisma.join(lowered)})`);
    }
    if (query.excludeChannels && query.excludeChannels.length > 0) {
      const lowered = query.excludeChannels.map((c) => c.toLowerCase());
      conditions.push(Prisma.sql`LOWER("channel") NOT IN (${Prisma.join(lowered)})`);
    }

    const tsQuery = buildPgTsQuery(query.queries);
    if (tsQuery) {
      // Check whether German stemming leaves a non-empty tsquery before adding @@ so
      // the planner receives a pure indexable predicate (CatalogueItem_fts_idx GIN)
      // instead of an unplannable OR with a bind parameter.
      const [compiled] = await prisma.$queryRaw<Array<{ q: string }>>(
        Prisma.sql`SELECT to_tsquery('german', ${tsQuery})::text AS q`
      );
      if (compiled?.q && compiled.q.trim().length > 0) {
        conditions.push(
          Prisma.sql`to_tsvector('german', coalesce("title", '') || ' ' || coalesce("topic", '') || ' ' || coalesce("channel", '')) @@ to_tsquery('german', ${tsQuery})`
        );
      }
    }

    const whereSql =
      conditions.length > 0 ? Prisma.sql`WHERE ${Prisma.join(conditions, " AND ")}` : Prisma.empty;
    const hasQueryTerms = query.queries.some((clause) => clause.query.trim().length > 0);
    const fetchLimit = hasQueryTerms
      ? Math.min(limit * 4 + offset + 200, 20_000)
      : Math.min(limit + offset, 20_000);
    const rows = await prisma.$queryRaw<PgCatalogueRow[]>(Prisma.sql`
      SELECT "id", "channel", "topic", "title", "description", "duration", "size",
             "broadcastAt", "catalogueUpdatedAt", "urlWebsite", "urlVideo",
             "urlVideoHd", "urlVideoLow", "urlSubtitle", "isNew"
      FROM "CatalogueItem"
      ${whereSql}
      ${orderBySql}
      LIMIT ${fetchLimit}
    `);

    const matched: CatalogueEntry[] = [];
    for (const row of rows) {
      const entry = mapPgRow(row);
      if (matchesCatalogueQueries(entry, query.queries)) {
        matched.push(entry);
        if (matched.length >= offset + limit) break;
      }
    }
    return matched.slice(offset, offset + limit);
  }

  async recent(options: CatalogueRecentOptions = {}): Promise<CatalogueEntry[]> {
    const limit = Math.max(1, Math.min(options.limit ?? 500, 10_000));
    const offset = Math.max(0, options.offset ?? 0);
    const sortColumn =
      options.sortBy === "broadcastAt"
        ? Prisma.raw('"broadcastAt"')
        : Prisma.raw('"catalogueUpdatedAt"');

    const conditions: Prisma.Sql[] = [];
    if (options.sinceTimestamp && options.sinceTimestamp > 0) {
      conditions.push(Prisma.sql`${sortColumn} >= ${options.sinceTimestamp}`);
    }
    if (options.minDurationSeconds && options.minDurationSeconds > 0) {
      conditions.push(Prisma.sql`"duration" >= ${options.minDurationSeconds}`);
    }
    if (options.channels && options.channels.length > 0) {
      const lowered = options.channels.map((c) => c.toLowerCase());
      conditions.push(Prisma.sql`LOWER("channel") IN (${Prisma.join(lowered)})`);
    }
    if (options.excludeChannels && options.excludeChannels.length > 0) {
      const lowered = options.excludeChannels.map((c) => c.toLowerCase());
      conditions.push(Prisma.sql`LOWER("channel") NOT IN (${Prisma.join(lowered)})`);
    }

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
    const rows = await pgClient().catalogueItem.findMany({
      where: {
        OR: [{ urlVideoHd: bare }, { urlVideo: bare }, { urlVideoLow: bare }],
      },
      select: { urlSubtitle: true, channel: true, broadcastAt: true },
      take: 5,
    });
    if (rows.length === 0) return null;
    const preferred = rows.find((row) => row.urlSubtitle.trim().length > 0) ?? rows[0];
    return {
      urlSubtitle: preferred.urlSubtitle.trim() ? preferred.urlSubtitle.trim() : null,
      channel: preferred.channel.trim(),
      broadcastAt: preferred.broadcastAt,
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

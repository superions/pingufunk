import { Prisma, type PrismaClient as PostgresqlClient } from "../../generated/postgresql/client";
import { prisma } from "@/lib/db";
import { describeError, logger } from "@/lib/logger";
import { assertWritesEnabled } from "@/lib/write-gate";
import {
  buildCatalogueDescriptionSearchText,
  buildCatalogueSearchText,
  normalizeCatalogueInputEntry,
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
import {
  findPgDownloadMetadataByVideoUrl,
  recentPgCatalogue,
  searchPgCatalogue,
} from "./store-pg-query";

const BATCH_SIZE = 1_500;
const SYNC_KEY = "filmliste";

function pgClient(): PostgresqlClient {
  return prisma as unknown as PostgresqlClient;
}

async function upsertBatch(entries: CatalogueEntry[], generation: number): Promise<void> {
  if (entries.length === 0) return;
  const deduped = [
    ...new Map(entries.map((entry) => [entry.id, normalizeCatalogueInputEntry(entry)])).values(),
  ];
  const values = deduped.map((entry) => {
    const searchText = buildCatalogueSearchText(entry);
    const descriptionSearch = buildCatalogueDescriptionSearchText(entry);
    return Prisma.sql`(
      ${entry.id},
      ${entry.channel},
      ${entry.topic},
      ${entry.title},
      ${entry.description},
      ${searchText},
      ${descriptionSearch},
      ${entry.duration}::integer,
      ${toCatalogueNonNegativeBigInt(entry.size)}::bigint,
      ${entry.broadcastAt}::integer,
      ${entry.catalogueUpdatedAt}::integer,
      ${entry.urlWebsite},
      ${entry.urlVideo},
      ${entry.urlVideoHd},
      ${entry.urlVideoLow},
      ${entry.urlSubtitle},
      ${entry.geo ?? ""},
      ${entry.isNew}::boolean,
      ${toCatalogueNonNegativeInt32(generation)}::integer
    )`;
  });
  await prisma.$executeRaw(Prisma.sql`
    INSERT INTO "CatalogueItem" (
      "id", "channel", "topic", "title", "description", "searchText", "descriptionSearch",
      "duration", "size", "broadcastAt", "catalogueUpdatedAt", "urlWebsite", "urlVideo",
      "urlVideoHd", "urlVideoLow", "urlSubtitle", "geo", "isNew", "syncGeneration"
    )
    VALUES ${Prisma.join(values)}
    ON CONFLICT ("id") DO UPDATE SET
      "channel" = EXCLUDED."channel",
      "topic" = EXCLUDED."topic",
      "title" = EXCLUDED."title",
      "description" = EXCLUDED."description",
      "searchText" = EXCLUDED."searchText",
      "descriptionSearch" = EXCLUDED."descriptionSearch",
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
          "CatalogueItem"."searchText",
          "CatalogueItem"."descriptionSearch",
          "CatalogueItem"."duration",
          "CatalogueItem"."size",
          "CatalogueItem"."broadcastAt",
          "CatalogueItem"."urlWebsite",
          "CatalogueItem"."urlVideo",
          "CatalogueItem"."urlVideoHd",
          "CatalogueItem"."urlVideoLow",
          "CatalogueItem"."urlSubtitle",
          "CatalogueItem"."geo",
          "CatalogueItem"."isNew"
        ) IS DISTINCT FROM (
          EXCLUDED."channel",
          EXCLUDED."topic",
          EXCLUDED."title",
          EXCLUDED."description",
          EXCLUDED."searchText",
          EXCLUDED."descriptionSearch",
          EXCLUDED."duration",
          EXCLUDED."size",
          EXCLUDED."broadcastAt",
          EXCLUDED."urlWebsite",
          EXCLUDED."urlVideo",
          EXCLUDED."urlVideoHd",
          EXCLUDED."urlVideoLow",
          EXCLUDED."urlSubtitle",
          EXCLUDED."geo",
          EXCLUDED."isNew"
        ) THEN EXCLUDED."catalogueUpdatedAt"
        ELSE "CatalogueItem"."catalogueUpdatedAt"
      END,
      "urlWebsite" = EXCLUDED."urlWebsite",
      "urlVideo" = EXCLUDED."urlVideo",
      "urlVideoHd" = EXCLUDED."urlVideoHd",
      "urlVideoLow" = EXCLUDED."urlVideoLow",
      "urlSubtitle" = EXCLUDED."urlSubtitle",
      "geo" = EXCLUDED."geo",
      "isNew" = EXCLUDED."isNew",
      "syncGeneration" = EXCLUDED."syncGeneration"
  `);
}

/**
 * PostgreSQL-native CatalogueStore backed by CatalogueItem + stopword-free `'simple'` GIN indexes.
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
    return searchPgCatalogue(query);
  }

  async recent(options: CatalogueRecentOptions = {}): Promise<CatalogueEntry[]> {
    return recentPgCatalogue(options);
  }

  async findDownloadMetadataByVideoUrl(
    videoUrl: string
  ): Promise<CatalogueDownloadMetadata | null> {
    return findPgDownloadMetadataByVideoUrl(videoUrl);
  }

  async findSubtitleUrlByVideoUrl(videoUrl: string): Promise<string | null> {
    const meta = await findPgDownloadMetadataByVideoUrl(videoUrl);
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

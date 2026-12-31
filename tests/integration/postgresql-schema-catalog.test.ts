import { expect, it } from "vitest";
import { createPostgresqlClient } from "../../scripts/create-prisma-client.mjs";
import { assertDisposablePostgresUrl } from "../fixtures/postgresql-url-guard";

const required = process.env.PINGUFUNK_REQUIRE_PG_TESTS === "1";
const testUrl = process.env.PINGUFUNK_TEST_DATABASE_URL;
if (!required) {
  throw new Error("PostgreSQL schema catalog test requires PINGUFUNK_REQUIRE_PG_TESTS=1");
}
assertDisposablePostgresUrl(testUrl, {
  databasePath: "/pingufunk_qa",
  errorMessage: "A loopback disposable pingufunk_qa database is required",
});

it("checks the applied PostgreSQL catalog, types and relationships", async () => {
  process.env.DATABASE_URL = testUrl;
  const pg = createPostgresqlClient({ url: testUrl });
  try {
    const columns = await pg.$queryRaw<
      Array<{
        table_name: string;
        column_name: string;
        data_type: string;
        datetime_precision: number | null;
      }>
    >`
      SELECT table_name, column_name, data_type, datetime_precision
      FROM information_schema.columns
      WHERE table_schema = current_schema()
    `;
    const column = (table: string, field: string) =>
      columns.find((item) => item.table_name === table && item.column_name === field);
    expect(new Set(columns.map((item) => item.table_name))).toEqual(
      new Set([
        "TvdbSeries",
        "TvdbEpisode",
        "Download",
        "EnqueueIntent",
        "Config",
        "GeneratedRuleset",
        "TopicCategory",
        "TmdbMovie",
        "ArrSeries",
        "ArrEpisode",
        "ArrMovie",
        "SourceEnrichment",
        "ActivityEvent",
        "CatalogueItem",
        "CatalogueSyncState",
        "_prisma_migrations",
        "MigrationCheckpoint",
      ])
    );
    expect(column("Download", "size")?.data_type).toBe("bigint");
    expect(column("TvdbSeries", "cachedAt")?.data_type).toBe("timestamp with time zone");
    expect(column("TvdbSeries", "cachedAt")?.datetime_precision).toBe(3);
    expect(column("Download", "createdAt")?.datetime_precision).toBe(3);
    const indexes = await pg.$queryRaw<Array<{ indexname: string }>>`
      SELECT indexname FROM pg_indexes WHERE schemaname = current_schema()
    `;
    const indexNames = indexes.map((item) => item.indexname);
    expect(indexNames).not.toContain("GeneratedRuleset_tvdbId_topic_key");
    expect(indexNames).toContain("GeneratedRuleset_tvdbId_topic_idx");
    expect(indexNames).not.toContain("GeneratedRuleset_topic_key");
    expect(column("GeneratedRuleset", "priority")?.data_type).toBe("integer");
    expect(column("GeneratedRuleset", "seasonOffset")?.data_type).toBe("integer");
    expect(column("GeneratedRuleset", "episodeOffset")?.data_type).toBe("integer");
    expect(column("GeneratedRuleset", "staticSeason")?.data_type).toBe("integer");
    expect(column("GeneratedRuleset", "seasonMapJson")?.data_type).toBe("text");
    expect(column("GeneratedRuleset", "extractField")?.data_type).toBe("text");
    expect(indexNames).toContain("TopicCategory_topic_key");
    // R2.1a + R2.3 + R2.4b: Dual-backend cache expiry, Download queue/history composite indexes,
    // TopicCategory cleanup, TvdbEpisode.absoluteNumber, and Arr cutoff/tags/scene columns.
    expect(column("Download", "queueOrder")?.data_type).toBe("integer");
    expect(column("TopicCategory", "expiresAt")?.data_type).toBe("timestamp with time zone");
    expect(column("TvdbEpisode", "absoluteNumber")?.data_type).toBe("integer");
    expect(column("ArrSeries", "tagsJson")?.data_type).toBe("text");
    expect(column("ArrSeries", "qualityProfileId")?.data_type).toBe("integer");
    expect(column("ArrEpisode", "absoluteEpisodeNumber")?.data_type).toBe("integer");
    expect(column("ArrEpisode", "sceneSeasonNumber")?.data_type).toBe("integer");
    expect(column("ArrEpisode", "cutoffUnmet")?.data_type).toBe("boolean");
    expect(column("ArrMovie", "isAvailable")?.data_type).toBe("boolean");
    expect(column("ArrMovie", "cutoffUnmet")?.data_type).toBe("boolean");
    expect(indexNames).toContain("ArrEpisode_seriesTvdbId_monitored_cutoffUnmet_idx");
    expect(indexNames).toContain("ArrMovie_monitored_cutoffUnmet_idx");
    expect(indexNames).not.toContain("TopicCategory_topic_idx");
    expect(indexNames).toContain("TvdbSeries_expiresAt_idx");
    expect(indexNames).toContain("TmdbMovie_expiresAt_idx");
    expect(indexNames).toContain("SourceEnrichment_expiresAt_idx");
    expect(indexNames).toContain("Download_status_priority_queueOrder_createdAt_id_idx");
    expect(indexNames).toContain("Download_status_completedAt_createdAt_idx");
    expect(indexNames).toContain("TopicCategory_expiresAt_idx");
    expect(column("ActivityEvent", "createdAt")?.data_type).toBe("timestamp with time zone");
    expect(column("ActivityEvent", "createdAt")?.datetime_precision).toBe(3);
    expect(indexNames).toContain("ActivityEvent_createdAt_idx");
    expect(indexNames).toContain("ActivityEvent_category_createdAt_idx");
    expect(indexNames).toContain("ActivityEvent_outcome_createdAt_idx");
    // P2.1 + R2.2a: Compact partial md5() URL expression B-trees and stopword-free 'simple' GIN search indexes.
    expect(column("CatalogueItem", "searchText")?.data_type).toBe("text");
    expect(column("CatalogueItem", "descriptionSearch")?.data_type).toBe("text");
    expect(column("CatalogueItem", "geo")?.data_type).toBe("text");
    expect(indexNames).toContain("CatalogueItem_fts_idx");
    expect(indexNames).toContain("CatalogueItem_description_fts_idx");
    expect(indexNames).toContain("CatalogueItem_urlVideoHd_md5_idx");
    expect(indexNames).toContain("CatalogueItem_urlVideo_md5_idx");
    expect(indexNames).toContain("CatalogueItem_urlVideoLow_md5_idx");
    expect(indexNames).not.toContain("CatalogueItem_urlVideoHd_idx");
    expect(indexNames).not.toContain("CatalogueItem_urlVideo_idx");
    expect(indexNames).not.toContain("CatalogueItem_urlVideoLow_idx");
    expect(indexNames).not.toContain("CatalogueItem_channel_topic_idx");
    const [catalogueRel] = await pg.$queryRaw<Array<{ reloptions: string[] | null }>>`
      SELECT c.reloptions
      FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = current_schema() AND c.relname = 'CatalogueItem'
    `;
    expect(catalogueRel?.reloptions).toContain("fillfactor=80");
    const foreignKeys = await pg.$queryRaw<Array<{ conname: string; confdeltype: string }>>`
      SELECT conname, confdeltype::text AS confdeltype FROM pg_constraint
      WHERE conrelid = '"TvdbEpisode"'::regclass AND contype = 'f'
    `;
    expect(foreignKeys).toEqual(
      expect.arrayContaining([{ conname: "TvdbEpisode_seriesId_fkey", confdeltype: "c" }])
    );
  } finally {
    await pg.$disconnect();
  }
});

import { expect, it } from "vitest";
import { createPostgresqlClient } from "../../scripts/create-prisma-client.mjs";
import { readdirSync, readFileSync } from "node:fs";
import { validatePostgresqlStructure } from "../../scripts/check-postgresql-schema.mjs";

const required = process.env.PINGUFUNK_REQUIRE_PG_TESTS === "1";
const configured = process.env.PINGUFUNK_TEST_DATABASE_URL;
if (!required) {
  throw new Error("PostgreSQL rule identity test requires PINGUFUNK_REQUIRE_PG_TESTS=1");
}
const url = new URL(configured ?? "");
if (
  !["postgres:", "postgresql:"].includes(url.protocol) ||
  !["127.0.0.1", "localhost"].includes(url.hostname) ||
  url.pathname !== "/pingufunk_qa"
)
  throw new Error("Disposable loopback database required");
url.searchParams.set("schema", "p07_identity");
it("migrates populated PostgreSQL rules without changing IDs or payloads", async () => {
  // The harness owns this isolated schema, never public or an existing installation.
  const pg = createPostgresqlClient({ url: url!.href });
  try {
    for (const name of ["20260930000000_postgresql_baseline", "20260930001000_write_boundary"]) {
      for (const statement of readFileSync(`prisma/migrations/${name}/migration.sql`, "utf8")
        .replace(/^--.*$/gm, "")
        .split(";")
        .filter((sql) => sql.trim()))
        await pg.$executeRawUnsafe(statement);
    }
    const historicalRulesetSelect = {
      id: true,
      topic: true,
      tvdbId: true,
      showName: true,
      germanName: true,
      matchingStrategy: true,
      filters: true,
      episodeRegex: true,
      seasonRegex: true,
      titleRegexRules: true,
      createdAt: true,
      updatedAt: true,
    } as const;
    const createdAt = new Date("2026-09-30T12:00:00.123Z");
    await pg.$executeRaw`
      INSERT INTO "GeneratedRuleset" ("id", "topic", "tvdbId", "showName", "filters", "episodeRegex", "createdAt", "updatedAt")
      VALUES ('original-p07-rule', 'Shared catalogue', 7, 'Series one', '[{"regex":"\\\\d+"}]', 'original-regex', ${createdAt}, ${createdAt})
    `;
    const original = await pg.generatedRuleset.findUniqueOrThrow({
      where: { id: "original-p07-rule" },
      select: historicalRulesetSelect,
    });
    await expect(
      pg.$executeRaw`
        INSERT INTO "GeneratedRuleset" ("id", "topic", "tvdbId", "showName", "createdAt", "updatedAt")
        VALUES ('blocked-p07-topic', ${original.topic}, 8, 'Series two', ${createdAt}, ${createdAt})
      `
    ).rejects.toThrow();
    for (const statement of readFileSync(
      "prisma/migrations/20260930002000_series_topic_identity/migration.sql",
      "utf8"
    )
      .replace(/^--.*$/gm, "")
      .split(";")
      .filter((sql) => sql.trim()))
      await pg.$executeRawUnsafe(statement);
    expect(
      await pg.generatedRuleset.findUnique({
        where: { id: original.id },
        select: historicalRulesetSelect,
      })
    ).toEqual(original);
    await pg.$executeRaw`
      INSERT INTO "GeneratedRuleset" ("id", "topic", "tvdbId", "showName", "createdAt", "updatedAt")
      VALUES ('second-p07-rule', ${original.topic}, 8, 'Series two', ${createdAt}, ${createdAt})
    `;
    const second = await pg.generatedRuleset.findUniqueOrThrow({
      where: { id: "second-p07-rule" },
      select: historicalRulesetSelect,
    });
    expect(
      (
        await pg.generatedRuleset.findFirst({
          where: { tvdbId: 7, topic: original.topic },
          select: { id: true },
        })
      )?.id
    ).toBe(original.id);
    expect(
      (
        await pg.generatedRuleset.findFirst({
          where: { tvdbId: 8, topic: original.topic },
          select: { id: true },
        })
      )?.id
    ).toBe(second.id);
    // Historical uniqueness held immediately after 20260930002000_series_topic_identity.
    await expect(
      pg.$executeRaw`
        INSERT INTO "GeneratedRuleset" ("id", "topic", "tvdbId", "showName", "createdAt", "updatedAt")
        VALUES ('dup-p07-rule', ${original.topic}, 7, 'Duplicate', ${createdAt}, ${createdAt})
      `
    ).rejects.toThrow();
    await pg.topicCategory.create({
      data: { topic: original.topic, category: "tv" },
      select: { id: true, topic: true, category: true },
    });
    await expect(
      pg.topicCategory.create({
        data: { topic: original.topic, category: "movie" },
        select: { id: true },
      })
    ).rejects.toThrow();
    // Preserve the historical identity transition, then apply all actual
    // later additive migrations before checking the current generated client.
    const laterMigrations = readdirSync("prisma/migrations")
      .filter((entry) => /^\d{14}_/.test(entry) && entry > "20260930002000_series_topic_identity")
      .sort();
    for (const name of laterMigrations)
      for (const statement of readFileSync(`prisma/migrations/${name}/migration.sql`, "utf8")
        .replace(/^--.*$/gm, "")
        .split(";")
        .filter((sql) => sql.trim()))
        await pg.$executeRawUnsafe(statement);
    // R3.1b: Original rule preserves ID & payload with new schema defaults, and a sibling ruleset
    // on the exact same (tvdbId, topic) now coexists cleanly with distinct priority/seasonMap.
    expect(await pg.generatedRuleset.findUnique({ where: { id: original.id } })).toMatchObject({
      ...original,
      priority: 0,
      seasonOffset: 0,
      episodeOffset: 0,
      staticSeason: null,
      seasonMapJson: "{}",
      extractField: "title",
    });
    const sibling = await pg.generatedRuleset.create({
      data: {
        topic: original.topic,
        tvdbId: 7,
        showName: "Series one fallback",
        priority: 10,
        seasonMapJson: '{"2024":8}',
        extractField: "description",
      },
    });
    expect(sibling.tvdbId).toBe(7);
    expect(await pg.generatedRuleset.count({ where: { tvdbId: 7, topic: original.topic } })).toBe(
      2
    );
    expect(
      (await pg.topicCategory.findUnique({ where: { topic: original.topic } }))?.expiresAt
    ).toBeNull();
    const [{ version }] = await pg.$queryRaw<{ version: number }[]>`
        SELECT current_setting('server_version_num')::integer AS version
      `;
    if (version >= 180000) {
      const [{ count }] = await pg.$queryRaw<{ count: bigint }[]>`
          SELECT count(*) FROM pg_constraint con
          JOIN pg_class c ON c.oid=con.conrelid
          JOIN pg_namespace n ON n.oid=c.relnamespace
          WHERE n.nspname=current_schema() AND con.contype='n' AND con.convalidated
        `;
      expect(count).toBeGreaterThan(BigInt(0));
      // Reproduce the former query against the real PG18 catalog: omitting
      // only this exclusion must turn the same valid schema into a rejection.
      const formerCatalogQuery = {
        $queryRaw: (query: TemplateStringsArray, ...parameters: unknown[]) => {
          expect(parameters).toEqual([]);
          return pg.$queryRawUnsafe(
            query.join("").replace("AND NOT (con.contype='n' AND con.convalidated)", "")
          );
        },
      };
      await expect(validatePostgresqlStructure(formerCatalogQuery)).rejects.toThrow(
        "PostgreSQL relation constraint drift"
      );
    }
    await validatePostgresqlStructure(pg);
    const driftCases = [
      [
        'ALTER TABLE "Config" ADD CONSTRAINT synthetic_check CHECK (length(value) >= 0)',
        'ALTER TABLE "Config" DROP CONSTRAINT synthetic_check',
      ],
      ["CREATE SEQUENCE synthetic_orphan_sequence", "DROP SEQUENCE synthetic_orphan_sequence"],
      [
        'ALTER TABLE "Config" ALTER COLUMN "value" TYPE VARCHAR(255)',
        'ALTER TABLE "Config" ALTER COLUMN "value" TYPE TEXT',
      ],
      [
        'ALTER TABLE "Config" ADD COLUMN synthetic_extra TEXT',
        'ALTER TABLE "Config" DROP COLUMN synthetic_extra',
      ],
      [
        'ALTER TABLE "Config" ENABLE ROW LEVEL SECURITY',
        'ALTER TABLE "Config" DISABLE ROW LEVEL SECURITY',
      ],
      [
        'ALTER TABLE "Download" ALTER COLUMN "size" SET DEFAULT 99',
        'ALTER TABLE "Download" ALTER COLUMN "size" SET DEFAULT 0',
      ],
      [
        'ALTER TABLE "Config" ALTER COLUMN "value" DROP NOT NULL',
        'ALTER TABLE "Config" ALTER COLUMN "value" SET NOT NULL',
      ],
      [
        'CREATE INDEX synthetic_extra_index ON "Config" (value)',
        "DROP INDEX synthetic_extra_index",
      ],
      [
        "CREATE INDEX synthetic_partial_index ON \"Config\" (value) WHERE value <> ''",
        "DROP INDEX synthetic_partial_index",
      ],
      [
        'DROP INDEX "CatalogueItem_urlVideoHd_md5_idx"',
        'CREATE INDEX "CatalogueItem_urlVideoHd_md5_idx" ON "CatalogueItem" USING btree (md5("urlVideoHd")) WHERE "urlVideoHd" <> \'\'',
      ],
      [
        [
          'DROP INDEX "CatalogueItem_urlVideoHd_md5_idx"',
          'CREATE INDEX "CatalogueItem_urlVideoHd_md5_idx" ON "CatalogueItem" USING btree (md5("urlVideoHd"))',
        ],
        [
          'DROP INDEX "CatalogueItem_urlVideoHd_md5_idx"',
          'CREATE INDEX "CatalogueItem_urlVideoHd_md5_idx" ON "CatalogueItem" USING btree (md5("urlVideoHd")) WHERE "urlVideoHd" <> \'\'',
        ],
      ],
      [
        'ALTER TABLE "TvdbEpisode" DROP CONSTRAINT "TvdbEpisode_seriesId_fkey"',
        'ALTER TABLE "TvdbEpisode" ADD CONSTRAINT "TvdbEpisode_seriesId_fkey" FOREIGN KEY ("seriesId") REFERENCES "TvdbSeries"(id) ON DELETE CASCADE ON UPDATE CASCADE',
      ],
      ["CREATE TABLE synthetic_foreign_table (id INTEGER)", "DROP TABLE synthetic_foreign_table"],
    ] satisfies Array<[string | string[], string | string[]]>;
    const execSql = async (statements: string | string[]) => {
      for (const sql of Array.isArray(statements) ? statements : [statements]) {
        await pg.$executeRawUnsafe(sql);
      }
    };
    for (const [inject, restore] of driftCases) {
      await execSql(inject);
      try {
        await expect(validatePostgresqlStructure(pg)).rejects.toThrow("drift");
      } finally {
        await execSql(restore);
      }
      await validatePostgresqlStructure(pg);
    }
  } finally {
    await pg.$disconnect();
  }
});

import {
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { Prisma as PgPrisma } from "../../generated/postgresql/client";
import { Prisma as SqlitePrisma } from "../../generated/sqlite/client";
import {
  buildPostgresqlAdapterConfig,
  readGeneratedDmmf,
} from "../../scripts/create-prisma-client.mjs";
import { resolveDatabaseConfig } from "../../scripts/database-config.mjs";
import { buildPostgresqlAutoMigrateClientConfig } from "../../scripts/database-auto-migrate.mjs";
import { postgresqlRequiresTls } from "../../scripts/postgresql-transport.mjs";
import { convertRow } from "../../scripts/postgresql-row-transform.mjs";

const PG_ONLY_MODELS = new Set(["MigrationCheckpoint", "CatalogueItem", "CatalogueSyncState"]);

interface DmmfField {
  name: string;
  type: string;
  kind: string;
  isId: boolean;
  isList: boolean;
  isRequired: boolean;
  isUnique: boolean;
  default?: unknown;
  relationFromFields?: string[];
  relationToFields?: string[];
  relationOnDelete?: string;
}

interface DmmfModel {
  name: string;
  uniqueFields: string[][];
  fields: DmmfField[];
}

it("keeps generated domain contracts equal across both clients", () => {
  const pgDmmf = readGeneratedDmmf("postgresql") as { datamodel: { models: DmmfModel[] } };
  const sqliteDmmf = readGeneratedDmmf("sqlite") as { datamodel: { models: DmmfModel[] } };
  const domain = (models: DmmfModel[]) =>
    models
      .filter((model) => !PG_ONLY_MODELS.has(model.name))
      .map((model) => ({
        name: model.name,
        uniqueFields: model.uniqueFields,
        fields: model.fields.map((field) => ({
          name: field.name,
          type: field.type,
          kind: field.kind,
          isId: field.isId,
          isList: field.isList,
          isRequired: field.isRequired,
          isUnique: field.isUnique,
          default: field.default,
          relationFromFields: field.relationFromFields,
          relationToFields: field.relationToFields,
          relationOnDelete: field.relationOnDelete,
        })),
      }));
  expect(domain(sqliteDmmf.datamodel.models)).toEqual(domain(pgDmmf.datamodel.models));
  expect(sqliteDmmf.datamodel.models).toHaveLength(13);
  expect(pgDmmf.datamodel.models).toHaveLength(16);
  expect(Object.keys(SqlitePrisma.ModelName).sort()).toEqual(
    sqliteDmmf.datamodel.models.map((m) => m.name).sort()
  );
  expect(Object.keys(PgPrisma.ModelName).sort()).toEqual(
    pgDmmf.datamodel.models.map((m) => m.name).sort()
  );
});

function modelNames(schema: string): string[] {
  return Array.from(schema.matchAll(/^model\s+(\w+)\s+\{/gm), (match) => match[1]);
}

describe("PostgreSQL schema lineage", () => {
  it("keeps shared models and a PostgreSQL-only checkpoint in native migrations", () => {
    const root = process.cwd();
    const schema = readFileSync(path.join(root, "prisma", "schema.prisma"), "utf-8");
    const migrationDir = path.join(root, "prisma/migrations");
    const allMigrationsSql = readdirSync(migrationDir)
      .filter((entry) => /^\d{14}_/.test(entry))
      .sort()
      .map((entry) => readFileSync(path.join(migrationDir, entry, "migration.sql"), "utf8"))
      .join("\n");
    const lock = readFileSync(path.join(migrationDir, "migration_lock.toml"), "utf8");
    const legacy = readFileSync(
      path.join(root, "prisma/legacy/sqlite/migrations/migration_lock.toml"),
      "utf8"
    );

    expect(schema).toContain('provider = "postgresql"');
    expect(lock).toContain('provider = "postgresql"');
    expect(legacy).toContain('provider = "sqlite"');
    expect(modelNames(schema)).toHaveLength(16);
    for (const model of modelNames(schema)) {
      expect(allMigrationsSql).toContain(`CREATE TABLE "${model}"`);
    }
    expect(allMigrationsSql).not.toContain("sqlite_sequence");
  });

  it("declares dual-backend expiry and queue/history composite indexes while dropping redundant TopicCategory(topic)", () => {
    for (const provider of ["sqlite", "postgresql"] as const) {
      const dmmf = readGeneratedDmmf(provider) as {
        datamodel: {
          indexes?: Array<{ model: string; type: string; fields: Array<{ name: string }> }>;
        };
      };
      const normalIndexes = (dmmf.datamodel.indexes ?? [])
        .filter((idx) => idx.type === "normal")
        .map((idx) => `${idx.model}(${idx.fields.map((f) => f.name).join(",")})`);

      expect(normalIndexes, provider).toContain("TvdbSeries(expiresAt)");
      expect(normalIndexes, provider).toContain("TmdbMovie(expiresAt)");
      expect(normalIndexes, provider).toContain("SourceEnrichment(expiresAt)");
      expect(normalIndexes, provider).toContain(
        "Download(status,priority,queueOrder,createdAt,id)"
      );
      expect(normalIndexes, provider).toContain("Download(status,completedAt,createdAt)");
      expect(normalIndexes, provider).toContain("TopicCategory(expiresAt)");
      expect(normalIndexes, provider).not.toContain("TopicCategory(topic)");
    }
  });
});

describe("PostgreSQL TLS modes, sslrootcert, statement_timeout, and row-transform parity (R2.1a)", () => {
  it("supports verify-ca, verify-full, regular sslrootcert, and statement_timeout while rejecting symlinks and prefer cutovers", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "pingufunk-pg-tls-"));
    try {
      const certPath = path.join(dir, "root-ca.pem");
      const symlinkCert = path.join(dir, "root-ca-link.pem");
      const emptyCert = path.join(dir, "empty-ca.pem");
      writeFileSync(
        certPath,
        "-----BEGIN CERTIFICATE-----\nSYNTHETIC\n-----END CERTIFICATE-----\n"
      );
      symlinkSync(certPath, symlinkCert);
      writeFileSync(emptyCert, "   \n");

      // Config, transport, and auto-migrate all accept verify-ca and verify-full.
      for (const mode of ["verify-ca", "verify-full"] as const) {
        const url = `postgresql://app:pw@pg.internal:5432/pingufunk?sslmode=${mode}&socket_timeout=45&sslrootcert=${encodeURIComponent(certPath)}`;
        const resolved = resolveDatabaseConfig({
          NODE_ENV: "test",
          DATABASE_URL: url,
        } as NodeJS.ProcessEnv);
        expect(resolved.provider).toBe("postgresql");
        expect(postgresqlRequiresTls(resolved.url)).toBe(true);

        const adapter = buildPostgresqlAdapterConfig(resolved.url);
        expect(adapter.poolConfig.statement_timeout).toBe(45_000);
        expect(adapter.poolConfig.query_timeout).toBe(45_000);
        expect(adapter.poolConfig.ssl).toMatchObject({
          rejectUnauthorized: true,
          ca: expect.stringContaining("SYNTHETIC"),
        });
        const driverUrl = new URL(adapter.poolConfig.connectionString!);
        expect(driverUrl.searchParams.has("sslrootcert")).toBe(false);
        expect(driverUrl.searchParams.has("sslmode")).toBe(false);

        const autoMigrate = buildPostgresqlAutoMigrateClientConfig(resolved.url);
        expect(autoMigrate.ssl).toEqual(adapter.poolConfig.ssl);
        expect("statement_timeout" in autoMigrate).toBe(false);
        expect("query_timeout" in autoMigrate).toBe(false);
      }

      // verify-ca without sslrootcert skips hostname identity check while keeping CA verification.
      const verifyCaOnly = buildPostgresqlAdapterConfig(
        "postgresql://app:pw@pg.internal:5432/pingufunk?sslmode=verify-ca"
      );
      expect(verifyCaOnly.poolConfig.ssl).toMatchObject({ rejectUnauthorized: true });
      expect(
        typeof (verifyCaOnly.poolConfig.ssl as { checkServerIdentity?: unknown })
          .checkServerIdentity
      ).toBe("function");

      // Cutover transport still refuses sslmode=prefer.
      expect(() =>
        postgresqlRequiresTls("postgresql://app:pw@pg.internal:5432/pingufunk?sslmode=prefer")
      ).toThrow("Invalid PostgreSQL migration transport configuration");

      // Reject symlink, missing, empty, or sslmode=disable + sslrootcert combinations.
      for (const bad of [
        `postgresql://app:pw@pg.internal:5432/pingufunk?sslmode=verify-full&sslrootcert=${encodeURIComponent(symlinkCert)}`,
        `postgresql://app:pw@pg.internal:5432/pingufunk?sslmode=verify-full&sslrootcert=${encodeURIComponent(emptyCert)}`,
        `postgresql://app:pw@pg.internal:5432/pingufunk?sslmode=verify-full&sslrootcert=${encodeURIComponent(path.join(dir, "missing.pem"))}`,
        `postgresql://app:pw@pg.internal:5432/pingufunk?sslmode=disable&sslrootcert=${encodeURIComponent(certPath)}`,
      ]) {
        expect(
          () => resolveDatabaseConfig({ NODE_ENV: "test", DATABASE_URL: bad } as NodeJS.ProcessEnv),
          bad
        ).toThrow();
        expect(() => buildPostgresqlAdapterConfig(bad), bad).toThrow();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("backfills Download.queueOrder and TopicCategory.expiresAt for historical snapshots while preserving explicit values", () => {
    const historicalDownload = convertRow("Download", {
      id: "dl-legacy",
      title: "Legacy",
      url: "https://example.invalid/v.mp4",
      category: "sonarr",
      status: "queued",
      progress: 0n,
      size: 0n,
      totalSize: 0n,
      downloadedBytes: 0n,
      speed: 0n,
      filePath: null,
      error: null,
      createdAt: 1780228800123n,
      completedAt: null,
    }) as Record<string, unknown>;
    expect(historicalDownload.queueOrder).toBe(0);
    expect(historicalDownload.priority).toBe(0);

    const currentDownload = convertRow("Download", {
      id: "dl-current",
      title: "Current",
      url: "https://example.invalid/v.mp4",
      category: "sonarr",
      status: "queued",
      progress: 0n,
      priority: 1n,
      queueOrder: 42n,
      size: 0n,
      totalSize: 0n,
      downloadedBytes: 0n,
      speed: 0n,
      filePath: null,
      error: null,
      mediaExpectations: null,
      mediaValidation: null,
      createdAt: 1780228800123n,
      completedAt: null,
    }) as Record<string, unknown>;
    expect(currentDownload.queueOrder).toBe(42);

    const historicalTopic = convertRow("TopicCategory", {
      id: "tc-legacy",
      topic: "Tatort",
      category: "tv",
      tmdbId: null,
      cachedAt: 1780228800123n,
    }) as Record<string, unknown>;
    expect(historicalTopic.expiresAt).toBeNull();

    const currentTopic = convertRow("TopicCategory", {
      id: "tc-current",
      topic: "Tatort",
      category: "tv",
      tmdbId: 123n,
      cachedAt: 1780228800123n,
      expiresAt: 1780315200123n,
    }) as Record<string, unknown>;
    expect(currentTopic.expiresAt).toEqual(new Date(1780315200123));

    const historicalEpisode = convertRow("TvdbEpisode", {
      id: 10n,
      seriesId: 7123n,
      seasonNumber: 1n,
      episodeNumber: 2n,
      name: "Legacy Episode",
      aired: 1780228800123n,
      runtime: 45n,
    }) as Record<string, unknown>;
    expect(historicalEpisode.absoluteNumber).toBeNull();

    const currentEpisode = convertRow("TvdbEpisode", {
      id: 11n,
      seriesId: 7123n,
      seasonNumber: 2n,
      episodeNumber: 1n,
      absoluteNumber: 14n,
      name: "Current Episode",
      aired: 1780228800123n,
      runtime: 45n,
    }) as Record<string, unknown>;
    expect(currentEpisode.absoluteNumber).toBe(14);

    const historicalRuleset = convertRow("GeneratedRuleset", {
      id: "rs-legacy",
      topic: "Tatort",
      tvdbId: 83214n,
      showName: "Tatort",
      germanName: "Tatort",
      matchingStrategy: "SeasonAndEpisodeNumber",
      filters: "[]",
      episodeRegex: "E(\\d+)",
      seasonRegex: "S(\\d+)",
      titleRegexRules: "[]",
      createdAt: 1780228800123n,
      updatedAt: 1780228800123n,
    }) as Record<string, unknown>;
    expect(historicalRuleset).toMatchObject({
      priority: 0,
      seasonOffset: 0,
      episodeOffset: 0,
      staticSeason: null,
      seasonMapJson: "{}",
      extractField: "title",
    });

    const currentRuleset = convertRow("GeneratedRuleset", {
      id: "rs-current",
      topic: "Feuer & Flamme",
      tvdbId: 329324n,
      showName: "Feuer & Flamme",
      germanName: null,
      priority: 5n,
      matchingStrategy: "SeasonAndEpisodeNumber",
      filters: "[]",
      episodeRegex: "Folge (\\d+)",
      seasonRegex: "Staffel (\\d{4})",
      seasonOffset: 1n,
      episodeOffset: -1n,
      staticSeason: 8n,
      seasonMapJson: '{"2024":8}',
      extractField: "description",
      titleRegexRules: "[]",
      createdAt: 1780228800123n,
      updatedAt: 1780228800123n,
    }) as Record<string, unknown>;
    expect(currentRuleset).toMatchObject({
      priority: 5,
      seasonOffset: 1,
      episodeOffset: -1,
      staticSeason: 8,
      seasonMapJson: '{"2024":8}',
      extractField: "description",
    });
  });
});

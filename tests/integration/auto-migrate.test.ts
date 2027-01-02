import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import {
  autoMigratePostgresql,
  autoMigrateSqlite,
  buildPostgresqlAutoMigrateClientConfig,
} from "../../scripts/database-auto-migrate.mjs";
import {
  buildPostgresqlAdapterConfig,
  resolveDatabaseConfig,
} from "../../scripts/database-config.mjs";
import { postgresqlRequiresTls } from "../../scripts/postgresql-transport.mjs";
import { inspectSource } from "../../scripts/postgresql-preflight.mjs";
import { createOnlineSqliteBackup } from "../../scripts/sqlite-backup.mjs";
import { checkSqliteSchema } from "../../scripts/check-sqlite-schema.mjs";
import { checkPostgresqlSchema } from "../../scripts/check-postgresql-schema.mjs";

const backend = process.env.PINGUFUNK_TEST_BACKEND ?? "sqlite";

describe("PostgreSQL auto-migrator TLS/timeout client config (P1.5)", () => {
  it("preserves sslmode + uselibpqcompat=true and search_path from buildPostgresqlAdapterConfig while omitting query_timeout", () => {
    const config = buildPostgresqlAutoMigrateClientConfig(
      "postgresql://app:pw@pg.internal:5432/pingufunk?sslmode=require&schema=custom_schema&connect_timeout=7&socket_timeout=30&connection_limit=10"
    );
    expect(config.connectionString).toBeTypeOf("string");
    const parsed = new URL(config.connectionString!);
    expect(parsed.searchParams.get("sslmode")).toBe("require");
    expect(parsed.searchParams.get("uselibpqcompat")).toBe("true");
    expect(parsed.searchParams.has("schema")).toBe(false);
    expect(parsed.searchParams.has("socket_timeout")).toBe(false);
    expect(config.connectionTimeoutMillis).toBe(7_000);
    expect(config.options).toBe("-c search_path=custom_schema");
    expect("query_timeout" in config).toBe(false);
    expect("max" in config).toBe(false);
    expect("idleTimeoutMillis" in config).toBe(false);
    expect("allowExitOnIdle" in config).toBe(false);
  });

  it("supports sslmode=verify-ca and verify-full with optional sslrootcert and rejects unsafe CA configurations fail-closed (Welle 1 P5)", () => {
    const workDir = mkdtempSync(path.join(tmpdir(), "pingufunk-pg-tls-"));
    try {
      const caPath = path.join(workDir, "root-ca.pem");
      const symlinkPath = path.join(workDir, "root-ca-link.pem");
      const invalidPemPath = path.join(workDir, "not-a-cert.txt");
      const pem = "-----BEGIN CERTIFICATE-----\nMIIBFAKECERT\n-----END CERTIFICATE-----\n";
      writeFileSync(caPath, pem, "utf8");
      symlinkSync(caPath, symlinkPath);
      writeFileSync(invalidPemPath, "plain text", "utf8");

      // verify-ca with sslrootcert strips sslmode/sslrootcert from connectionString and sets ssl.ca + checkServerIdentity
      const verifyCaUrl = `postgresql://app:pw@pg.internal:5432/pingufunk?sslmode=verify-ca&sslrootcert=${encodeURIComponent(caPath)}`;
      const resolvedCa = resolveDatabaseConfig({
        NODE_ENV: "test",
        DATABASE_PROVIDER: "postgresql",
        DATABASE_URL: verifyCaUrl,
      });
      expect(resolvedCa.provider).toBe("postgresql");
      expect(postgresqlRequiresTls(verifyCaUrl)).toBe(true);
      const caCfg = buildPostgresqlAdapterConfig(verifyCaUrl);
      const caDriverUrl = new URL(caCfg.poolConfig.connectionString!);
      expect(caDriverUrl.searchParams.has("sslmode")).toBe(false);
      expect(caDriverUrl.searchParams.has("sslrootcert")).toBe(false);
      expect(caCfg.poolConfig.ssl).toMatchObject({ rejectUnauthorized: true, ca: pem });
      expect(
        typeof (caCfg.poolConfig.ssl as { checkServerIdentity?: unknown }).checkServerIdentity
      ).toBe("function");
      const autoMigCa = buildPostgresqlAutoMigrateClientConfig(verifyCaUrl);
      expect(autoMigCa.ssl).toMatchObject({ rejectUnauthorized: true, ca: pem });

      // verify-full with sslrootcert preserves hostname verification (no checkServerIdentity override)
      const verifyFullUrl = `postgresql://app:pw@pg.internal:5432/pingufunk?sslmode=verify-full&sslrootcert=${encodeURIComponent(caPath)}`;
      expect(postgresqlRequiresTls(verifyFullUrl)).toBe(true);
      const fullCfg = buildPostgresqlAdapterConfig(verifyFullUrl);
      expect(fullCfg.poolConfig.ssl).toEqual({ rejectUnauthorized: true, ca: pem });
      expect("checkServerIdentity" in (fullCfg.poolConfig.ssl as object)).toBe(false);

      // Negative fail-closed cases: symlink, non-PEM, missing file, verify-ca without CA,
      // sslrootcert with sslmode=require/disable, or raw pg ssl/sslcert/uselibpqcompat overrides.
      for (const badUrl of [
        `postgresql://app:pw@pg.internal:5432/pingufunk?sslmode=verify-ca`,
        `postgresql://app:pw@pg.internal:5432/pingufunk?sslmode=verify-ca&sslrootcert=${encodeURIComponent(caPath)}&ssl=0`,
        `postgresql://app:pw@pg.internal:5432/pingufunk?sslmode=verify-ca&sslrootcert=${encodeURIComponent(caPath)}&ssl=no-verify`,
        `postgresql://app:pw@pg.internal:5432/pingufunk?sslmode=verify-full&sslrootcert=${encodeURIComponent(caPath)}&ssl=true`,
        `postgresql://app:pw@pg.internal:5432/pingufunk?sslmode=verify-full&sslcert=${encodeURIComponent(caPath)}`,
        `postgresql://app:pw@pg.internal:5432/pingufunk?sslmode=verify-full&uselibpqcompat=true`,
        `postgresql://app:pw@pg.internal:5432/pingufunk?sslmode=verify-full&sslrootcert=${encodeURIComponent(symlinkPath)}`,
        `postgresql://app:pw@pg.internal:5432/pingufunk?sslmode=verify-full&sslrootcert=${encodeURIComponent(invalidPemPath)}`,
        `postgresql://app:pw@pg.internal:5432/pingufunk?sslmode=verify-full&sslrootcert=/nonexistent/ca.pem`,
        `postgresql://app:pw@pg.internal:5432/pingufunk?sslmode=require&sslrootcert=${encodeURIComponent(caPath)}`,
        `postgresql://app:pw@pg.internal:5432/pingufunk?sslmode=disable&sslrootcert=${encodeURIComponent(caPath)}`,
      ]) {
        expect(() =>
          resolveDatabaseConfig({
            NODE_ENV: "test",
            DATABASE_PROVIDER: "postgresql",
            DATABASE_URL: badUrl,
          })
        ).toThrow(/Invalid PostgreSQL/);
        expect(() => buildPostgresqlAdapterConfig(badUrl)).toThrow(/Invalid PostgreSQL/);
      }
    } finally {
      rmSync(workDir, { recursive: true, force: true });
    }
  });
});

if (backend === "sqlite") {
  describe("built-in auto-migrator (sqlite)", () => {
    it("bootstraps a fresh SQLite database, is idempotent, and applies incremental migrations", () => {
      const workDir = mkdtempSync(path.join(tmpdir(), "pingufunk-automigrate-sqlite-"));
      try {
        const dbPath = path.join(workDir, "fresh.db");
        const first = autoMigrateSqlite(dbPath);
        expect(first.provider).toBe("sqlite");
        expect(first.applied.length).toBeGreaterThanOrEqual(8);
        expect(first.applied.length).toBe(first.total);

        // Must pass the strict shipped schema/ledger/integrity check identically to Prisma CLI.
        expect(() => checkSqliteSchema(dbPath)).not.toThrow();

        // Second run is a clean no-op.
        const second = autoMigrateSqlite(dbPath);
        expect(second.applied).toEqual([]);
        expect(second.total).toBe(first.total);

        // Add one incremental migration in a copied directory; only the pending one runs.
        const migrationsCopy = path.join(workDir, "migrations");
        cpSync(path.resolve("prisma/legacy/sqlite/migrations"), migrationsCopy, {
          recursive: true,
        });
        const extraDir = path.join(migrationsCopy, "20990101000000_incremental_marker");
        mkdirSync(extraDir, { recursive: true });
        writeFileSync(
          path.join(extraDir, "migration.sql"),
          'CREATE TABLE "AutoMigrateMarker" ("id" INTEGER PRIMARY KEY NOT NULL);\n'
        );

        const third = autoMigrateSqlite(dbPath, { migrationsDir: migrationsCopy });
        expect(third.applied).toEqual(["20990101000000_incremental_marker"]);
        expect(third.total).toBe(first.total + 1);

        const verifyDb = new DatabaseSync(dbPath, { readOnly: true });
        try {
          const table = verifyDb
            .prepare(
              "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'AutoMigrateMarker'"
            )
            .get() as { name: string } | undefined;
          expect(table?.name).toBe("AutoMigrateMarker");
        } finally {
          verifyDb.close();
        }
      } finally {
        rmSync(workDir, { recursive: true, force: true });
      }
    });

    it("upgrades a populated pre-W2.2 SQLite database (10 -> 11) and preserves preflight source recognition (W2.2)", () => {
      const workDir = mkdtempSync(path.join(tmpdir(), "pingufunk-sqlite-w22-upgrade-"));
      try {
        const preMigrationsDir = path.join(workDir, "pre-migrations");
        mkdirSync(preMigrationsDir, { recursive: true });
        for (const entry of readdirSync(path.resolve("prisma/legacy/sqlite/migrations"))) {
          if (/^\d{14}_/.test(entry) && entry < "20270102010000_index_hygiene_and_arr_fields") {
            cpSync(
              path.resolve("prisma/legacy/sqlite/migrations", entry),
              path.join(preMigrationsDir, entry),
              { recursive: true }
            );
          }
        }

        const dbPath = path.join(workDir, "pre-w22.db");
        const pre = autoMigrateSqlite(dbPath, { migrationsDir: preMigrationsDir });
        expect(pre.applied.length).toBe(10);

        const seedDb = new DatabaseSync(dbPath);
        try {
          seedDb.exec(`
            INSERT INTO "Download" ("id", "title", "url", "category", "status", "createdAt")
            VALUES ('dl-pre-w22', 'Existing.Download', 'https://cdn.example/pre.mp4', 'tv', 'queued', '2026-12-31T12:00:00.000Z');
            INSERT INTO "ArrSeries" ("tvdbId", "sonarrId", "title")
            VALUES (70001, 1, 'Existing Anime');
            INSERT INTO "ArrEpisode" ("sonarrEpisodeId", "seriesTvdbId", "seasonNumber", "episodeNumber", "title")
            VALUES (70010, 70001, 1, 1, 'Pilot');
            INSERT INTO "ArrMovie" ("tmdbId", "radarrId", "title", "originalTitle")
            VALUES (80001, 1, 'Existing Movie', 'Existing Movie');
          `);
        } finally {
          seedDb.close();
        }

        // Pre-W2.2 10-migration SQLite DB must still be recognized by PostgreSQL migration preflight!
        const preInspection = inspectSource(dbPath);
        expect(preInspection.variant).toBe("downloadPriority");
        expect(preInspection.ledgerNames).toHaveLength(10);

        // Apply Migration #11 onto the populated database.
        const upgraded = autoMigrateSqlite(dbPath);
        expect(upgraded.applied).toEqual(["20270102010000_index_hygiene_and_arr_fields"]);
        expect(() => checkSqliteSchema(dbPath)).not.toThrow();

        const postInspection = inspectSource(dbPath);
        expect(postInspection.variant).toBe("current");
        expect(postInspection.ledgerNames).toHaveLength(11);

        const verifyDb = new DatabaseSync(dbPath, { readOnly: true });
        try {
          const indexes = verifyDb
            .prepare("SELECT name FROM sqlite_master WHERE type = 'index'")
            .all() as Array<{ name: string }>;
          const indexNames = indexes.map((row) => row.name);
          expect(indexNames).not.toContain("Download_status_idx");
          expect(indexNames).toContain("Download_status_priority_createdAt_id_idx");
          expect(indexNames).toContain("Download_status_completedAt_idx");
          expect(indexNames).toContain("SourceEnrichment_expiresAt_idx");
          expect(indexNames).toContain("TvdbSeries_expiresAt_idx");
          expect(indexNames).toContain("TmdbMovie_expiresAt_idx");

          expect(
            verifyDb
              .prepare(
                'SELECT "absoluteEpisodeNumber" FROM "ArrEpisode" WHERE "sonarrEpisodeId" = 70010'
              )
              .get()
          ).toEqual({ absoluteEpisodeNumber: null });
          expect(
            verifyDb
              .prepare(
                'SELECT "status", "minimumAvailability" FROM "ArrMovie" WHERE "tmdbId" = 80001'
              )
              .get()
          ).toEqual({ status: null, minimumAvailability: null });
        } finally {
          verifyDb.close();
        }
      } finally {
        rmSync(workDir, { recursive: true, force: true });
      }
    });

    it("fails closed on legacy un-ledgered DB, checksum drift, incomplete rows, and rolls back broken SQL", () => {
      const workDir = mkdtempSync(path.join(tmpdir(), "pingufunk-automigrate-neg-"));
      try {
        // 1. Legacy un-ledgered SQLite DB must be rejected.
        const legacyPath = path.join(workDir, "legacy.db");
        const legacyDb = new DatabaseSync(legacyPath);
        legacyDb.exec('CREATE TABLE "Config" ("key" TEXT PRIMARY KEY, "value" TEXT);');
        legacyDb.close();
        expect(() => autoMigrateSqlite(legacyPath)).toThrow(/Legacy SQLite database/);

        // 2. Checksum tampering in _prisma_migrations must be rejected.
        const tamperedPath = path.join(workDir, "tampered.db");
        autoMigrateSqlite(tamperedPath);
        const tamperDb = new DatabaseSync(tamperedPath);
        tamperDb.exec("UPDATE \"_prisma_migrations\" SET checksum = '0000deadbeef'");
        tamperDb.close();
        expect(() => autoMigrateSqlite(tamperedPath)).toThrow(/checksum mismatch/);

        // 3. Incomplete (failed) migration row must be rejected.
        const incompletePath = path.join(workDir, "incomplete.db");
        autoMigrateSqlite(incompletePath);
        const incompleteDb = new DatabaseSync(incompletePath);
        incompleteDb.exec(`
          INSERT INTO "_prisma_migrations" ("id", "checksum", "finished_at", "migration_name", "rolled_back_at", "started_at", "applied_steps_count")
          VALUES ('failed-1', 'abc', NULL, '20990101000001_stuck', NULL, 1700000000000, 0);
        `);
        incompleteDb.close();
        expect(() => autoMigrateSqlite(incompletePath)).toThrow(/incomplete migration/);

        // 4. Broken SQL rolls back cleanly without partial table creation.
        const rollbackPath = path.join(workDir, "rollback.db");
        autoMigrateSqlite(rollbackPath);
        const migrationsCopy = path.join(workDir, "migrations-broken");
        cpSync(path.resolve("prisma/legacy/sqlite/migrations"), migrationsCopy, {
          recursive: true,
        });
        const brokenDir = path.join(migrationsCopy, "20990101000002_broken");
        mkdirSync(brokenDir, { recursive: true });
        writeFileSync(
          path.join(brokenDir, "migration.sql"),
          'CREATE TABLE "PartialLeak" ("id" INTEGER PRIMARY KEY);\nINVALID SQL STATEMENT HERE;\n'
        );
        expect(() => autoMigrateSqlite(rollbackPath, { migrationsDir: migrationsCopy })).toThrow(
          /failed/
        );

        const checkDb = new DatabaseSync(rollbackPath, { readOnly: true });
        try {
          const leaked = checkDb
            .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'PartialLeak'")
            .get();
          expect(leaked).toBeUndefined();
        } finally {
          checkDb.close();
        }
      } finally {
        rmSync(workDir, { recursive: true, force: true });
      }
    });

    it("creates a WAL-safe online SQLite backup via VACUUM INTO with 0600 permissions and rejects unsafe targets (Welle 1 P5)", () => {
      const workDir = mkdtempSync(path.join(tmpdir(), "pingufunk-sqlite-backup-"));
      try {
        const sourcePath = path.join(workDir, "live.db");
        autoMigrateSqlite(sourcePath);

        // Open a live WAL writer connection and leave uncommitted/WAL frames active during backup.
        const writer = new DatabaseSync(sourcePath);
        try {
          writer.exec("PRAGMA journal_mode = WAL");
          writer
            .prepare('INSERT INTO "Config" ("key", "value") VALUES (?, ?)')
            .run("download.quality", "1080p");

          const backupPath = path.join(workDir, "online-backup.sqlite");
          const result = createOnlineSqliteBackup(backupPath, { sourcePath });
          expect(result).toMatchObject({ ok: true, targetPath: backupPath, quickCheck: "ok" });
          expect(result.sizeBytes).toBeGreaterThan(0);
          expect(statSync(backupPath).mode & 0o777).toBe(0o600);

          const verifyDb = new DatabaseSync(backupPath, { readOnly: true });
          try {
            const row = verifyDb
              .prepare('SELECT value FROM "Config" WHERE key = ?')
              .get("download.quality") as { value: string } | undefined;
            expect(row?.value).toBe("1080p");
          } finally {
            verifyDb.close();
          }

          // Existing target must fail closed AND remain completely untouched on disk.
          expect(() => createOnlineSqliteBackup(backupPath, { sourcePath })).toThrow(
            /already exists/
          );
          expect(statSync(backupPath).size).toBe(result.sizeBytes);
          const danglingLink = path.join(workDir, "dangling.sqlite");
          symlinkSync(path.join(workDir, "missing-target.sqlite"), danglingLink);
          expect(() => createOnlineSqliteBackup(danglingLink, { sourcePath })).toThrow(
            /already exists/
          );
          expect(() => createOnlineSqliteBackup("relative.sqlite", { sourcePath })).toThrow(
            /Absolute/
          );
          expect(() =>
            createOnlineSqliteBackup(path.join(workDir, "pg-nope.sqlite"), {
              env: {
                DATABASE_PROVIDER: "postgresql",
                DATABASE_URL: "postgresql://app:pw@pg.internal:5432/pingufunk?sslmode=disable",
              },
            })
          ).toThrow(/SQLite/);
        } finally {
          writer.close();
        }
      } finally {
        rmSync(workDir, { recursive: true, force: true });
      }
    });
  });
} else {
  const clearOwnedSchemaObjects = async (
    client: import("pg").Client,
    schemaName: string
  ): Promise<void> => {
    const tables = await client.query<{ tablename: string }>(
      "SELECT tablename FROM pg_tables WHERE schemaname = $1",
      [schemaName]
    );
    for (const { tablename } of tables.rows) {
      await client.query(`DROP TABLE IF EXISTS "${schemaName}"."${tablename}" CASCADE`);
    }
    await client.query(
      `DROP FUNCTION IF EXISTS "${schemaName}"."pingufunk_fold_search"(text) CASCADE`
    );
  };

  describe("built-in auto-migrator (postgresql)", () => {
    it("bootstraps an isolated PG schema, passes strict schema check, applies incremental SQL, and fails closed on drift/errors", async () => {
      const baseUrl = process.env.PINGUFUNK_TEST_DATABASE_URL;
      if (!baseUrl) {
        throw new Error("PINGUFUNK_TEST_DATABASE_URL is required for PostgreSQL auto-migrate test");
      }
      const { Client } = await import("pg");
      const schemaName = "auto_migrate";
      const parsed = new URL(baseUrl);
      parsed.searchParams.set("schema", schemaName);
      const schemaUrl = parsed.toString();

      const admin = new Client({ connectionString: baseUrl });
      await admin.connect();
      const workDir = mkdtempSync(path.join(tmpdir(), "pingufunk-automigrate-pg-"));
      const prevUrl = process.env.DATABASE_URL;
      try {
        await clearOwnedSchemaObjects(admin, schemaName);
        // 1. Fresh bootstrap via built-in migrator (zero Prisma CLI)
        const first = await autoMigratePostgresql(schemaUrl);
        expect(first.provider).toBe("postgresql");
        expect(first.applied.length).toBeGreaterThanOrEqual(10);
        expect(first.applied.length).toBe(first.total);

        // Must pass strict Prisma DMMF + catalog + ledger verification!
        process.env.DATABASE_URL = schemaUrl;
        await expect(checkPostgresqlSchema()).resolves.toBeUndefined();

        // 2. Idempotent rerun
        const second = await autoMigratePostgresql(schemaUrl);
        expect(second.applied).toEqual([]);

        // 3. Incremental migration
        const migrationsCopy = path.join(workDir, "pg-migrations");
        cpSync(path.resolve("prisma/migrations"), migrationsCopy, { recursive: true });
        const extraDir = path.join(migrationsCopy, "20990101000000_pg_marker");
        mkdirSync(extraDir, { recursive: true });
        writeFileSync(
          path.join(extraDir, "migration.sql"),
          'CREATE TABLE "PgAutoMarker" ("id" INTEGER PRIMARY KEY NOT NULL);\n'
        );
        const third = await autoMigratePostgresql(schemaUrl, { migrationsDir: migrationsCopy });
        expect(third.applied).toEqual(["20990101000000_pg_marker"]);

        // 4. Broken migration rolls back transaction cleanly
        const brokenDir = path.join(migrationsCopy, "20990101000001_pg_broken");
        mkdirSync(brokenDir, { recursive: true });
        writeFileSync(
          path.join(brokenDir, "migration.sql"),
          'CREATE TABLE "PgPartialLeak" ("id" INTEGER PRIMARY KEY);\nNOT VALID SQL;\n'
        );
        await expect(
          autoMigratePostgresql(schemaUrl, { migrationsDir: migrationsCopy })
        ).rejects.toThrow(/failed/);

        const leakCheck = await admin.query(
          "SELECT 1 FROM pg_tables WHERE schemaname = $1 AND tablename = 'PgPartialLeak'",
          [schemaName]
        );
        expect(leakCheck.rowCount).toBe(0);

        // 5. Checksum drift fails closed
        await admin.query(
          `UPDATE "${schemaName}"."_prisma_migrations" SET checksum = '0000bad' WHERE migration_name = '20990101000000_pg_marker'`
        );
        await expect(
          autoMigratePostgresql(schemaUrl, { migrationsDir: migrationsCopy })
        ).rejects.toThrow(/checksum mismatch/);
      } finally {
        if (prevUrl === undefined) delete process.env.DATABASE_URL;
        else process.env.DATABASE_URL = prevUrl;
        await Promise.allSettled([clearOwnedSchemaObjects(admin, schemaName)]);
        await Promise.allSettled([admin.end()]);
        rmSync(workDir, { recursive: true, force: true });
      }
    });

    it("upgrades a populated pre-G-Search PostgreSQL CatalogueItem table cleanly to simple folded FTS (Gate G-Search)", async () => {
      const baseUrl = process.env.PINGUFUNK_TEST_DATABASE_URL;
      if (!baseUrl) {
        throw new Error("PINGUFUNK_TEST_DATABASE_URL is required for PostgreSQL upgrade test");
      }
      const { Client } = await import("pg");
      const { readdirSync } = await import("node:fs");
      const schemaName = "auto_migrate";
      const parsed = new URL(baseUrl);
      parsed.searchParams.set("schema", schemaName);
      const schemaUrl = parsed.toString();

      const admin = new Client({ connectionString: baseUrl });
      await admin.connect();
      const workDir = mkdtempSync(path.join(tmpdir(), "pingufunk-gsearch-upgrade-"));
      const prevUrl = process.env.DATABASE_URL;
      try {
        await clearOwnedSchemaObjects(admin, schemaName);

        // Stage migrations 1..12 (everything before 20270102000000_catalogue_simple_folded_fts)
        const preMigrationsDir = path.join(workDir, "pre-migrations");
        mkdirSync(preMigrationsDir, { recursive: true });
        for (const entry of readdirSync(path.resolve("prisma/migrations"))) {
          if (/^\d{14}_/.test(entry) && entry < "20270102000000_catalogue_simple_folded_fts") {
            cpSync(path.resolve("prisma/migrations", entry), path.join(preMigrationsDir, entry), {
              recursive: true,
            });
          }
        }
        const pre = await autoMigratePostgresql(schemaUrl, { migrationsDir: preMigrationsDir });
        expect(pre.applied.length).toBe(12);

        // Populate CatalogueItem, Download, and Arr snapshots before applying migrations #13 + #14
        await admin.query(
          `INSERT INTO "${schemaName}"."CatalogueItem" ("id", "channel", "topic", "title", "urlVideo")
           VALUES
             ('row-stopword', 'RTL', 'Unter uns', 'Wir waren hier', 'https://cdn.example/1.mp4'),
             ('row-sharps', 'ARD', 'Lindenstraße', 'Große Straße', 'https://cdn.example/2.mp4'),
             ('row-euro', 'ARTE.DE', 'Café Pulse', 'Le Garçon & Søren', 'https://cdn.example/3.mp4')`
        );
        await admin.query(
          `INSERT INTO "${schemaName}"."Download" ("id", "title", "url", "category", "status")
           VALUES ('dl-pre-w22', 'Existing.Download', 'https://cdn.example/pre.mp4', 'tv', 'queued')`
        );
        await admin.query(
          `INSERT INTO "${schemaName}"."ArrSeries" ("tvdbId", "sonarrId", "title")
           VALUES (70001, 1, 'Existing Anime')`
        );
        await admin.query(
          `INSERT INTO "${schemaName}"."ArrEpisode" ("sonarrEpisodeId", "seriesTvdbId", "seasonNumber", "episodeNumber", "title")
           VALUES (70010, 70001, 1, 1, 'Pilot')`
        );
        await admin.query(
          `INSERT INTO "${schemaName}"."ArrMovie" ("tmdbId", "radarrId", "title", "originalTitle")
           VALUES (80001, 1, 'Existing Movie', 'Existing Movie')`
        );

        // Apply migrations #13 + #14 on the populated tables
        const upgraded = await autoMigratePostgresql(schemaUrl);
        expect(upgraded.applied).toContain("20270102000000_catalogue_simple_folded_fts");
        expect(upgraded.applied).toContain("20270102010000_index_hygiene_and_arr_fields");

        // Verify pre-existing Download/Arr rows survived Migration #14 cleanly with NULL new columns
        const upgradedEp = await admin.query<{ absoluteEpisodeNumber: number | null }>(
          `SELECT "absoluteEpisodeNumber" FROM "${schemaName}"."ArrEpisode" WHERE "sonarrEpisodeId" = 70010`
        );
        expect(upgradedEp.rows).toEqual([{ absoluteEpisodeNumber: null }]);
        const upgradedMovie = await admin.query<{
          status: string | null;
          minimumAvailability: string | null;
        }>(
          `SELECT "status", "minimumAvailability" FROM "${schemaName}"."ArrMovie" WHERE "tmdbId" = 80001`
        );
        expect(upgradedMovie.rows).toEqual([{ status: null, minimumAvailability: null }]);

        process.env.DATABASE_URL = schemaUrl;
        await expect(checkPostgresqlSchema()).resolves.toBeUndefined();

        // Verify pg_dump/pg_restore safety: pingufunk_fold_search works even with empty search_path.
        await admin.query("BEGIN");
        try {
          await admin.query("SET LOCAL search_path = ''");
          const emptyPathFold = await admin.query<{ folded: string }>(
            `SELECT "${schemaName}"."pingufunk_fold_search"($1) AS folded`,
            ["Lindenstraße · Café · ARTE+7 · ゴジラ · 기생충 · أخبار"]
          );
          expect(emptyPathFold.rows[0]?.folded).toBe(
            "Lindenstrasse · Cafe · ARTE 7 · ゴジラ · 기생충 · أخبار"
          );
        } finally {
          await admin.query("COMMIT");
        }

        // Verify all 3 populated rows match via the upgraded simple folded FTS expression
        await admin.query(`SET search_path TO "${schemaName}"`);
        const matches = await admin.query<{ id: string }>(
          `SELECT "id" FROM "CatalogueItem"
           WHERE to_tsvector('simple', "pingufunk_fold_search"(coalesce("title", '') || ' ' || coalesce("topic", '') || ' ' || coalesce("channel", '')))
                 @@ to_tsquery('simple', $1)
           ORDER BY "id"`,
          ["unter:* & uns:* | lindenstrasse:* | cafe:* & soren:*"]
        );
        expect(matches.rows.map((r) => r.id)).toEqual(["row-euro", "row-sharps", "row-stopword"]);
      } finally {
        if (prevUrl === undefined) delete process.env.DATABASE_URL;
        else process.env.DATABASE_URL = prevUrl;
        await Promise.allSettled([clearOwnedSchemaObjects(admin, schemaName)]);
        await Promise.allSettled([admin.end()]);
        rmSync(workDir, { recursive: true, force: true });
      }
    });
  });
}

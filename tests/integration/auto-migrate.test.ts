import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import {
  autoMigratePostgresql,
  autoMigrateSqlite,
  buildPostgresqlAutoMigrateClientConfig,
} from "../../scripts/database-auto-migrate.mjs";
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
  });
} else {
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
        await Promise.allSettled([
          admin.query(
            `DROP TABLE IF EXISTS "${schemaName}"."PgAutoMarker", "${schemaName}"."PgPartialLeak", "${schemaName}"."_prisma_migrations" CASCADE`
          ),
        ]);
        await Promise.allSettled([admin.end()]);
        rmSync(workDir, { recursive: true, force: true });
      }
    });
  });
}

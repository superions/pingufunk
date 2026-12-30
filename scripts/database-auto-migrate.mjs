import { createHash, randomUUID } from "node:crypto";
import { closeSync, existsSync, lstatSync, openSync, readdirSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import process from "node:process";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { buildPostgresqlAdapterConfig, resolveDatabaseConfig } from "./database-config.mjs";

const PG_ADVISORY_LOCK_KEY = "7283910421";
const MIGRATION_DIR_RE = /^\d{14}_/;
const PG_SCHEMA_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const DEFAULT_PG_MIGRATIONS = resolve(REPO_ROOT, "prisma/migrations");
const DEFAULT_SQLITE_MIGRATIONS = resolve(REPO_ROOT, "prisma/legacy/sqlite/migrations");

function readMigrations(migrationsDir) {
  const names = readdirSync(migrationsDir)
    .filter((entry) => MIGRATION_DIR_RE.test(entry))
    .sort();
  if (names.length === 0) throw new Error("No migration files found");
  return names.map((name) => {
    const filePath = resolve(migrationsDir, name, "migration.sql");
    const raw = readFileSync(filePath);
    return {
      name,
      sql: raw.toString("utf8"),
      checksum: createHash("sha256").update(raw).digest("hex"),
    };
  });
}

function validateExistingLedger(rows, migrations, providerLabel) {
  const byName = new Map(migrations.map((m) => [m.name, m]));
  const applied = new Set();

  for (const row of rows) {
    if (!row.finished_at && !row.rolled_back_at) {
      throw new Error(`${providerLabel} has an incomplete migration: ${row.migration_name}`);
    }
    if (row.rolled_back_at) continue;
    const expected = byName.get(row.migration_name);
    if (!expected) {
      throw new Error(`${providerLabel} ledger contains unknown migration: ${row.migration_name}`);
    }
    if (row.checksum !== expected.checksum) {
      throw new Error(`${providerLabel} migration checksum mismatch for ${row.migration_name}`);
    }
    applied.add(row.migration_name);
  }
  return applied;
}

/**
 * Apply pending append-only SQLite migrations transactionally without Prisma CLI.
 * Fails closed on legacy un-ledgered databases, failed migrations, or checksum drift.
 */
export function autoMigrateSqlite(sqlitePath, { migrationsDir = DEFAULT_SQLITE_MIGRATIONS } = {}) {
  const migrations = readMigrations(migrationsDir);

  if (existsSync(sqlitePath)) {
    const stat = lstatSync(sqlitePath);
    if (!stat.isFile() || stat.isSymbolicLink()) {
      throw new Error("Invalid SQLite database path");
    }
  } else {
    closeSync(openSync(sqlitePath, "wx", 0o600));
  }

  const db = new DatabaseSync(sqlitePath);
  try {
    db.exec("PRAGMA busy_timeout = 30000");
    db.exec("PRAGMA foreign_keys = ON");

    const hasLedger = Boolean(
      db
        .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = '_prisma_migrations'")
        .get()
    );
    const existingUserTables = db
      .prepare(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name <> '_prisma_migrations'"
      )
      .all();

    if (!hasLedger && existingUserTables.length > 0) {
      throw new Error(
        "Legacy SQLite database without migration ledger requires explicit baseline transition"
      );
    }

    db.exec(`
      CREATE TABLE IF NOT EXISTS "_prisma_migrations" (
        "id"                  TEXT PRIMARY KEY NOT NULL,
        "checksum"            TEXT NOT NULL,
        "finished_at"         DATETIME,
        "migration_name"      TEXT NOT NULL,
        "logs"                TEXT,
        "rolled_back_at"      DATETIME,
        "started_at"          DATETIME NOT NULL DEFAULT current_timestamp,
        "applied_steps_count" INTEGER UNSIGNED NOT NULL DEFAULT 0
      );
    `);

    const existingRows = db
      .prepare(
        'SELECT migration_name, checksum, finished_at, rolled_back_at FROM "_prisma_migrations"'
      )
      .all();
    if (existingRows.length === 0 && existingUserTables.length > 0) {
      throw new Error(
        "Legacy SQLite database with empty migration ledger requires explicit baseline transition"
      );
    }

    const appliedSet = validateExistingLedger(existingRows, migrations, "SQLite");
    const pending = migrations.filter((m) => !appliedSet.has(m.name));
    const appliedNow = [];

    const insertLedger = db.prepare(`
      INSERT INTO "_prisma_migrations"
        ("id", "checksum", "finished_at", "migration_name", "logs", "rolled_back_at", "started_at", "applied_steps_count")
      VALUES (?, ?, ?, ?, NULL, NULL, ?, 1)
    `);

    for (const migration of pending) {
      const nowMs = Date.now();
      db.exec("BEGIN IMMEDIATE");
      try {
        db.exec(migration.sql);
        insertLedger.run(randomUUID(), migration.checksum, nowMs, migration.name, nowMs);
        db.exec("COMMIT");
        appliedNow.push(migration.name);
      } catch (error) {
        try {
          db.exec("ROLLBACK");
        } catch {
          // Ignore secondary rollback failure; rethrow primary error.
        }
        throw new Error(`SQLite migration ${migration.name} failed`, { cause: error });
      }
    }

    return { provider: "sqlite", applied: appliedNow, total: migrations.length };
  } finally {
    db.close();
  }
}

function resolvePostgresSchemaName(databaseUrl) {
  const parsed = new URL(databaseUrl);
  const schema = parsed.searchParams.get("schema") || "public";
  if (!PG_SCHEMA_RE.test(schema)) {
    throw new Error("Invalid PostgreSQL schema name");
  }
  return schema;
}

/**
 * Build a `pg.Client` config for DDL migrations from `buildPostgresqlAdapterConfig`:
 * preserves `connectionString` (including `sslmode` + `uselibpqcompat=true`),
 * `ssl` (for `verify-ca` / `sslrootcert`), `connectionTimeoutMillis`, and optional
 * `options`, while intentionally omitting `query_timeout`, `statement_timeout`, and
 * pool-only fields so large index/table migrations are never aborted mid-statement.
 */
export function buildPostgresqlAutoMigrateClientConfig(databaseUrl) {
  const { poolConfig } = buildPostgresqlAdapterConfig(databaseUrl);
  return {
    connectionString: poolConfig.connectionString,
    connectionTimeoutMillis: poolConfig.connectionTimeoutMillis,
    ...(poolConfig.options ? { options: poolConfig.options } : {}),
    ...(poolConfig.ssl !== undefined ? { ssl: poolConfig.ssl } : {}),
  };
}

/**
 * Apply pending append-only PostgreSQL migrations transactionally under a session
 * advisory lock without Prisma CLI. Fails closed on un-ledgered schemas, failed
 * migrations, or checksum drift. Never logs connection URLs or credentials.
 */
export async function autoMigratePostgresql(
  databaseUrl,
  { migrationsDir = DEFAULT_PG_MIGRATIONS } = {}
) {
  const migrations = readMigrations(migrationsDir);
  const schema = resolvePostgresSchemaName(databaseUrl);
  const { Client } = await import("pg");
  const client = new Client(buildPostgresqlAutoMigrateClientConfig(databaseUrl));
  await client.connect();

  let lockAcquired = false;
  try {
    await client.query(`SET search_path TO "${schema}"`);
    await client.query("SELECT pg_advisory_lock($1::bigint)", [PG_ADVISORY_LOCK_KEY]);
    lockAcquired = true;

    const ledgerRes = await client.query(
      `SELECT EXISTS (
         SELECT 1 FROM pg_class c
         JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE n.nspname = current_schema() AND c.relname = '_prisma_migrations' AND c.relkind = 'r'
       ) AS exists`
    );
    const hasLedger = Boolean(ledgerRes.rows[0]?.exists);

    const userTablesRes = await client.query(
      `SELECT c.relname AS name
       FROM pg_class c
       JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = current_schema()
         AND c.relkind IN ('r', 'p')
         AND c.relname <> '_prisma_migrations'`
    );
    const hasUserTables = userTablesRes.rows.length > 0;

    if (!hasLedger && hasUserTables) {
      throw new Error("Non-empty PostgreSQL schema without migration ledger");
    }

    await client.query(`
      CREATE TABLE IF NOT EXISTS "_prisma_migrations" (
        "id"                  VARCHAR(36) PRIMARY KEY NOT NULL,
        "checksum"            VARCHAR(64) NOT NULL,
        "finished_at"         TIMESTAMPTZ,
        "migration_name"      VARCHAR(255) NOT NULL,
        "logs"                TEXT,
        "rolled_back_at"      TIMESTAMPTZ,
        "started_at"          TIMESTAMPTZ NOT NULL DEFAULT now(),
        "applied_steps_count" INTEGER NOT NULL DEFAULT 0
      );
    `);

    const existingRes = await client.query(
      'SELECT migration_name, checksum, finished_at, rolled_back_at FROM "_prisma_migrations"'
    );
    if (existingRes.rows.length === 0 && hasUserTables) {
      throw new Error("Non-empty PostgreSQL schema with empty migration ledger");
    }

    const appliedSet = validateExistingLedger(existingRes.rows, migrations, "PostgreSQL");
    const pending = migrations.filter((m) => !appliedSet.has(m.name));
    const appliedNow = [];

    for (const migration of pending) {
      await client.query("BEGIN");
      try {
        await client.query(migration.sql);
        await client.query(
          `INSERT INTO "_prisma_migrations"
            ("id", "checksum", "finished_at", "migration_name", "logs", "rolled_back_at", "started_at", "applied_steps_count")
           VALUES ($1, $2, NOW(), $3, NULL, NULL, NOW(), 1)`,
          [randomUUID(), migration.checksum, migration.name]
        );
        await client.query("COMMIT");
        appliedNow.push(migration.name);
      } catch (error) {
        try {
          await client.query("ROLLBACK");
        } catch {
          // Ignore secondary rollback failure; rethrow primary error.
        }
        throw new Error(`PostgreSQL migration ${migration.name} failed`, { cause: error });
      }
    }

    return { provider: "postgresql", applied: appliedNow, total: migrations.length };
  } finally {
    if (lockAcquired) {
      await client
        .query("SELECT pg_advisory_unlock($1::bigint)", [PG_ADVISORY_LOCK_KEY])
        .catch(() => {});
    }
    await client.end().catch(() => {});
  }
}

export async function autoMigrateDatabase() {
  const config = resolveDatabaseConfig();
  if (config.provider === "sqlite") {
    return autoMigrateSqlite(config.sqlitePath);
  }
  return autoMigratePostgresql(config.url);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  try {
    const result = await autoMigrateDatabase();
    if (result.applied.length === 0) {
      console.log(`${result.provider} schema already up to date (${result.total} migrations)`);
    } else {
      console.log(
        `${result.provider} applied ${result.applied.length} migration(s): ${result.applied.join(", ")}`
      );
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : "Unknown migration error";
    console.error(`Automatic database migration aborted: ${message}`);
    process.exitCode = 1;
  }
}

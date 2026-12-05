import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { PrismaBetterSqlite3 } from "@prisma/adapter-better-sqlite3";
import { PrismaPg } from "@prisma/adapter-pg";
import {
  Prisma as PostgresqlPrisma,
  PrismaClient as PostgresqlClient,
} from "../generated/postgresql/client.ts";
import {
  Prisma as SqlitePrisma,
  PrismaClient as SqliteClient,
} from "../generated/sqlite/client.ts";
import { resolveDatabaseConfig } from "./database-config.mjs";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

const PG_SCHEMA_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;

const DEFAULT_PG_POOL = Object.freeze({
  connectionLimit: 5,
  maxConnectionLimit: 20,
  connectTimeoutSec: 5,
  maxConnectTimeoutSec: 30,
  poolTimeoutSec: 10,
  maxPoolTimeoutSec: 60,
  socketTimeoutSec: 30,
  maxSocketTimeoutSec: 120,
});

const DEFAULT_SQLITE_BUSY_TIMEOUT_MS = 10_000;

function parseBoundedPositiveInt(raw, fallback, maximum, label) {
  if (raw === null || raw === undefined) return fallback;
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > maximum) {
    throw new Error(`Invalid PostgreSQL ${label} configuration`);
  }
  return parsed;
}

/**
 * Parse a PostgreSQL URL into bounded `pg.Pool` options + `@prisma/adapter-pg`
 * adapter options without ever exposing connection strings or credentials in
 * error messages.
 */
export function buildPostgresqlAdapterConfig(rawUrl) {
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error("Invalid PostgreSQL database configuration");
  }
  if (
    !["postgres:", "postgresql:"].includes(parsed.protocol) ||
    !parsed.hostname ||
    parsed.pathname.length < 2
  ) {
    throw new Error("Invalid PostgreSQL database configuration");
  }

  const schemas = parsed.searchParams.getAll("schema");
  if (schemas.length > 1 || (schemas.length === 1 && schemas[0] === "")) {
    throw new Error("Invalid PostgreSQL schema configuration");
  }
  const schema = schemas[0] ?? undefined;
  if (schema !== undefined && !PG_SCHEMA_PATTERN.test(schema)) {
    throw new Error("Invalid PostgreSQL schema configuration");
  }

  const max = parseBoundedPositiveInt(
    parsed.searchParams.get("connection_limit"),
    DEFAULT_PG_POOL.connectionLimit,
    DEFAULT_PG_POOL.maxConnectionLimit,
    "pool"
  );
  const connectTimeoutSec = parseBoundedPositiveInt(
    parsed.searchParams.get("connect_timeout"),
    DEFAULT_PG_POOL.connectTimeoutSec,
    DEFAULT_PG_POOL.maxConnectTimeoutSec,
    "pool"
  );
  const poolTimeoutSec = parseBoundedPositiveInt(
    parsed.searchParams.get("pool_timeout"),
    DEFAULT_PG_POOL.poolTimeoutSec,
    DEFAULT_PG_POOL.maxPoolTimeoutSec,
    "pool"
  );
  const socketTimeoutSec = parseBoundedPositiveInt(
    parsed.searchParams.get("socket_timeout"),
    DEFAULT_PG_POOL.socketTimeoutSec,
    DEFAULT_PG_POOL.maxSocketTimeoutSec,
    "pool"
  );

  // Strip Prisma-only query parameters before handing the URL to `pg`.
  const driverUrl = new URL(parsed.toString());
  for (const param of [
    "schema",
    "connection_limit",
    "connect_timeout",
    "pool_timeout",
    "socket_timeout",
    "pgbouncer",
  ]) {
    driverUrl.searchParams.delete(param);
  }

  // Match libpq's `sslmode=require`/`prefer` semantics so self-signed local/CI
  // TLS certificates work unless strict verification (`verify-ca`/`verify-full`)
  // was explicitly requested.
  const sslMode = driverUrl.searchParams.get("sslmode");
  if (
    (sslMode === "require" || sslMode === "prefer") &&
    !driverUrl.searchParams.has("uselibpqcompat")
  ) {
    driverUrl.searchParams.set("uselibpqcompat", "true");
  }

  /** @type {import("pg").PoolConfig} */
  const poolConfig = {
    connectionString: driverUrl.toString(),
    max,
    connectionTimeoutMillis: Math.min(connectTimeoutSec, poolTimeoutSec) * 1000,
    query_timeout: socketTimeoutSec * 1000,
    idleTimeoutMillis: 30_000,
    allowExitOnIdle: true,
  };
  if (schema) {
    // Ensure raw queries (`current_schema()` in schema/preflight checks) see
    // the exact configured schema alongside Prisma's table-qualified queries.
    poolConfig.options = `-c search_path=${schema}`;
  }

  return {
    poolConfig,
    adapterOptions: schema ? { schema } : undefined,
  };
}

/**
 * Normalize a SQLite `file:` URL or filesystem path into a clean file path
 * suitable for `better-sqlite3`, rejecting `:memory:` or empty targets.
 */
export function normalizeSqliteFileUrl(rawUrl) {
  if (typeof rawUrl !== "string" || !rawUrl || /[\r\n\0]/.test(rawUrl)) {
    throw new Error("Invalid SQLite database configuration");
  }
  const withoutScheme = rawUrl.startsWith("file:") ? rawUrl.slice(5) : rawUrl;
  const queryStart = withoutScheme.indexOf("?");
  const filePart = queryStart < 0 ? withoutScheme : withoutScheme.slice(0, queryStart);
  if (!filePart || filePart.startsWith("//") || filePart === ":memory:") {
    throw new Error("Invalid SQLite database configuration");
  }
  const absolutePath = resolve(process.cwd(), "prisma", filePart);
  return `file:${absolutePath}`;
}

export function createPostgresqlAdapter(url) {
  const { poolConfig, adapterOptions } = buildPostgresqlAdapterConfig(url);
  return new PrismaPg(poolConfig, adapterOptions);
}

export function createSqliteAdapter(url, options = {}) {
  const normalizedUrl = normalizeSqliteFileUrl(url);
  const timeout =
    typeof options.timeout === "number" && Number.isFinite(options.timeout) && options.timeout > 0
      ? options.timeout
      : DEFAULT_SQLITE_BUSY_TIMEOUT_MS;
  return new PrismaBetterSqlite3({
    url: normalizedUrl,
    timeout,
  });
}

/**
 * Create a Prisma 7 PostgreSQL client backed by `@prisma/adapter-pg`.
 *
 * @param {{ url?: string }} [options]
 * @returns {PostgresqlClient}
 */
export function createPostgresqlClient(options = {}) {
  let url = options.url;
  if (!url) {
    let config;
    try {
      config = resolveDatabaseConfig();
    } catch {
      throw new Error("Invalid PostgreSQL database configuration");
    }
    if (config.provider !== "postgresql") {
      throw new Error("PostgreSQL database configuration required");
    }
    url = config.url;
  }
  const adapter = createPostgresqlAdapter(url);
  return new PostgresqlClient({ adapter, log: [] });
}

/**
 * Create a Prisma 7 SQLite client backed by `@prisma/adapter-better-sqlite3`.
 *
 * @param {{ url?: string; timeout?: number }} [options]
 * @returns {SqliteClient}
 */
export function createSqliteClient(options = {}) {
  let url = options.url;
  if (!url) {
    let config;
    try {
      config = resolveDatabaseConfig();
    } catch {
      throw new Error("Invalid SQLite database configuration");
    }
    if (config.provider !== "sqlite") {
      throw new Error("SQLite database configuration required");
    }
    url = config.url;
  }
  const adapter = createSqliteAdapter(url, { timeout: options.timeout });
  return new SqliteClient({ adapter, log: [] });
}

/**
 * Create a Prisma 7 client for the currently configured provider (SQLite or PostgreSQL).
 *
 * @param {{ env?: NodeJS.ProcessEnv; timeout?: number }} [options]
 */
export function createDatabaseClient(options = {}) {
  let config;
  try {
    config = resolveDatabaseConfig(options.env);
  } catch {
    throw new Error("Invalid database configuration");
  }
  const client =
    config.provider === "postgresql"
      ? createPostgresqlClient({ url: config.url })
      : createSqliteClient({ url: config.url, timeout: options.timeout });
  return { provider: config.provider, config, client };
}

/**
 * Load the compiler-emitted Prisma DMMF snapshot for the requested backend.
 *
 * @param {"postgresql" | "sqlite"} provider
 */
export function readGeneratedDmmf(provider) {
  if (provider !== "postgresql" && provider !== "sqlite") {
    throw new Error("Invalid database provider");
  }
  const dmmfPath = resolve(REPO_ROOT, "generated", provider, "dmmf.json");
  return JSON.parse(readFileSync(dmmfPath, "utf8"));
}

export { PostgresqlClient, PostgresqlPrisma, SqliteClient, SqlitePrisma };

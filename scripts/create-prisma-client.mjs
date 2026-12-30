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
import { buildPostgresqlAdapterConfig, resolveDatabaseConfig } from "./database-config.mjs";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

const DEFAULT_SQLITE_BUSY_TIMEOUT_MS = 10_000;

const READ_SAFE_SQLITE_PRAGMAS = [
  "PRAGMA foreign_keys = ON;",
  "PRAGMA temp_store = MEMORY;",
  "PRAGMA cache_size = -16384;",
].join("\n");

const WRITE_SQLITE_PRAGMAS = ["PRAGMA journal_mode = WAL;", "PRAGMA synchronous = NORMAL;"].join(
  "\n"
);

function isSqliteReadOnlyError(error) {
  let current = error;
  for (let depth = 0; depth < 5 && current; depth++) {
    const code = typeof current === "object" && current !== null ? current.code : undefined;
    const message =
      typeof current === "object" && current !== null
        ? String(current.message ?? "")
        : String(current);
    if (
      code === "SQLITE_READONLY" ||
      code === "SQLITE_READONLY_DBMOVED" ||
      code === "SQLITE_READONLY_RECOVERY" ||
      /SQLITE_READONLY|attempt to write a readonly database/i.test(message)
    ) {
      return true;
    }
    current =
      typeof current === "object" && current !== null && "cause" in current ? current.cause : null;
  }
  return false;
}

export { buildPostgresqlAdapterConfig };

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
  const adapter = new PrismaBetterSqlite3({
    url: normalizedUrl,
    timeout,
  });
  // `PrismaBetterSqlite3` has no native onConnect hook. Wrap `connect()` so every
  // connection enforces read-safe PRAGMAs, while WAL/synchronous writes run only
  // when writes are enabled and degrade cleanly on read-only mounts.
  const baseConnect = adapter.connect.bind(adapter);
  adapter.connect = async () => {
    const connection = await baseConnect();
    await connection.executeScript(READ_SAFE_SQLITE_PRAGMAS);
    const writesAllowed =
      options.writesEnabled !== undefined
        ? Boolean(options.writesEnabled)
        : process.env.PINGUFUNK_WRITES_ENABLED !== "0";
    if (writesAllowed) {
      try {
        await connection.executeScript(WRITE_SQLITE_PRAGMAS);
      } catch (error) {
        if (!isSqliteReadOnlyError(error)) {
          throw error;
        }
      }
    }
    return connection;
  };
  return adapter;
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
 * @param {{ url?: string; timeout?: number; writesEnabled?: boolean }} [options]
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
  const adapter = createSqliteAdapter(url, {
    timeout: options.timeout,
    writesEnabled: options.writesEnabled,
  });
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
  const env = options.env ?? process.env;
  const client =
    config.provider === "postgresql"
      ? createPostgresqlClient({ url: config.url })
      : createSqliteClient({
          url: config.url,
          timeout: options.timeout,
          writesEnabled: env.PINGUFUNK_WRITES_ENABLED !== "0",
        });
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

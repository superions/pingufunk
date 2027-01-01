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
  const explicitReadonly = options.readonly === true;
  const factory = new PrismaBetterSqlite3({
    url: normalizedUrl,
    timeout,
    ...(explicitReadonly ? { readonly: true } : {}),
  });
  const baseConnect = factory.connect.bind(factory);
  factory.connect = async () => {
    const adapter = await baseConnect();
    // Apply per-connection integrity and performance PRAGMAs once on connection open.
    // WAL/synchronous run only when writes are enabled and degrade cleanly on read-only DBs.
    const skipWal = explicitReadonly || process.env.PINGUFUNK_WRITES_ENABLED === "0";
    try {
      await adapter.executeScript(
        `PRAGMA foreign_keys = ON;\nPRAGMA busy_timeout = ${Math.trunc(timeout)};\nPRAGMA temp_store = MEMORY;\nPRAGMA cache_size = -16000;`
      );
      if (explicitReadonly) {
        await adapter.executeScript("PRAGMA query_only = ON;");
      } else if (!skipWal) {
        try {
          await adapter.executeScript("PRAGMA journal_mode = WAL;\nPRAGMA synchronous = NORMAL;");
        } catch {
          // Degrade cleanly on read-only SQLite files/mounts without failing read queries.
        }
      }
    } catch {
      // Never block connection creation if an optional PRAGMA fails on a restricted handle.
    }
    return adapter;
  };
  return factory;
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
 * @param {{ url?: string; timeout?: number; readonly?: boolean }} [options]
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
    readonly: options.readonly,
  });
  return new SqliteClient({ adapter, log: [] });
}

/**
 * Create a Prisma 7 client for the currently configured provider (SQLite or PostgreSQL).
 *
 * @param {{ env?: NodeJS.ProcessEnv; timeout?: number; readonly?: boolean }} [options]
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
      : createSqliteClient({
          url: config.url,
          timeout: options.timeout,
          readonly: options.readonly,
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

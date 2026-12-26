import { createHash } from "node:crypto";
import { resolveDatabaseConfig } from "../../scripts/database-config.mjs";

const DB_RUNTIME_GENERATION_SYMBOL = Symbol.for("pingufunk.singleton.database.generation.v1");

export function hashDatabaseConfig(config: { provider: string; url: string }): string {
  return createHash("sha256").update(`${config.provider}\0${config.url}`).digest("hex");
}

/**
 * Compute a one-way SHA-256 identity for the active database configuration — including
 * `DATABASE_URL_FILE` — without importing `PrismaClient` or exposing connection secrets.
 * Returns `null` when database configuration is invalid or unconfigured in isolated tests.
 */
export function getDatabaseIdentity(env: NodeJS.ProcessEnv = process.env): string | null {
  try {
    return hashDatabaseConfig(resolveDatabaseConfig(env));
  } catch {
    return null;
  }
}

/**
 * Monotonic generation bumped whenever `src/lib/db.ts` creates a fresh non-production
 * Prisma client (e.g. after a test resets `globalThis.prisma` while reusing the same
 * PostgreSQL schema URL). Stays `0` in production and stable across dev HMR reloads.
 */
export function getDatabaseRuntimeGeneration(): number {
  const holder = globalThis as Record<PropertyKey, unknown>;
  const value = holder[DB_RUNTIME_GENERATION_SYMBOL];
  return typeof value === "number" ? value : 0;
}

export function bumpDatabaseRuntimeGeneration(): number {
  const holder = globalThis as Record<PropertyKey, unknown>;
  const next = getDatabaseRuntimeGeneration() + 1;
  holder[DB_RUNTIME_GENERATION_SYMBOL] = next;
  return next;
}

/**
 * Process-cache scope binding DB-backed singletons to both the database configuration
 * identity and the active Prisma client generation.
 */
export function getDatabaseCacheScope(env: NodeJS.ProcessEnv = process.env): string {
  return `${getDatabaseIdentity(env) ?? ""}:${getDatabaseRuntimeGeneration()}`;
}

import { createHash } from "node:crypto";
import { resolveDatabaseConfig } from "../../scripts/database-config.mjs";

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

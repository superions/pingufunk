import path from "node:path";
import { databaseProvider } from "@/lib/db";
import { resolveDatabaseConfig } from "../../scripts/database-config.mjs";
import { PostgresqlCatalogueStore } from "./store-pg";
import { SqliteCatalogueStore } from "./store-sqlite";
import type { CatalogueStore } from "./types";

let activeStore: CatalogueStore | null = null;

/** Resolve the sibling catalogue.sqlite path beside the configured SQLite database file. */
export function resolveSqliteCataloguePath(): string {
  const override = process.env.PINGUFUNK_CATALOGUE_SQLITE_PATH?.trim();
  if (override) return path.resolve(override);
  const config = resolveDatabaseConfig();
  if (config.sqlitePath) {
    return path.join(path.dirname(config.sqlitePath), "catalogue.sqlite");
  }
  return path.resolve(process.cwd(), "prisma", "data", "catalogue.sqlite");
}

export function getCatalogueStore(): CatalogueStore {
  if (activeStore) return activeStore;
  activeStore =
    databaseProvider === "postgresql"
      ? new PostgresqlCatalogueStore()
      : new SqliteCatalogueStore(resolveSqliteCataloguePath());
  return activeStore;
}

export async function resetCatalogueStore(): Promise<void> {
  if (activeStore) {
    await activeStore.close();
    activeStore = null;
  }
}

import path from "node:path";
import { databaseProvider } from "@/lib/db";
import { getDatabaseIdentity } from "@/lib/database-identity";
import { getCatalogueSqlitePath } from "@/lib/env";
import { createProcessSingleton } from "@/lib/process-singleton";
import { resolveDatabaseConfig } from "../../scripts/database-config.mjs";
import { PostgresqlCatalogueStore } from "./store-pg";
import { SqliteCatalogueStore } from "./store-sqlite";
import type { CatalogueStore } from "./types";

const storeState = createProcessSingleton<{
  activeStore: CatalogueStore | null;
  storeKey: string | null;
}>("catalogue.store", () => ({ activeStore: null, storeKey: null }));

/** Resolve the sibling catalogue.sqlite path beside the configured SQLite database file. */
export function resolveSqliteCataloguePath(): string {
  const override = getCatalogueSqlitePath();
  if (override) return path.resolve(override);
  const config = resolveDatabaseConfig();
  if (config.sqlitePath) {
    return path.join(path.dirname(config.sqlitePath), "catalogue.sqlite");
  }
  return path.resolve(process.cwd(), "prisma", "data", "catalogue.sqlite");
}

export function getCatalogueStore(): CatalogueStore {
  const sqlitePath = databaseProvider === "postgresql" ? null : resolveSqliteCataloguePath();
  const key = `${databaseProvider}:${getDatabaseIdentity() ?? ""}:${sqlitePath ?? ""}`;
  if (storeState.activeStore && storeState.storeKey === key) return storeState.activeStore;
  if (storeState.activeStore) {
    void storeState.activeStore.close().catch(() => {});
  }
  storeState.storeKey = key;
  storeState.activeStore =
    databaseProvider === "postgresql"
      ? new PostgresqlCatalogueStore()
      : new SqliteCatalogueStore(sqlitePath!);
  return storeState.activeStore;
}

export async function resetCatalogueStore(): Promise<void> {
  if (storeState.activeStore) {
    await storeState.activeStore.close();
    storeState.activeStore = null;
    storeState.storeKey = null;
  }
}

import { DatabaseSync } from "node:sqlite";
import { readFileSync, readdirSync } from "node:fs";
import { createHash } from "node:crypto";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const legacy = resolve(dirname(fileURLToPath(import.meta.url)), "../prisma/legacy/sqlite");

/** Operative models preserved across SQLite -> PostgreSQL migration. */
export const modelNames = [
  "Config",
  "Download",
  "EnqueueIntent",
  "GeneratedRuleset",
  "TopicCategory",
  "TvdbEpisode",
  "TvdbSeries",
];

/** Reconstructible caches/snapshots; optional in historical SQLite snapshots and not imported into PG. */
export const reconstructibleModelNames = [
  "ActivityEvent",
  "ArrEpisode",
  "ArrMovie",
  "ArrSeries",
  "SourceEnrichment",
  "TmdbMovie",
];

/** Only this append-only model is absent from accepted historical sources. */
export function sourceRows(db, model) {
  if (!modelNames.includes(model)) throw new Error("Unknown source model");
  const present = db
    .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?")
    .get(model);
  if (!present && model === "EnqueueIntent") return [];
  return db.prepare(`SELECT * FROM "${model}"`).iterate();
}
function fail(reason) {
  throw new Error(reason);
}

function listLegacyMigrations() {
  const migrations = resolve(legacy, "migrations");
  return readdirSync(migrations)
    .filter((name) => /^\d{14}_/.test(name))
    .sort();
}

/** Legacy empty ledgers are valid recovery sources, not evidence of applied DDL. */
export function validateSourceLedger(db, variant) {
  const rows = db
    .prepare("SELECT migration_name,checksum,finished_at,rolled_back_at FROM _prisma_migrations")
    .all();
  if (rows.length === 0) return [];
  const migrations = resolve(legacy, "migrations");
  const known = listLegacyMigrations();
  if (rows.some((row) => !known.includes(row.migration_name)))
    fail("Unknown SQLite migration ledger entry");
  const prefixLength = {
    migrated: 3,
    seriesTopic: 4,
    mediaValidation: 5,
    enqueueIntent: 6,
    downloadPriority: 10,
    runtimeIndexes: 11,
    tvdbEpisodeAbsoluteNumber: 12,
    arrCutoffTags: 13,
    rulesetPowerFeatures: 14,
    current: known.length,
  }[variant];
  const expected = known.slice(0, prefixLength);
  const names = rows.map((row) => row.migration_name).sort();
  if (!prefixLength || JSON.stringify(names) !== JSON.stringify(expected))
    fail("SQLite source ledger incompatible with schema");
  for (const row of rows) {
    const checksum = createHash("sha256")
      .update(readFileSync(resolve(migrations, row.migration_name, "migration.sql")))
      .digest("hex");
    if (!row.finished_at || row.rolled_back_at || row.checksum !== checksum)
      fail("SQLite source migration incomplete or changed");
  }
  return names;
}

export function schemaShape(db) {
  const objects = db
    .prepare("SELECT name, type FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY name")
    .all();
  const allTracked = [...modelNames, ...reconstructibleModelNames];
  const optionalInLegacy = new Set(["EnqueueIntent", ...reconstructibleModelNames]);
  const allowed = new Set([...allTracked, "_prisma_migrations"]);
  for (const object of objects) {
    if (object.type === "table" && !allowed.has(object.name)) fail("Unknown source table");
    if (!["table", "index"].includes(object.type)) fail("Unknown source schema object");
  }
  return allTracked.map((name) => {
    if (
      optionalInLegacy.has(name) &&
      !objects.some((object) => object.name === name && object.type === "table")
    )
      return [name, [], [], []];
    if (!objects.some((object) => object.name === name && object.type === "table"))
      fail("Source model missing");
    const columns = db
      .prepare(`PRAGMA table_info("${name}")`)
      .all()
      .map(({ name: field, type, notnull, pk, dflt_value }) => [
        field,
        type.toUpperCase(),
        Number(notnull),
        Number(pk),
        dflt_value,
      ]);
    const indexes = db
      .prepare(`PRAGMA index_list("${name}")`)
      .all()
      .map(({ name: index, unique, origin, partial }) => ({
        unique: Number(unique),
        origin,
        partial: Number(partial),
        columns: db
          .prepare(`PRAGMA index_info("${index}")`)
          .all()
          .map((row) => row.name),
        keyDetails: db
          .prepare(`PRAGMA index_xinfo("${index}")`)
          .all()
          .filter((row) => Number(row.key) === 1)
          .map((row) => [row.name, Number(row.desc), row.coll]),
      }))
      .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
    const foreignKeys = db
      .prepare(`PRAGMA foreign_key_list("${name}")`)
      .all()
      .map(({ table, from, to, on_delete, on_update }) => [table, from, to, on_delete, on_update]);
    return [name, columns, indexes, foreignKeys];
  });
}

export function knownShapes() {
  const known = listLegacyMigrations();
  const applyPrefix = (count) => {
    const db = new DatabaseSync(":memory:");
    try {
      for (const name of known.slice(0, count)) {
        const sql = readFileSync(resolve(legacy, "migrations", name, "migration.sql"), "utf8");
        db.exec(sql);
      }
      return schemaShape(db);
    } finally {
      db.close();
    }
  };
  const bootstrap = new DatabaseSync(":memory:");
  try {
    bootstrap.exec(readFileSync(resolve(legacy, "init-db.sql"), "utf8"));
    return {
      bootstrap: schemaShape(bootstrap),
      migrated: applyPrefix(3),
      seriesTopic: applyPrefix(4),
      mediaValidation: applyPrefix(5),
      enqueueIntent: applyPrefix(6),
      downloadPriority: applyPrefix(10),
      runtimeIndexes: applyPrefix(11),
      tvdbEpisodeAbsoluteNumber: applyPrefix(12),
      arrCutoffTags: applyPrefix(13),
      rulesetPowerFeatures: applyPrefix(14),
      current: applyPrefix(known.length),
    };
  } finally {
    bootstrap.close();
  }
}

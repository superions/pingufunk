import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { Prisma as PgPrisma } from "../../generated/postgresql/client";
import { Prisma as SqlitePrisma } from "../../generated/sqlite/client";
import { readGeneratedDmmf } from "../../scripts/create-prisma-client.mjs";

const PG_ONLY_MODELS = new Set(["MigrationCheckpoint", "CatalogueItem", "CatalogueSyncState"]);

interface DmmfField {
  name: string;
  type: string;
  kind: string;
  isId: boolean;
  isList: boolean;
  isRequired: boolean;
  isUnique: boolean;
  default?: unknown;
  relationFromFields?: string[];
  relationToFields?: string[];
  relationOnDelete?: string;
}

interface DmmfModel {
  name: string;
  uniqueFields: string[][];
  fields: DmmfField[];
}

it("keeps generated domain contracts equal across both clients", () => {
  const pgDmmf = readGeneratedDmmf("postgresql") as { datamodel: { models: DmmfModel[] } };
  const sqliteDmmf = readGeneratedDmmf("sqlite") as { datamodel: { models: DmmfModel[] } };
  const domain = (models: DmmfModel[]) =>
    models
      .filter((model) => !PG_ONLY_MODELS.has(model.name))
      .map((model) => ({
        name: model.name,
        uniqueFields: model.uniqueFields,
        fields: model.fields.map((field) => ({
          name: field.name,
          type: field.type,
          kind: field.kind,
          isId: field.isId,
          isList: field.isList,
          isRequired: field.isRequired,
          isUnique: field.isUnique,
          default: field.default,
          relationFromFields: field.relationFromFields,
          relationToFields: field.relationToFields,
          relationOnDelete: field.relationOnDelete,
        })),
      }));
  expect(domain(sqliteDmmf.datamodel.models)).toEqual(domain(pgDmmf.datamodel.models));
  expect(sqliteDmmf.datamodel.models).toHaveLength(12);
  expect(pgDmmf.datamodel.models).toHaveLength(15);
  expect(Object.keys(SqlitePrisma.ModelName).sort()).toEqual(
    sqliteDmmf.datamodel.models.map((m) => m.name).sort()
  );
  expect(Object.keys(PgPrisma.ModelName).sort()).toEqual(
    pgDmmf.datamodel.models.map((m) => m.name).sort()
  );
});

function modelNames(schema: string): string[] {
  return Array.from(schema.matchAll(/^model\s+(\w+)\s+\{/gm), (match) => match[1]);
}

describe("PostgreSQL schema lineage", () => {
  it("keeps shared models and a PostgreSQL-only checkpoint in native migrations", () => {
    const root = process.cwd();
    const schema = readFileSync(path.join(root, "prisma", "schema.prisma"), "utf-8");
    const migrationDir = path.join(root, "prisma/migrations");
    const allMigrationsSql = readdirSync(migrationDir)
      .filter((entry) => /^\d{14}_/.test(entry))
      .sort()
      .map((entry) => readFileSync(path.join(migrationDir, entry, "migration.sql"), "utf8"))
      .join("\n");
    const lock = readFileSync(path.join(migrationDir, "migration_lock.toml"), "utf8");
    const legacy = readFileSync(
      path.join(root, "prisma/legacy/sqlite/migrations/migration_lock.toml"),
      "utf8"
    );

    expect(schema).toContain('provider = "postgresql"');
    expect(lock).toContain('provider = "postgresql"');
    expect(legacy).toContain('provider = "sqlite"');
    expect(modelNames(schema)).toHaveLength(15);
    for (const model of modelNames(schema)) {
      expect(allMigrationsSql).toContain(`CREATE TABLE "${model}"`);
    }
    expect(allMigrationsSql).not.toContain("sqlite_sequence");
  });
});

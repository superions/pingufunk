import { createPostgresqlClient, readGeneratedDmmf } from "./create-prisma-client.mjs";
import { readdirSync, readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/** Check the executed chain, including checksums and failed extra attempts. */
export async function validatePostgresqlLedger(prisma) {
  const migrationRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../prisma/migrations");
  const expected = readdirSync(migrationRoot)
    .filter((entry) => /^\d{14}_/.test(entry))
    .sort();
  if (expected.length === 0) throw new Error("No migration history");
  const rows = await prisma.$queryRaw`
    SELECT migration_name, checksum, finished_at, rolled_back_at
    FROM "_prisma_migrations"
  `;
  const applied = rows
    .filter((row) => row.finished_at && !row.rolled_back_at)
    .map((row) => row.migration_name)
    .sort();
  if (
    rows.some((row) => !row.finished_at && !row.rolled_back_at) ||
    JSON.stringify(applied) !== JSON.stringify(expected)
  ) {
    throw new Error("Schema migration not applied");
  }
  for (const row of rows) {
    if (!expected.includes(row.migration_name)) throw new Error("Unknown schema migration");
    const checksum = createHash("sha256")
      .update(readFileSync(resolve(migrationRoot, row.migration_name, "migration.sql")))
      .digest("hex");
    if (row.checksum !== checksum) throw new Error("Schema migration checksum changed");
  }
  return expected;
}

/** Read-only catalog validation; a correct ledger alone does not exclude drift. */
export async function validatePostgresqlStructure(pg) {
  const dmmf = readGeneratedDmmf("postgresql");
  const models = dmmf.datamodel.models;
  const tables = await pg.$queryRaw`
    SELECT c.relname AS name, c.relkind::text AS kind, c.relrowsecurity AS rls,
      EXISTS(SELECT 1 FROM pg_trigger t WHERE t.tgrelid=c.oid AND NOT t.tgisinternal) AS triggers,
      EXISTS(SELECT 1 FROM pg_rewrite r WHERE r.ev_class=c.oid) AS rules
    FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
    WHERE n.nspname=current_schema() AND c.relkind IN ('r','p','v','m','f')
      AND c.relname <> '_prisma_migrations'
  `;
  const names = (values) => values.map((value) => value.name).sort();
  if (
    JSON.stringify(names(tables)) !== JSON.stringify(names(models)) ||
    tables.some((table) => table.kind !== "r" || table.rls || table.triggers || table.rules)
  )
    throw new Error("PostgreSQL relation drift");
  const sequences = await pg.$queryRaw`
    SELECT tbl.relname AS table_name, att.attname AS column_name,
      tns.nspname=current_schema() AS local_owner
    FROM pg_class seq JOIN pg_namespace sns ON sns.oid=seq.relnamespace
    LEFT JOIN pg_depend dep ON dep.classid='pg_class'::regclass AND dep.objid=seq.oid
      AND dep.refclassid='pg_class'::regclass AND dep.deptype IN ('a','i') AND dep.refobjsubid>0
    LEFT JOIN pg_class tbl ON tbl.oid=dep.refobjid
    LEFT JOIN pg_namespace tns ON tns.oid=tbl.relnamespace
    LEFT JOIN pg_attribute att ON att.attrelid=tbl.oid AND att.attnum=dep.refobjsubid
    WHERE sns.nspname=current_schema() AND seq.relkind='S'
  `;
  const expectedSequences = models.flatMap((model) =>
    model.fields
      .filter((field) => field.default?.name === "autoincrement")
      .map((field) => ({ table_name: model.name, column_name: field.name, local_owner: true }))
  );
  const sequenceKey = (items) => items.map((item) => JSON.stringify(item)).sort();
  if (JSON.stringify(sequenceKey(sequences)) !== JSON.stringify(sequenceKey(expectedSequences)))
    throw new Error("PostgreSQL sequence ownership drift");
  const columns = await pg.$queryRaw`
    SELECT c.relname AS table_name, a.attname AS name, format_type(a.atttypid,a.atttypmod) AS type,
      a.attnotnull AS required, pg_get_expr(d.adbin,d.adrelid) AS default_value,
      EXISTS(SELECT 1 FROM pg_depend dep WHERE dep.classid='pg_attrdef'::regclass
        AND dep.objid=d.oid AND dep.refobjid=pg_get_serial_sequence(
          quote_ident(n.nspname)||'.'||quote_ident(c.relname),a.attname)::regclass) AS owned_default
    FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
    JOIN pg_attribute a ON a.attrelid=c.oid AND a.attnum>0 AND NOT a.attisdropped
    LEFT JOIN pg_attrdef d ON d.adrelid=c.oid AND d.adnum=a.attnum
    WHERE n.nspname=current_schema() AND c.relkind='r' AND c.relname <> '_prisma_migrations'
  `;
  const types = {
    Int: "integer",
    BigInt: "bigint",
    String: "text",
    Boolean: "boolean",
    DateTime: "timestamp(3) with time zone",
  };
  for (const model of models) {
    const fields = model.fields.filter((field) => field.kind === "scalar");
    const actual = columns.filter((column) => column.table_name === model.name);
    if (JSON.stringify(names(actual)) !== JSON.stringify(names(fields)))
      throw new Error("PostgreSQL column drift");
    for (const field of fields) {
      const column = actual.find((item) => item.name === field.name);
      if (
        !types[field.type] ||
        column.type !== types[field.type] ||
        column.required !== field.isRequired
      )
        throw new Error("PostgreSQL field type or nullability drift");
      const value = field.default;
      let expected = null;
      if (typeof value === "string") expected = value;
      else if (typeof value === "number") expected = String(value);
      else if (typeof value === "boolean") expected = value ? "true" : "false";
      else if (value?.name === "now") expected = "CURRENT_TIMESTAMP";
      else if (value?.name === "autoincrement") {
        if (!column.owned_default || !column.default_value?.startsWith("nextval("))
          throw new Error("PostgreSQL sequence default drift");
        continue;
      } else if (value && !["cuid", "uuid"].includes(value.name)) {
        throw new Error("Unreviewed PostgreSQL default contract");
      }
      let actualDefault =
        (typeof value === "number" || field.type === "BigInt") && column.default_value
          ? column.default_value.replace(/::bigint$/, "").replace(/^'(\d+)'$/, "$1")
          : column.default_value;
      if (typeof value === "string" && field.type === "String") {
        const literal = /^(E)?'((?:[^']|'')*)'::text$/.exec(actualDefault ?? "");
        if (!literal) throw new Error(`PostgreSQL default drift in ${model.name}.${field.name}`);
        actualDefault = literal[2].replaceAll("''", "'");
        if (literal[1]) {
          const escapes = {
            "\\": "\\",
            "'": "'",
            b: "\b",
            n: "\n",
            r: "\r",
            t: "\t",
            f: "\f",
            v: "\v",
          };
          actualDefault = actualDefault.replace(/\\([\\'bnrtfv])/g, (_, char) => escapes[char]);
        }
      }
      if (actualDefault !== expected)
        throw new Error(`PostgreSQL default drift in ${model.name}.${field.name}`);
    }
  }
  const indexes = await pg.$queryRaw`
    SELECT c.relname AS table_name, ic.relname AS index_name, am.amname AS access_method,
      i.indisunique AS unique, i.indisprimary AS primary,
      (NOT i.indisvalid OR NOT i.indisready) AS invalid,
      (i.indpred IS NOT NULL) AS is_partial,
      pg_get_expr(i.indpred, i.indrelid) AS partial_predicate,
      (i.indexprs IS NOT NULL) AS is_expression,
      pg_get_indexdef(i.indexrelid) AS index_def,
      ARRAY(SELECT a.attname::text FROM unnest(i.indkey) WITH ORDINALITY k(num,ord)
        JOIN pg_attribute a ON a.attrelid=c.oid AND a.attnum=k.num ORDER BY k.ord) AS columns
    FROM pg_index i JOIN pg_class c ON c.oid=i.indrelid
    JOIN pg_class ic ON ic.oid=i.indexrelid
    JOIN pg_am am ON am.oid=ic.relam
    JOIN pg_namespace n ON n.oid=c.relnamespace
    WHERE n.nspname=current_schema() AND c.relname <> '_prisma_migrations'
  `;
  const normalizePredicate = (raw) => {
    if (typeof raw !== "string") return null;
    const trimmed = raw.trim();
    return trimmed.startsWith("(") && trimmed.endsWith(")") ? trimmed.slice(1, -1).trim() : trimmed;
  };
  const declaredExpressionIndexes = [
    {
      table_name: "CatalogueItem",
      index_name: "CatalogueItem_fts_idx",
      access_method: "gin",
      requiredSubstrings: [
        "to_tsvector('simple'::regconfig,",
        "pingufunk_fold_search(",
        "COALESCE(title,",
        "COALESCE(topic,",
        "COALESCE(channel,",
      ],
      partialPredicate: null,
    },
    {
      table_name: "CatalogueItem",
      index_name: "CatalogueItem_urlVideoHd_md5_idx",
      access_method: "btree",
      requiredSubstrings: ['md5("urlVideoHd")'],
      partialPredicate: "\"urlVideoHd\" <> ''::text",
    },
    {
      table_name: "CatalogueItem",
      index_name: "CatalogueItem_urlVideo_md5_idx",
      access_method: "btree",
      requiredSubstrings: ['md5("urlVideo")'],
      partialPredicate: "\"urlVideo\" <> ''::text",
    },
    {
      table_name: "CatalogueItem",
      index_name: "CatalogueItem_urlVideoLow_md5_idx",
      access_method: "btree",
      requiredSubstrings: ['md5("urlVideoLow")'],
      partialPredicate: "\"urlVideoLow\" <> ''::text",
    },
  ];
  const expectedIndexes = [];
  for (const model of models) {
    const pk = model.fields.filter((field) => field.isId).map((field) => field.name);
    if (pk.length)
      expectedIndexes.push({ table_name: model.name, unique: true, primary: true, columns: pk });
    for (const fields of model.uniqueFields)
      expectedIndexes.push({
        table_name: model.name,
        unique: true,
        primary: false,
        columns: fields,
      });
    for (const field of model.fields.filter((field) => field.isUnique))
      expectedIndexes.push({
        table_name: model.name,
        unique: true,
        primary: false,
        columns: [field.name],
      });
  }
  for (const index of (dmmf.datamodel.indexes ?? []).filter((item) => item.type === "normal")) {
    expectedIndexes.push({
      table_name: index.model,
      unique: false,
      primary: false,
      columns: index.fields.map((field) => field.name),
    });
  }
  const canonical = (items) =>
    items
      .map((item) =>
        JSON.stringify({
          table_name: item.table_name,
          unique: item.unique,
          primary: item.primary,
          columns: item.columns,
        })
      )
      .sort();
  if (indexes.some((index) => index.invalid)) throw new Error("PostgreSQL index drift");
  const expressionIndexes = indexes.filter((index) => index.is_expression);
  const regularIndexes = indexes.filter((index) => !index.is_expression);
  // Any undeclared partial index on a regular (non-expression) index fails closed.
  if (regularIndexes.some((index) => index.is_partial)) throw new Error("PostgreSQL index drift");
  const matchedExpressionIndexes = expressionIndexes.filter((index) =>
    declaredExpressionIndexes.some((declared) => {
      const predicateMatches =
        declared.partialPredicate === null
          ? !index.is_partial
          : index.is_partial &&
            normalizePredicate(index.partial_predicate) === declared.partialPredicate;
      return (
        declared.table_name === index.table_name &&
        declared.index_name === index.index_name &&
        declared.access_method === index.access_method &&
        !index.unique &&
        !index.primary &&
        predicateMatches &&
        typeof index.index_def === "string" &&
        declared.requiredSubstrings.every((substring) => index.index_def.includes(substring))
      );
    })
  );
  if (
    expressionIndexes.length !== declaredExpressionIndexes.length ||
    matchedExpressionIndexes.length !== declaredExpressionIndexes.length ||
    JSON.stringify(canonical(regularIndexes)) !== JSON.stringify(canonical(expectedIndexes))
  )
    throw new Error("PostgreSQL index drift");
  const foldFunctions = await pg.$queryRaw`
    SELECT p.proname AS name,
      pg_catalog.oidvectortypes(p.proargtypes) AS arg_types,
      pg_catalog.format_type(p.prorettype, NULL) AS return_type,
      p.provolatile::text AS volatility,
      p.proisstrict AS is_strict,
      p.proparallel::text AS parallel_safety
    FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = current_schema() AND p.proname = 'pingufunk_fold_search'
  `;
  if (
    foldFunctions.length !== 1 ||
    foldFunctions[0].arg_types !== "text" ||
    foldFunctions[0].return_type !== "text" ||
    foldFunctions[0].volatility !== "i" ||
    foldFunctions[0].is_strict !== true ||
    foldFunctions[0].parallel_safety !== "s"
  )
    throw new Error("PostgreSQL function drift");
  // PostgreSQL 18 also catalogs NOT NULL constraints. Validated entries are
  // already checked via attnotnull above; unvalidated ones still fail closed.
  const constraints = await pg.$queryRaw`
    SELECT c.relname AS table_name, con.contype::text AS kind,
      con.confdeltype::text AS on_delete, con.confupdtype::text AS on_update,
      ref.relname AS reference, rn.nspname=current_schema() AS local_reference,
      ARRAY(SELECT a.attname::text FROM unnest(con.conkey) WITH ORDINALITY k(num,ord)
        JOIN pg_attribute a ON a.attrelid=c.oid AND a.attnum=k.num ORDER BY k.ord) AS columns,
      ARRAY(SELECT a.attname::text FROM unnest(con.confkey) WITH ORDINALITY k(num,ord)
        JOIN pg_attribute a ON a.attrelid=ref.oid AND a.attnum=k.num ORDER BY k.ord) AS reference_columns
    FROM pg_constraint con JOIN pg_class c ON c.oid=con.conrelid
    JOIN pg_namespace n ON n.oid=c.relnamespace
    LEFT JOIN pg_class ref ON ref.oid=con.confrelid LEFT JOIN pg_namespace rn ON rn.oid=ref.relnamespace
    WHERE n.nspname=current_schema() AND c.relname <> '_prisma_migrations' AND con.contype <> 'p'
      AND NOT (con.contype='n' AND con.convalidated)
  `;
  const expectedRelations = models.flatMap((model) =>
    model.fields
      .filter((field) => field.relationFromFields?.length)
      .map((field) => ({
        table_name: model.name,
        kind: "f",
        on_delete: "c",
        on_update: "c",
        reference: field.type,
        local_reference: true,
        columns: field.relationFromFields,
        reference_columns: field.relationToFields,
      }))
  );
  const relationKey = (items) => items.map((item) => JSON.stringify(item)).sort();
  if (JSON.stringify(relationKey(constraints)) !== JSON.stringify(relationKey(expectedRelations)))
    throw new Error("PostgreSQL relation constraint drift");
}

export async function checkPostgresqlSchema() {
  const prisma = createPostgresqlClient();
  try {
    await validatePostgresqlLedger(prisma);
    await validatePostgresqlStructure(prisma);
    await prisma.config.count();
    await prisma.migrationCheckpoint.count();
  } finally {
    await prisma.$disconnect();
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    await checkPostgresqlSchema();
    console.log("PostgreSQL schema ready");
  } catch {
    console.error("PostgreSQL schema unavailable or incompatible");
    process.exitCode = 1;
  }
}

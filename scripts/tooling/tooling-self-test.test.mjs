import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { buildPostgresqlAdapterConfig, normalizeSqliteFileUrl } from "../create-prisma-client.mjs";
import { runWithProcessTreeTimeout } from "../test/process-tree-runner.mjs";
import {
  createVitestDiagnosticContract,
  VitestDiagnosticUsageError,
} from "../test/vitest-diagnostic-contract.mjs";
import { checkLegacyTooling } from "./forbid-legacy-tooling.mjs";
import { parseYarnLockVersions, runPreflight } from "./preflight.mjs";
import { verifyDocsContracts } from "./verify-docs-contracts.mjs";

function isPidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code !== "ESRCH";
  }
}

test("process-tree-runner terminates a hanging child and its SIGTERM-ignoring grandchild", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pf-proc-tree-"));
  const pidFile = join(dir, "grandchild.pid");
  const childScript = `
    const { spawn } = require("node:child_process");
    const { writeFileSync } = require("node:fs");
    process.on("SIGTERM", () => {});
    const grandchild = spawn(process.execPath, [
      "-e",
      'process.on("SIGTERM", () => {}); setInterval(() => {}, 1000);'
    ], { stdio: "ignore" });
    writeFileSync(${JSON.stringify(pidFile)}, String(grandchild.pid));
    setInterval(() => {}, 1000);
  `;

  try {
    const result = await runWithProcessTreeTimeout(process.execPath, ["-e", childScript], {
      timeoutMs: 350,
      killGraceMs: 200,
      stdio: "ignore",
    });

    assert.equal(result.timedOut, true);
    assert.equal(result.status, 124);

    const grandchildPid = Number(readFileSync(pidFile, "utf8").trim());
    assert.ok(Number.isInteger(grandchildPid) && grandchildPid > 0);
    assert.equal(isPidAlive(result.pid), false, "Direct child must be terminated");
    assert.equal(
      isPidAlive(grandchildPid),
      false,
      "Grandchild in process group must be terminated"
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

function createSyntheticRepo({
  nextInstalled = "16.4.5",
  nextLocked = "16.4.5",
  prisma7 = false,
  staleClient = false,
  missingSqliteClient = false,
  missingPrisma7Dmmf = false,
  missingGeneratedPackageJson = false,
} = {}) {
  const root = mkdtempSync(join(tmpdir(), "pf-preflight-"));
  mkdirSync(join(root, "node_modules/next"), { recursive: true });
  mkdirSync(join(root, "prisma/legacy/sqlite"), { recursive: true });

  writeFileSync(
    join(root, "package.json"),
    JSON.stringify({
      name: "synthetic",
      packageManager: "yarn@4.19.0",
      dependencies: { next: "16.4.5" },
    })
  );
  writeFileSync(
    join(root, "yarn.lock"),
    `"next@npm:16.4.5":\n  version: ${nextLocked}\n  resolution: "next@npm:${nextLocked}"\n`
  );
  writeFileSync(
    join(root, "node_modules/next/package.json"),
    JSON.stringify({ name: "next", version: nextInstalled })
  );

  const pgSchemaPath = join(root, "prisma/schema.prisma");
  const sqliteSchemaPath = join(root, "prisma/legacy/sqlite/schema.prisma");
  writeFileSync(
    pgSchemaPath,
    prisma7
      ? 'generator client {\n  provider = "prisma-client"\n  output = "../generated/postgresql"\n}\n'
      : 'generator client {\n  provider = "prisma-client-js"\n}\n'
  );
  writeFileSync(
    sqliteSchemaPath,
    prisma7
      ? 'generator client {\n  provider = "prisma-client"\n  output = "../../../generated/sqlite"\n}\n'
      : 'generator client {\n  provider = "prisma-client-js"\n  output = "../../../generated/sqlite"\n}\n'
  );

  const pgClientPath = prisma7
    ? join(root, "generated/postgresql/client.ts")
    : join(root, "node_modules/.prisma/client/index.js");
  const sqliteClientPath = prisma7
    ? join(root, "generated/sqlite/client.ts")
    : join(root, "generated/sqlite/index.js");

  mkdirSync(join(pgClientPath, ".."), { recursive: true });
  writeFileSync(pgClientPath, "export {};\n");
  if (!missingSqliteClient) {
    mkdirSync(join(sqliteClientPath, ".."), { recursive: true });
    writeFileSync(sqliteClientPath, "export {};\n");
  }
  if (prisma7) {
    if (!missingPrisma7Dmmf) {
      writeFileSync(join(root, "generated/postgresql/dmmf.json"), '{"datamodel":{"models":[]}}\n');
      if (!missingSqliteClient) {
        writeFileSync(join(root, "generated/sqlite/dmmf.json"), '{"datamodel":{"models":[]}}\n');
      }
    }
    if (!missingGeneratedPackageJson) {
      writeFileSync(join(root, "generated/package.json"), '{"type":"module"}\n');
    }
  }

  if (staleClient) {
    const older = new Date(Date.now() - 60_000);
    const newer = new Date(Date.now() + 5_000);
    utimesSync(pgClientPath, older, older);
    utimesSync(pgSchemaPath, newer, newer);
  }

  return root;
}

test("preflight passes on aligned Node 26 repo and detects lockfile, client, DMMF and Node drift", () => {
  const healthy = createSyntheticRepo();
  const lockDrift = createSyntheticRepo({ nextInstalled: "16.4.3", nextLocked: "16.4.5" });
  const stale = createSyntheticRepo({ staleClient: true });
  const missingSqlite = createSyntheticRepo({ missingSqliteClient: true });
  const prisma7Healthy = createSyntheticRepo({ prisma7: true });
  const prisma7MissingDmmf = createSyntheticRepo({ prisma7: true, missingPrisma7Dmmf: true });
  const prisma7MissingPkg = createSyntheticRepo({
    prisma7: true,
    missingGeneratedPackageJson: true,
  });

  try {
    assert.equal(runPreflight({ repoRoot: healthy, nodeVersion: "26.14.0", env: {} }).ok, true);
    assert.equal(
      runPreflight({ repoRoot: prisma7Healthy, nodeVersion: "26.14.0", env: {} }).ok,
      true
    );

    const missingDmmfResult = runPreflight({
      repoRoot: prisma7MissingDmmf,
      nodeVersion: "26.14.0",
      env: {},
    });
    assert.equal(missingDmmfResult.ok, false);
    assert.match(missingDmmfResult.errors.join("\n"), /Missing generated PostgreSQL Prisma 7 DMMF/);

    const missingPkgResult = runPreflight({
      repoRoot: prisma7MissingPkg,
      nodeVersion: "26.14.0",
      env: {},
    });
    assert.equal(missingPkgResult.ok, false);
    assert.match(
      missingPkgResult.errors.join("\n"),
      /Missing generated generated ESM package marker/
    );

    const driftResult = runPreflight({ repoRoot: lockDrift, nodeVersion: "26.14.0", env: {} });
    assert.equal(driftResult.ok, false);
    assert.match(driftResult.errors.join("\n"), /Lockfile\/node_modules drift.*16\.4\.5.*16\.4\.3/);

    const staleResult = runPreflight({ repoRoot: stale, nodeVersion: "26.14.0", env: {} });
    assert.equal(staleResult.ok, false);
    assert.match(staleResult.errors.join("\n"), /Stale generated PostgreSQL Prisma client/);

    const missingResult = runPreflight({
      repoRoot: missingSqlite,
      nodeVersion: "26.14.0",
      env: {},
    });
    assert.equal(missingResult.ok, false);
    assert.match(missingResult.errors.join("\n"), /Missing generated SQLite Prisma client/);

    const wrongNode = runPreflight({ repoRoot: healthy, nodeVersion: "24.13.0", env: {} });
    assert.equal(wrongNode.ok, false);
    assert.match(wrongNode.errors.join("\n"), /Node\.js 26\.x required/);

    const overriddenNode = runPreflight({
      repoRoot: healthy,
      nodeVersion: "24.13.0",
      env: { PINGUFUNK_IGNORE_NODE_VERSION: "1" },
    });
    assert.equal(overriddenNode.ok, true);
  } finally {
    for (const dir of [
      healthy,
      lockDrift,
      stale,
      missingSqlite,
      prisma7Healthy,
      prisma7MissingDmmf,
      prisma7MissingPkg,
    ]) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

test("parseYarnLockVersions parses multi-descriptor headers and forbid-legacy-tooling passes on repo", () => {
  const parsed = parseYarnLockVersions(`"zod@npm:4.6.6, zod@npm:^4.0.0":\n  version: 4.6.6\n`);
  assert.equal(parsed.get("zod@npm:4.6.6"), "4.6.6");
  assert.equal(parsed.get("zod@npm:^4.0.0"), "4.6.6");
  assert.equal(checkLegacyTooling().ok, true);
});

test("create-prisma-client builds bounded PG/SQLite adapter configs without leaking secrets", () => {
  const pg = buildPostgresqlAdapterConfig(
    "postgresql://user:super-secret-pass@db.internal:5432/pingufunk?schema=custom_schema&connection_limit=8&connect_timeout=3&pool_timeout=7&socket_timeout=15&sslmode=require"
  );
  assert.equal(pg.poolConfig.max, 8);
  assert.equal(pg.poolConfig.connectionTimeoutMillis, 3000);
  assert.equal(pg.poolConfig.query_timeout, 15000);
  assert.equal(pg.poolConfig.options, "-c search_path=custom_schema");
  assert.deepEqual(pg.adapterOptions, { schema: "custom_schema" });
  const driverUrl = new URL(pg.poolConfig.connectionString);
  assert.equal(driverUrl.searchParams.has("schema"), false);
  assert.equal(driverUrl.searchParams.has("connection_limit"), false);
  assert.equal(driverUrl.searchParams.get("sslmode"), "require");
  assert.equal(driverUrl.searchParams.get("uselibpqcompat"), "true");

  const strictTls = buildPostgresqlAdapterConfig(
    "postgresql://user:secret@db.internal:5432/pingufunk?sslmode=verify-full"
  );
  assert.equal(
    new URL(strictTls.poolConfig.connectionString).searchParams.has("uselibpqcompat"),
    false
  );

  for (const badUrl of [
    "postgresql://user:leak-token-123@db.internal:5432/pingufunk?schema=public;DROP",
    "postgresql://user:leak-token-123@db.internal:5432/pingufunk?connection_limit=999",
    "not-a-url-leak-token-123",
  ]) {
    assert.throws(
      () => buildPostgresqlAdapterConfig(badUrl),
      (error) => {
        assert.equal(String(error.message).includes("leak-token-123"), false);
        assert.equal(String(error.message).includes("db.internal"), false);
        return true;
      }
    );
  }

  assert.match(
    normalizeSqliteFileUrl("file:/tmp/sample.sqlite?connection_limit=1"),
    /^file:\/tmp\/sample\.sqlite$/
  );
  for (const badSqlite of [
    "file::memory:",
    "",
    "file://remote/db.sqlite",
    "file:/tmp/a\nb.sqlite",
  ]) {
    assert.throws(() => normalizeSqliteFileUrl(badSqlite), /Invalid SQLite database configuration/);
  }
});

test("vitest-diagnostic-contract handles flag ordering and non-scoping value flags", () => {
  const beforeRun = createVitestDiagnosticContract(["--project", "unit-shared", "--run"]);
  assert.equal(beforeRun.boundedRun, true);
  assert.ok(beforeRun.args.includes("--maxWorkers=8"));

  for (const unscoped of [
    ["run"],
    ["--run"],
    ["run", "--exclude", "tests/integration/foo.test.ts"],
    ["run", "--coverage.reporter", "text"],
    ["run", "--reporter", "verbose"],
  ]) {
    assert.throws(
      () => createVitestDiagnosticContract(unscoped),
      VitestDiagnosticUsageError,
      `Expected unscoped invocation to fail: ${unscoped.join(" ")}`
    );
  }
});

test("verify-docs-contracts passes on real repo and catches undocumented settings, dead compose envs, missing routes, and broken links", () => {
  const realResult = verifyDocsContracts();
  assert.equal(
    realResult.ok,
    true,
    `Real repository must satisfy docs.guard: ${realResult.errors.join("; ")}`
  );
  assert.ok(realResult.settingsChecked >= 43);
  assert.ok(realResult.routesChecked >= 32);

  function createDocsFixture(overrides = {}) {
    const root = mkdtempSync(join(tmpdir(), "pf-docs-guard-"));
    mkdirSync(join(root, "src/lib"), { recursive: true });
    mkdirSync(join(root, "src/app/api/health"), { recursive: true });
    mkdirSync(join(root, "docs/operations"), { recursive: true });
    mkdirSync(join(root, "docs/development"), { recursive: true });

    writeFileSync(
      join(root, "src/lib/settings-schema.ts"),
      overrides.schema ??
        'export const SETTING_DEFINITIONS = {\n  "download.path": { kind: "path", defaultValue: "/downloads" },\n} as const;\n'
    );
    writeFileSync(
      join(root, "src/lib/settings-redaction.ts"),
      'export const CREDENTIAL_ENV = {\n  "api.pingufunk.key": "PINGUFUNK_API_KEY",\n} as const;\n'
    );
    writeFileSync(
      join(root, "src/lib/env.ts"),
      'export const SERVER_SECRET_ENVS = ["PINGUFUNK_API_KEY"] as const;\nexport const RUNTIME_ENV_SPEC = [{ name: "LOG_LEVEL" }] as const;\n'
    );
    writeFileSync(join(root, "src/app/api/health/route.ts"), "export async function GET() {}\n");
    writeFileSync(
      join(root, "docs/operations/configuration.md"),
      overrides.configDoc ??
        "`download.path` `LOG_LEVEL` `PINGUFUNK_API_KEY` `PINGUFUNK_API_KEY_FILE`\n"
    );
    writeFileSync(
      join(root, ".env.example"),
      overrides.envExample ?? "LOG_LEVEL=info\nPINGUFUNK_API_KEY=\nPINGUFUNK_API_KEY_FILE=\n"
    );
    writeFileSync(
      join(root, "docs/development/api-reference.md"),
      overrides.apiRef ?? "| `/api/health` | GET |\n"
    );
    writeFileSync(
      join(root, "docker-compose.yml"),
      overrides.compose ??
        "services:\n  pingufunk:\n    environment:\n      - TZ=Europe/Berlin\n      - LOG_LEVEL=info\n"
    );
    writeFileSync(
      join(root, "README.md"),
      overrides.readme ?? "[Config](docs/operations/configuration.md)\n"
    );
    return root;
  }

  const dirs = [];
  try {
    const okRoot = createDocsFixture();
    dirs.push(okRoot);
    assert.equal(verifyDocsContracts({ repoRoot: okRoot }).ok, true);

    const missingSetting = createDocsFixture({
      configDoc: "`LOG_LEVEL` `PINGUFUNK_API_KEY` `PINGUFUNK_API_KEY_FILE`\n",
    });
    dirs.push(missingSetting);
    const rSetting = verifyDocsContracts({ repoRoot: missingSetting });
    assert.equal(rSetting.ok, false);
    assert.ok(rSetting.errors.some((e) => e.includes('Undocumented setting "download.path"')));

    const deadComposeEnv = createDocsFixture({
      compose: "services:\n  pingufunk:\n    environment:\n      - TVDB_API_KEY=dead\n",
    });
    dirs.push(deadComposeEnv);
    const rCompose = verifyDocsContracts({ repoRoot: deadComposeEnv });
    assert.equal(rCompose.ok, false);
    assert.ok(rCompose.errors.some((e) => e.includes('Unknown or dead env var "TVDB_API_KEY"')));

    const missingRoute = createDocsFixture({ apiRef: "# API\n" });
    dirs.push(missingRoute);
    const rRoute = verifyDocsContracts({ repoRoot: missingRoute });
    assert.equal(rRoute.ok, false);
    assert.ok(rRoute.errors.some((e) => e.includes('Undocumented API route "/api/health"')));

    const brokenLink = createDocsFixture({ readme: "[Dead](docs/does-not-exist.md)\n" });
    dirs.push(brokenLink);
    const rLink = verifyDocsContracts({ repoRoot: brokenLink });
    assert.equal(rLink.ok, false);
    assert.ok(rLink.errors.some((e) => e.includes("Broken relative link in README.md")));

    // Dynamic setting prefixes (e.g. inventory.*, system.*) catch stale documented keys
    const staleDynamicPrefix = createDocsFixture({
      schema:
        'export const SETTING_DEFINITIONS = {\n  "download.path": { kind: "path", defaultValue: "/downloads" },\n  "inventory.syncIntervalMinutes": { kind: "integer", defaultValue: "15" },\n  "system.setupComplete": { kind: "boolean", defaultValue: "false" },\n} as const;\n',
      configDoc:
        "`download.path` `inventory.syncIntervalMinutes` `system.setupComplete` `system.removedFlag` `LOG_LEVEL` `PINGUFUNK_API_KEY` `PINGUFUNK_API_KEY_FILE`\n",
    });
    dirs.push(staleDynamicPrefix);
    const rDynamic = verifyDocsContracts({ repoRoot: staleDynamicPrefix });
    assert.equal(rDynamic.ok, false);
    assert.ok(
      rDynamic.errors.some((e) => e.includes('Stale or unknown setting "system.removedFlag"'))
    );

    // Stale non-PINGUFUNK_* env var in .env.example and configuration.md table
    const staleEnv = createDocsFixture({
      envExample:
        "LOG_LEVEL=info\nPINGUFUNK_API_KEY=\nPINGUFUNK_API_KEY_FILE=\n# OLD_LEGACY_VAR=1\n",
      configDoc:
        "| Variable | Standard |\n| --- | --- |\n| `LOG_LEVEL` | info |\n| `STALE_TABLE_VAR` | 1 |\n`download.path` `PINGUFUNK_API_KEY` `PINGUFUNK_API_KEY_FILE`\n",
    });
    dirs.push(staleEnv);
    const rStaleEnv = verifyDocsContracts({ repoRoot: staleEnv });
    assert.equal(rStaleEnv.ok, false);
    assert.ok(
      rStaleEnv.errors.some((e) => e.includes('Stale or unknown env var "OLD_LEGACY_VAR"'))
    );
    assert.ok(
      rStaleEnv.errors.some((e) => e.includes('Stale or unknown env var "STALE_TABLE_VAR"'))
    );

    // Compose YAML edge cases: inline comment on environment:, same-indent list, quoted item, pass-through + comment
    const trickyCompose = createDocsFixture({
      compose:
        'services:\n  pingufunk:\n    environment: # inline comment\n    - "DEAD_QUOTED=1"\n    - DEAD_PASSTHROUGH # trailing comment\n',
    });
    dirs.push(trickyCompose);
    const rTrickyCompose = verifyDocsContracts({ repoRoot: trickyCompose });
    assert.equal(rTrickyCompose.ok, false);
    assert.ok(
      rTrickyCompose.errors.some((e) => e.includes('Unknown or dead env var "DEAD_QUOTED"'))
    );
    assert.ok(
      rTrickyCompose.errors.some((e) => e.includes('Unknown or dead env var "DEAD_PASSTHROUGH"'))
    );

    // Query-string stale API route and HTTP method mismatch
    const badApiRef = createDocsFixture({
      apiRef: "| `/api/health` | `POST` |\nMention of `GET /api/ghost?x=1`.\n",
    });
    dirs.push(badApiRef);
    const rBadApi = verifyDocsContracts({ repoRoot: badApiRef });
    assert.equal(rBadApi.ok, false);
    assert.ok(rBadApi.errors.some((e) => e.includes('HTTP method mismatch for "/api/health"')));
    assert.ok(rBadApi.errors.some((e) => e.includes('Stale or unknown API route "/api/ghost"')));

    // Fail-closed when schema extraction returns 0 keys
    const emptySchema = createDocsFixture({ schema: "export const OTHER = {};\n" });
    dirs.push(emptySchema);
    const rEmpty = verifyDocsContracts({ repoRoot: emptySchema });
    assert.equal(rEmpty.ok, false);
    assert.ok(rEmpty.errors.some((e) => e.includes("Failed to extract SETTING_DEFINITIONS")));
  } finally {
    for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
  }
});

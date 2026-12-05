import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { runWithProcessTreeTimeout } from "../test/process-tree-runner.mjs";
import { checkLegacyTooling } from "./forbid-legacy-tooling.mjs";
import { parseYarnLockVersions, runPreflight } from "./preflight.mjs";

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

  if (staleClient) {
    const older = new Date(Date.now() - 60_000);
    const newer = new Date(Date.now() + 5_000);
    utimesSync(pgClientPath, older, older);
    utimesSync(pgSchemaPath, newer, newer);
  }

  return root;
}

test("preflight passes on aligned Node 26 repo and detects lockfile, client, and Node drift", () => {
  const healthy = createSyntheticRepo();
  const lockDrift = createSyntheticRepo({ nextInstalled: "16.4.3", nextLocked: "16.4.5" });
  const stale = createSyntheticRepo({ staleClient: true });
  const missingSqlite = createSyntheticRepo({ missingSqliteClient: true });
  const prisma7Healthy = createSyntheticRepo({ prisma7: true });

  try {
    assert.equal(runPreflight({ repoRoot: healthy, nodeVersion: "26.14.0", env: {} }).ok, true);
    assert.equal(
      runPreflight({ repoRoot: prisma7Healthy, nodeVersion: "26.14.0", env: {} }).ok,
      true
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
    for (const dir of [healthy, lockDrift, stale, missingSqlite, prisma7Healthy]) {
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

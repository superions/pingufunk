#!/usr/bin/env node
// Self-check for the Pingufunk test matrix, scheduler, exit-code precedence,
// doc-only boundary, subsumption, Vitest scope guard, and process-group cleanup.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import process from "node:process";

import { loadTestMatrix } from "./matrix-loader.mjs";
import { selectSuites, validateMatrix } from "./matrix-engine.mjs";
import { classifyBlockingResult, suiteExitCode } from "./matrix-result-policy.mjs";
import { executePlannedSuites, planExecutionPhases } from "./matrix-scheduler.mjs";
import { runWithProcessTreeTimeout } from "./process-tree-runner.mjs";
import { evaluateRuntimeBudget } from "./runtime-budget.mjs";
import {
  createVitestDiagnosticContract,
  VitestDiagnosticUsageError,
} from "./vitest-diagnostic-contract.mjs";

const repoRoot = path.resolve(import.meta.dirname, "../..");
const matrix = loadTestMatrix(repoRoot);

// 1. Schema and structural validation
validateMatrix(matrix);
assert.equal(Object.keys(matrix.owners).length, 8, "Expected exactly 8 owner domains");
assert.equal(matrix.domainManifests.length, 8, "Expected exactly 8 domain manifests");

// 2. Doc-Only-Boundary: todo/*.md selects 0 suites; docs/README/CONTRIBUTING select exclusively ["docs.guard"]
for (const todoFile of [
  "todo/feature-expansion.md",
  "todo/architecture-overhaul.md",
  "todo/release-hardening.md",
]) {
  const todoSelection = selectSuites(matrix, { files: [todoFile] });
  assert.equal(
    todoSelection.selected.length,
    0,
    `Expected 0 suites for planning file "${todoFile}", got: ${todoSelection.selected.map((s) => s.id).join(", ")}`
  );
}
for (const docFile of [
  "docs/development/architecture.md",
  "docs/operations/database.md",
  "README.md",
  "README.de.md",
  "CONTRIBUTING.md",
]) {
  const docSelection = selectSuites(matrix, { files: [docFile] });
  assert.deepEqual(
    docSelection.selected.map((s) => s.id),
    ["docs.guard"],
    `Expected exclusively ["docs.guard"] for doc-only change "${docFile}", got: ${docSelection.selected.map((s) => s.id).join(", ")}`
  );
}

// 3. Pillar path routing & subsumption
const matchingSelection = selectSuites(matrix, { files: ["src/matching/series.ts"] });
const matchingIds = new Set(matchingSelection.selected.map((suite) => suite.id));
assert.ok(matchingIds.has("protocol.unit"), "matching change must select protocol.unit");
assert.ok(matchingIds.has("protocol.sqlite"), "matching change must select protocol.sqlite");
assert.ok(matchingIds.has("typecheck"), "source change must select typecheck");
assert.ok(!matchingIds.has("database.postgresql"), "matching change must not pull heavy PG suite");

// Verify expanded path rules across matching-protocol, catalogue-sources & metadata-inventory
for (const protocolFile of [
  "src/lib/api-key-auth.ts",
  "src/lib/newznab-taxonomy.ts",
  "src/protocol/newznab/mediathek.ts",
  "src/app/api/route.ts",
]) {
  const ids = new Set(selectSuites(matrix, { files: [protocolFile] }).selected.map((s) => s.id));
  assert.ok(ids.has("protocol.unit"), `${protocolFile} must select protocol.unit`);
  assert.ok(ids.has("protocol.sqlite"), `${protocolFile} must select protocol.sqlite`);
}
for (const sourceFile of [
  "src/app/api/youtube/catalogue/route.ts",
  "src/lib/source-admission.ts",
]) {
  const ids = new Set(selectSuites(matrix, { files: [sourceFile] }).selected.map((s) => s.id));
  assert.ok(ids.has("sources.unit"), `${sourceFile} must select sources.unit`);
  assert.ok(ids.has("catalogue.sqlite"), `${sourceFile} must select catalogue.sqlite`);
}
{
  const invIds = new Set(
    selectSuites(matrix, { files: ["src/app/api/inventory/route.ts"] }).selected.map((s) => s.id)
  );
  assert.ok(
    invIds.has("metadata.unit"),
    "src/app/api/inventory/route.ts must select metadata.unit"
  );
  assert.ok(
    invIds.has("inventory.sqlite"),
    "src/app/api/inventory/route.ts must select inventory.sqlite"
  );
}

// 3b. Glob `/**/` zero-segment matching & completeness invariants (no silent routing gaps or orphaned tests)
for (const rootFile of [
  "src/proxy.ts",
  "src/instrumentation.ts",
  "src/app/page.tsx",
  "src/app/layout.tsx",
]) {
  const ids = new Set(selectSuites(matrix, { files: [rootFile] }).selected.map((s) => s.id));
  assert.ok(ids.has("lint.oxlint"), `globToRegExp must match zero-segment /**/ for ${rootFile}`);
  assert.ok(ids.has("typecheck"), `globToRegExp must select typecheck for ${rootFile}`);
}
{
  const instrTestIds = new Set(
    selectSuites(matrix, { files: ["src/instrumentation.test.ts"] }).selected.map((s) => s.id)
  );
  assert.ok(
    instrTestIds.has("test.quality-ratchet"),
    "src/instrumentation.test.ts must trigger test.quality-ratchet"
  );
}
{
  const walkRepo = (dir, out = []) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walkRepo(full, out);
      else out.push(path.relative(repoRoot, full).replaceAll("\\", "/"));
    }
    return out;
  };
  const allSrc = walkRepo(path.join(repoRoot, "src"));
  const allTests = [
    ...allSrc.filter((f) => /\.test\.tsx?$/.test(f)),
    ...walkRepo(path.join(repoRoot, "tests")).filter((f) => /\.test\.tsx?$/.test(f)),
  ];
  const prodFiles = allSrc.filter((f) => /\.(ts|tsx)$/.test(f) && !/\.test\.tsx?$/.test(f));

  const testExecutingSuites = new Set([
    "metadata.unit",
    "sources.unit",
    "protocol.unit",
    "transports.unit",
    "database.schema",
    "database.postgresql",
    "ui.unit",
    "ui.e2e",
    "unit.all",
    "sqlite.all",
    "inventory.sqlite",
    "catalogue.sqlite",
    "protocol.sqlite",
    "workers.sqlite",
    "database.sqlite",
  ]);
  const unroutedProd = prodFiles.filter(
    (f) => !selectSuites(matrix, { files: [f] }).selected.some((s) => testExecutingSuites.has(s.id))
  );
  assert.deepEqual(
    unroutedProd,
    [],
    `Every src/ production file must route to at least one test suite, unrouted: ${unroutedProd.join(", ")}`
  );
  const unroutedArchGuard = prodFiles.filter(
    (f) => !selectSuites(matrix, { files: [f] }).selected.some((s) => s.id === "architecture.guard")
  );
  assert.deepEqual(
    unroutedArchGuard,
    [],
    `Every src/ production file must select architecture.guard under --changed, missing: ${unroutedArchGuard.join(", ")}`
  );
  const unroutedTests = allTests.filter(
    (f) => !selectSuites(matrix, { files: [f] }).selected.some((s) => testExecutingSuites.has(s.id))
  );
  assert.deepEqual(
    unroutedTests,
    [],
    `Every test file under src/ and tests/ must route to at least one test suite under --changed, unrouted: ${unroutedTests.join(", ")}`
  );

  const pillarSuiteCommands = matrix.suites
    .filter((s) =>
      [
        "metadata.unit",
        "sources.unit",
        "protocol.unit",
        "transports.unit",
        "database.schema",
        "inventory.sqlite",
        "catalogue.sqlite",
        "protocol.sqlite",
        "workers.sqlite",
        "database.sqlite",
      ].includes(s.id)
    )
    .map((s) => s.command)
    .join(" ");
  const orphanedTests = allTests.filter(
    (f) =>
      !f.endsWith(".test.tsx") &&
      !f.startsWith("tests/integration/postgresql-") &&
      !pillarSuiteCommands.includes(f)
  );
  assert.deepEqual(
    orphanedTests,
    [],
    `Every non-UI/non-PG test file must belong to a pillar suite, orphaned: ${orphanedTests.join(", ")}`
  );
}

// Broad tier selection must deduplicate subsumed pillar suites
const ciSelection = selectSuites(matrix, { tiers: ["fast", "contract"] });
const ciIds = new Set(ciSelection.selected.map((suite) => suite.id));
assert.ok(ciIds.has("unit.all"), "fast tier must include unit.all");
assert.ok(ciIds.has("sqlite.all"), "contract tier must include sqlite.all");
assert.ok(!ciIds.has("protocol.unit"), "unit.all must subsume protocol.unit in tier runs");
assert.ok(!ciIds.has("protocol.sqlite"), "sqlite.all must subsume protocol.sqlite in tier runs");
assert.ok(!ciIds.has("ui.visual-qa"), "manual-only suite must stay out of default tier runs");
assert.ok(!ciIds.has("ui.e2e"), "browser E2E suite must stay out of default fast/contract runs");
assert.ok(
  !ciIds.has("container.smoke"),
  "manual-only container suite must stay out of default tier runs"
);

{
  const e2eSelection = selectSuites(matrix, {
    files: ["tests/e2e/auth-login-revocation.spec.ts"],
  });
  const e2eIds = new Set(e2eSelection.selected.map((s) => s.id));
  assert.ok(e2eIds.has("ui.e2e"), "Playwright spec change must select ui.e2e");
  assert.ok(
    e2eIds.has("test.quality-ratchet"),
    "Playwright spec change must select test.quality-ratchet"
  );
  assert.ok(e2eIds.has("code.dead-code"), "Playwright spec change must select code.dead-code");
}

// Mixed selection: vitest.config.mts triggers unit.all + sqlite.all and subsumes pillar suites
const mixedSelection = selectSuites(matrix, {
  files: ["vitest.config.mts", "src/matching/series.ts"],
});
const mixedIds = new Set(mixedSelection.selected.map((suite) => suite.id));
assert.ok(mixedIds.has("unit.all"));
assert.ok(mixedIds.has("sqlite.all"));
assert.ok(!mixedIds.has("protocol.unit"), "unit.all must subsume protocol.unit on mixed change");
assert.ok(
  !mixedIds.has("protocol.sqlite"),
  "sqlite.all must subsume protocol.sqlite on mixed change"
);

// Explicit --suite overrides subsumption
const explicitSelection = selectSuites(matrix, {
  suites: ["protocol.unit"],
  tiers: ["fast"],
});
assert.ok(
  explicitSelection.selected.some((suite) => suite.id === "protocol.unit"),
  "Explicit --suite must not be dropped by subsumption"
);

// 4. Two-phase execution planning
const phasePlan = planExecutionPhases(ciSelection.selected, { maxParallel: 4 });
assert.ok(phasePlan.parallelWave.length >= 2, "CI tiers must schedule a light-parallel wave");
assert.ok(
  phasePlan.parallelWave.every((suite) => suite.execution_class === "light-parallel"),
  "Phase 1 may only contain light-parallel suites"
);
assert.ok(
  phasePlan.serialQueue.some((suite) => suite.id === "unit.all"),
  "cpu-bounded unit.all belongs in serial Phase 2"
);

// 5. Exit-code precedence: product failure (non-zero) ALWAYS overrides budget failure (125)
assert.equal(suiteExitCode({ timedOut: false, status: 1 }, true), 1);
assert.equal(suiteExitCode({ timedOut: true, status: 0 }, true), 124);
assert.equal(suiteExitCode({ timedOut: false, status: 0 }, true), 125);
assert.equal(suiteExitCode({ timedOut: false, status: 0 }, false), 0);

const syntheticSuites = [
  { id: "a", execution_class: "light-parallel", blocking_mode: "blocking" },
  { id: "b", execution_class: "light-parallel", blocking_mode: "blocking" },
  { id: "c", execution_class: "cpu-bounded", blocking_mode: "blocking" },
];
const scheduledRun = await executePlannedSuites(syntheticSuites, {
  maxParallel: 2,
  executeSuite: async (suite) => {
    if (suite.id === "a") return { id: "a", exitCode: 125, status: "failed", elapsedMs: 10 };
    if (suite.id === "b") return { id: "b", exitCode: 0, status: "passed", elapsedMs: 10 };
    return { id: "c", exitCode: 1, status: "failed", elapsedMs: 10 };
  },
  classifyResult: (result, suite) => classifyBlockingResult(result, suite.blocking_mode),
});
assert.equal(
  scheduledRun.exitCode,
  1,
  "Product failure in serial queue must take precedence over earlier budget code 125"
);

// 6. Runtime budget +20% fluctuation band
const sampleBudget = { baseline_ms: 1000, warn_budget_ms: 2000, strict_budget_ms: 3000 };
assert.equal(evaluateRuntimeBudget(1500, sampleBudget, 20).status, "within");
assert.equal(evaluateRuntimeBudget(2200, sampleBudget, 20).status, "warn-fluctuation-tolerated");
assert.equal(evaluateRuntimeBudget(2500, sampleBudget, 20).status, "warn-exceeded");
assert.equal(evaluateRuntimeBudget(3300, sampleBudget, 20).status, "strict-fluctuation-tolerated");
assert.equal(evaluateRuntimeBudget(3700, sampleBudget, 20).status, "strict-exceeded");

// 7. Vitest scope guard
assert.throws(
  () => createVitestDiagnosticContract(["run"]),
  VitestDiagnosticUsageError,
  "Unscoped vitest run must be refused"
);
assert.throws(
  () => createVitestDiagnosticContract(["run", "--project", "unit-shared", "--maxWorkers=16"]),
  VitestDiagnosticUsageError,
  "Worker count > 8 must be refused outside matrix"
);
const validContract = createVitestDiagnosticContract(["run", "--project", "unit-shared"]);
assert.ok(validContract.args.includes("--maxWorkers=8"));

// 8. Real process-group termination test
const tmpDir = mkdtempSync(path.join(tmpdir(), "pf-matrix-selfcheck-"));
const pidFile = path.join(tmpDir, "child.pid");
try {
  const childCode = `
    const { spawn } = require("node:child_process");
    const { writeFileSync } = require("node:fs");
    process.on("SIGTERM", () => {});
    const sub = spawn(process.execPath, ["-e", 'process.on("SIGTERM", () => {}); setInterval(() => {}, 1000);'], { stdio: "ignore" });
    writeFileSync(${JSON.stringify(pidFile)}, String(sub.pid));
    setInterval(() => {}, 1000);
  `;
  const timeoutResult = await runWithProcessTreeTimeout(process.execPath, ["-e", childCode], {
    timeoutMs: 300,
    killGraceMs: 150,
    stdio: "ignore",
  });
  assert.equal(timeoutResult.timedOut, true);
  assert.equal(timeoutResult.status, 124);
  const subPid = Number(readFileSync(pidFile, "utf8").trim());
  assert.throws(() => process.kill(subPid, 0), { code: "ESRCH" });
} finally {
  rmSync(tmpDir, { recursive: true, force: true });
}

// 9. Causal tooling self-tests (preflight, create-prisma-client, scope-guard, process-tree)
const toolingSelfTest = spawnSync(
  process.execPath,
  ["--test", path.join(repoRoot, "scripts/tooling/tooling-self-test.test.mjs")],
  { cwd: repoRoot, encoding: "utf8", timeout: 30_000 }
);
assert.equal(
  toolingSelfTest.status,
  0,
  `tooling-self-test.test.mjs failed:\n${toolingSelfTest.stdout}\n${toolingSelfTest.stderr}`
);

// 10. Negative self-tests for architecture boundary guard (metadata->inventory & src/services)
const archGuardScript = path.join(repoRoot, "scripts/tooling/verify-architecture-boundaries.mjs");
const archTmp = mkdtempSync(path.join(tmpdir(), "pf-arch-guard-selfcheck-"));
try {
  // Case A: valid inventory -> metadata import passes
  const validRoot = path.join(archTmp, "valid");
  mkdirSync(path.join(validRoot, "src/inventory"), { recursive: true });
  writeFileSync(
    path.join(validRoot, "src/inventory/ok.ts"),
    'import type { SeriesLookupInput } from "@/metadata/types";\nexport const x: SeriesLookupInput = {};\n'
  );
  const validRes = spawnSync(process.execPath, [archGuardScript, "--root", validRoot], {
    encoding: "utf8",
    timeout: 15_000,
  });
  assert.equal(validRes.status, 0, `Valid architecture fixture must pass: ${validRes.stderr}`);

  // Case B: illegal metadata -> inventory import is rejected
  const illegalImportRoot = path.join(archTmp, "illegal-import");
  mkdirSync(path.join(illegalImportRoot, "src/metadata"), { recursive: true });
  writeFileSync(
    path.join(illegalImportRoot, "src/metadata/bad.ts"),
    'import { getArrSeriesSnapshot } from "@/inventory/store";\nexport const ref = getArrSeriesSnapshot;\n'
  );
  const illegalImportRes = spawnSync(
    process.execPath,
    [archGuardScript, "--root", illegalImportRoot],
    { encoding: "utf8", timeout: 15_000 }
  );
  assert.notEqual(
    illegalImportRes.status,
    0,
    "Illegal metadata -> inventory import must fail architecture boundary guard"
  );
  assert.match(illegalImportRes.stderr, /illegally imports inventory/);

  // Case C: reintroduced src/services/ file is rejected
  const legacyDirRoot = path.join(archTmp, "legacy-services");
  mkdirSync(path.join(legacyDirRoot, "src/services"), { recursive: true });
  writeFileSync(path.join(legacyDirRoot, "src/services/legacy.ts"), "export const dead = 1;\n");
  const legacyRes = spawnSync(process.execPath, [archGuardScript, "--root", legacyDirRoot], {
    encoding: "utf8",
    timeout: 15_000,
  });
  assert.notEqual(
    legacyRes.status,
    0,
    "Reintroduced src/services/ file must fail architecture boundary guard"
  );
  assert.match(legacyRes.stderr, /Forbidden legacy directory src\/services\//);

  // Case D: tightened upward/cycle guards (types->sources, catalogue->server, orchestration->server, downloads->protocol)
  const tightenedCases = [
    {
      name: "types-to-sources",
      file: "src/types/bad.ts",
      code: 'export type Bad = import("@/sources/types").SourceAudioEvidence;\n',
      expected: /types\) illegally imports sources/,
    },
    {
      name: "catalogue-to-server",
      file: "src/catalogue/bad.ts",
      code: 'import { bindOwnedProcessAbort } from "@/server/owned-process";\nexport const ref = bindOwnedProcessAbort;\n',
      expected: /catalogue\) illegally imports server/,
    },
    {
      name: "orchestration-to-server",
      file: "src/orchestration/bad.ts",
      code: 'import { enqueueDemandEnrichment } from "@/server/enrichment-worker";\nexport const ref = enqueueDemandEnrichment;\n',
      expected: /orchestration\) illegally imports server/,
    },
    {
      name: "downloads-to-protocol",
      file: "src/downloads/bad.ts",
      code: 'export { parseNzbContent } from "@/protocol/nzb-release";\n',
      expected: /downloads\) illegally imports protocol/,
    },
    {
      name: "matching-to-protocol",
      file: "src/matching/bad.ts",
      code: 'export { serializeRss } from "@/protocol/newznab";\n',
      expected: /matching\) illegally imports protocol/,
    },
    {
      name: "matching-to-orchestration",
      file: "src/matching/bad-orch.ts",
      code: 'export { queryContent } from "@/orchestration/content-search";\n',
      expected: /matching\) illegally imports orchestration/,
    },
    {
      name: "orchestration-to-protocol",
      file: "src/orchestration/bad-proto.ts",
      code: 'export { serializeRss } from "@/protocol/newznab";\n',
      expected: /orchestration\) illegally imports protocol/,
    },
    {
      name: "server-to-downloads",
      file: "src/server/bad.ts",
      code: 'export { getAvailableCategories } from "@/downloads/categories";\n',
      expected: /server\) illegally imports downloads/,
    },
    {
      name: "transports-to-server",
      file: "src/transports/bad.ts",
      code: 'export { acquireWorkerLease } from "@/server/worker-lease";\n',
      expected: /transports\) illegally imports server/,
    },
  ];
  for (const testCase of tightenedCases) {
    const caseRoot = path.join(archTmp, testCase.name);
    mkdirSync(path.dirname(path.join(caseRoot, testCase.file)), { recursive: true });
    writeFileSync(path.join(caseRoot, testCase.file), testCase.code);
    const res = spawnSync(process.execPath, [archGuardScript, "--root", caseRoot], {
      encoding: "utf8",
      timeout: 15_000,
    });
    assert.notEqual(
      res.status,
      0,
      `Illegal ${testCase.name} import must fail architecture boundary guard`
    );
    assert.match(res.stderr, testCase.expected);
  }

  // Case E: 2-file cycle inside an allowed layer is rejected by DFS cycle detector
  const cycleRoot = path.join(archTmp, "two-file-cycle");
  mkdirSync(path.join(cycleRoot, "src/matching"), { recursive: true });
  writeFileSync(
    path.join(cycleRoot, "src/matching/a.ts"),
    'import { b } from "./b";\nexport const a = b + 1;\n'
  );
  writeFileSync(
    path.join(cycleRoot, "src/matching/b.ts"),
    'import { a } from "./a";\nexport const b = a + 1;\n'
  );
  const cycleRes = spawnSync(process.execPath, [archGuardScript, "--root", cycleRoot], {
    encoding: "utf8",
    timeout: 15_000,
  });
  assert.notEqual(
    cycleRes.status,
    0,
    "2-file cycle inside matching must fail architecture boundary guard"
  );
  assert.match(
    cycleRes.stderr,
    /File import cycle detected: matching\/a\.ts -> matching\/b\.ts -> matching\/a\.ts/
  );

  // Case F: dynamic private broadcaster sub-module encapsulation outside src/sources/**
  const privateSourceRoot = path.join(archTmp, "private-source-leak");
  mkdirSync(path.join(privateSourceRoot, "src/sources/arte"), { recursive: true });
  writeFileSync(
    path.join(privateSourceRoot, "src/sources/arte/index.ts"),
    "export const arteVideoId = () => null;\n"
  );
  mkdirSync(path.join(privateSourceRoot, "src/app/api/search"), { recursive: true });
  writeFileSync(
    path.join(privateSourceRoot, "src/app/api/search/route.ts"),
    'import { arteVideoId } from "@/sources/arte";\nexport const id = arteVideoId;\n'
  );
  const privateSourceRes = spawnSync(
    process.execPath,
    [archGuardScript, "--root", privateSourceRoot],
    { encoding: "utf8", timeout: 15_000 }
  );
  assert.notEqual(
    privateSourceRes.status,
    0,
    "Direct @/sources/arte import from src/app/api/search/route.ts must fail boundary guard"
  );
  assert.match(privateSourceRes.stderr, /must not import private source module/);

  // Any newly added 8th broadcaster subdirectory under src/sources/* is also encapsulated dynamically
  const syntheticSourceRoot = path.join(archTmp, "synthetic-source-leak");
  mkdirSync(path.join(syntheticSourceRoot, "src/sources/foo"), { recursive: true });
  writeFileSync(
    path.join(syntheticSourceRoot, "src/sources/foo/internal.ts"),
    "export const secretHelper = () => 1;\n"
  );
  mkdirSync(path.join(syntheticSourceRoot, "src/app/api/search"), { recursive: true });
  writeFileSync(
    path.join(syntheticSourceRoot, "src/app/api/search/route.ts"),
    'import { secretHelper } from "@/sources/foo/internal";\nexport const v = secretHelper;\n'
  );
  const syntheticSourceRes = spawnSync(
    process.execPath,
    [archGuardScript, "--root", syntheticSourceRoot],
    { encoding: "utf8", timeout: 15_000 }
  );
  assert.notEqual(
    syntheticSourceRes.status,
    0,
    "Direct import of a dynamically discovered src/sources/foo/* module must fail boundary guard"
  );
  assert.match(syntheticSourceRes.stderr, /must not import private source module/);

  // Top-level @/sources/* facades remain explicitly allowed outside src/sources/**
  const facadeSourceRoot = path.join(archTmp, "public-source-facades");
  mkdirSync(path.join(facadeSourceRoot, "src/sources/arte"), { recursive: true });
  writeFileSync(
    path.join(facadeSourceRoot, "src/sources/arte/index.ts"),
    "export const arteVideoId = () => null;\n"
  );
  mkdirSync(path.join(facadeSourceRoot, "src/app/api/search"), { recursive: true });
  writeFileSync(
    path.join(facadeSourceRoot, "src/app/api/search/route.ts"),
    [
      'import { arteVideoId } from "@/sources/registry";',
      'import { getStoredEnrichments } from "@/sources/enrichment-store";',
      'import { hydrateMultiSlotItemFromStore } from "@/sources/enrichment-renditions";',
      "export const refs = [arteVideoId, getStoredEnrichments, hydrateMultiSlotItemFromStore];",
      "",
    ].join("\n")
  );
  const facadeSourceRes = spawnSync(
    process.execPath,
    [archGuardScript, "--root", facadeSourceRoot],
    { encoding: "utf8", timeout: 15_000 }
  );
  assert.equal(
    facadeSourceRes.status,
    0,
    `Top-level @/sources/* facades must remain allowed: ${facadeSourceRes.stderr}`
  );

  // Case G: "use client" modules must never directly or transitively import server-only modules or Node built-ins
  const clientServerRoot = path.join(archTmp, "client-imports-server");
  mkdirSync(path.join(clientServerRoot, "src/components"), { recursive: true });
  writeFileSync(
    path.join(clientServerRoot, "src/components/bad-client.tsx"),
    '"use client";\nimport { prisma } from "@/lib/db";\nexport const Bad = () => String(Boolean(prisma));\n'
  );
  const clientServerRes = spawnSync(
    process.execPath,
    [archGuardScript, "--root", clientServerRoot],
    { encoding: "utf8", timeout: 15_000 }
  );
  assert.notEqual(
    clientServerRes.status,
    0,
    '"use client" module importing @/lib/db must fail architecture boundary guard'
  );
  assert.match(clientServerRes.stderr, /Client component.*must not import server-only module/);

  const clientTransitiveRoot = path.join(archTmp, "client-transitive-node");
  mkdirSync(path.join(clientTransitiveRoot, "src/components"), { recursive: true });
  mkdirSync(path.join(clientTransitiveRoot, "src/lib"), { recursive: true });
  writeFileSync(
    path.join(clientTransitiveRoot, "src/lib/server-helper.ts"),
    'import { createGunzip } from "node:zlib";\nexport const helper = () => createGunzip;\n'
  );
  writeFileSync(
    path.join(clientTransitiveRoot, "src/lib/bridge.ts"),
    'export type BridgeMeta = { ok: true };\nexport { helper } from "./server-helper";\n'
  );
  writeFileSync(
    path.join(clientTransitiveRoot, "src/components/bad-transitive.tsx"),
    '"use client";\nimport { helper } from "@/lib/bridge";\nexport const BadTransitive = () => String(Boolean(helper));\n'
  );
  const clientTransitiveRes = spawnSync(
    process.execPath,
    [archGuardScript, "--root", clientTransitiveRoot],
    { encoding: "utf8", timeout: 15_000 }
  );
  assert.notEqual(
    clientTransitiveRes.status,
    0,
    'Transitive "use client" -> node:zlib chain (even after export type) must fail architecture boundary guard'
  );
  assert.match(clientTransitiveRes.stderr, /transitively imports server-only module "node:zlib"/);

  // Positive control: inline type-only import from a server-helper module does not pull runtime code into client bundle
  const clientTypeOnlyRoot = path.join(archTmp, "client-type-only-ok");
  mkdirSync(path.join(clientTypeOnlyRoot, "src/components"), { recursive: true });
  mkdirSync(path.join(clientTypeOnlyRoot, "src/lib"), { recursive: true });
  writeFileSync(
    path.join(clientTypeOnlyRoot, "src/lib/server-helper.ts"),
    'import { createGunzip } from "node:zlib";\nexport type HelperMeta = { ok: boolean };\nexport const helper = () => createGunzip;\n'
  );
  writeFileSync(
    path.join(clientTypeOnlyRoot, "src/components/ok-client.tsx"),
    '"use client";\nimport { type HelperMeta } from "@/lib/server-helper";\nexport const OkClient = (m: HelperMeta) => String(m.ok);\n'
  );
  const clientTypeOnlyRes = spawnSync(
    process.execPath,
    [archGuardScript, "--root", clientTypeOnlyRoot],
    { encoding: "utf8", timeout: 15_000 }
  );
  assert.equal(
    clientTypeOnlyRes.status,
    0,
    `Inline type-only import from lib helper must pass architecture boundary guard: ${clientTypeOnlyRes.stderr}`
  );
} finally {
  rmSync(archTmp, { recursive: true, force: true });
}

console.log(
  `Matrix self-check passed (${matrix.suites.length} suites, ${matrix.pathRules.length} path rules, 8 domains, scope-guard, architecture-guard, tooling self-tests & process-group kill verified).`
);

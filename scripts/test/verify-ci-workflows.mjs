#!/usr/bin/env node
// Verifies Forgejo workflow references, toolchain convergence and 2-tier CI scope detection.

import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import process from "node:process";

import {
  detectCiScope,
  hasPassingParentCiRun,
  isDbPath,
  isNonRuntimePath,
} from "../ci-detect-scope.mjs";
import { validateGhcrManifestArgs } from "../ci-ghcr-manifest.mjs";
import {
  buildReleaseNotes,
  extractChangelogSection,
  parseSemverTag,
} from "../ci-release-notes.mjs";

const repoRoot = path.resolve(import.meta.dirname, "../..");
const workflowsDir = path.join(repoRoot, ".forgejo/workflows");
const errors = [];

function walkProdSrc(dir, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walkProdSrc(full, out);
    else if (/\.(ts|tsx)$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name)) {
      out.push(full);
    }
  }
  return out;
}

const workflowFiles = readdirSync(workflowsDir)
  .filter((name) => /\.ya?ml$/.test(name))
  .sort();

if (workflowFiles.length === 0) {
  errors.push("No Forgejo workflow files found under .forgejo/workflows/");
}

for (const fileName of workflowFiles) {
  const filePath = path.join(workflowsDir, fileName);
  const relPath = path.relative(repoRoot, filePath);
  const content = readFileSync(filePath, "utf8");

  if (!content.includes("scripts/tooling/verify-toolchain.sh")) {
    errors.push(`${relPath}: must verify toolchain via scripts/tooling/verify-toolchain.sh`);
  }

  for (const match of content.matchAll(/(?:bash|node)\s+(scripts\/[A-Za-z0-9._/-]+)/g)) {
    const scriptRel = match[1];
    if (!existsSync(path.join(repoRoot, scriptRel))) {
      errors.push(`${relPath}: references missing script "${scriptRel}"`);
    }
  }
}

const ciContent = readFileSync(path.join(workflowsDir, "ci.yml"), "utf8");
if (!ciContent.includes("yarn install --immutable")) {
  errors.push(".forgejo/workflows/ci.yml: must install dependencies via yarn install --immutable");
}
if (!ciContent.includes("scripts/test/run.sh --tier fast --tier contract --strict")) {
  errors.push(
    ".forgejo/workflows/ci.yml: checks job must run via scripts/test/run.sh --tier fast --tier contract --strict"
  );
}
if (!ciContent.includes("scripts/test/run.sh --suite quality.coverage --strict")) {
  errors.push(
    ".forgejo/workflows/ci.yml: checks job must enforce V8 coverage thresholds via --suite quality.coverage --strict"
  );
}
if (!ciContent.includes("scripts/test/run.sh --suite database.postgresql --strict")) {
  errors.push(
    ".forgejo/workflows/ci.yml: postgresql-integration job must run via scripts/test/run.sh --suite database.postgresql --strict"
  );
}
if (!ciContent.includes("node scripts/ci-detect-scope.mjs")) {
  errors.push(".forgejo/workflows/ci.yml: scope job must run scripts/ci-detect-scope.mjs");
}
if (
  !ciContent.includes("needs.scope.outputs.db_changed == 'true'") ||
  !ciContent.includes("needs.scope.outputs.runtime_changed == 'true'") ||
  !ciContent.includes("bash scripts/ci-fast-container-smoke.sh")
) {
  errors.push(
    ".forgejo/workflows/ci.yml: must wire scope outputs (runtime_changed, db_changed) and fast container smoke"
  );
}
if (
  !ciContent.includes("container-build:") ||
  !ciContent.includes("needs: [scope]\n    if: needs.scope.outputs.runtime_changed == 'true'")
) {
  errors.push(
    ".forgejo/workflows/ci.yml: container-build must run in parallel with checks/postgresql-integration (needs: [scope])"
  );
}
if (
  !ciContent.includes("release:") ||
  !ciContent.includes("needs: [scope, checks, postgresql-integration, container-build]") ||
  !ciContent.includes("needs.checks.result == 'success'") ||
  !ciContent.includes("needs.postgresql-integration.result == 'skipped'") ||
  !ciContent.includes("needs.container-build.outputs.tested_image_id")
) {
  errors.push(
    ".forgejo/workflows/ci.yml: release must gate export/publish on passing checks, container-build and allowed skipped PG integration"
  );
}

if (
  !ciContent.includes('tags: ["v*.*.*"]') ||
  !ciContent.includes("tested_migrator_image_id") ||
  !ciContent.includes("superions/pingufunk-migrator") ||
  !ciContent.includes("bash scripts/ci-scan-container.sh") ||
  !ciContent.includes("node scripts/ci-release-notes.mjs")
) {
  errors.push(
    ".forgejo/workflows/ci.yml: must wire SemVer tag trigger (v*.*.*), migrator GHCR publish (tested_migrator_image_id -> superions/pingufunk-migrator), Trivy/SBOM scan (ci-scan-container.sh) and CHANGELOG release notes (ci-release-notes.mjs)"
  );
}

if (!ciContent.includes("pull_request:") || !ciContent.includes("github.event_name == 'push'")) {
  errors.push(
    ".forgejo/workflows/ci.yml: must enable pull_request trigger and strictly gate release on github.event_name == 'push'"
  );
}
if (/^\s*schedule:/m.test(ciContent)) {
  errors.push(".forgejo/workflows/ci.yml: must not activate an unauthorized schedule cron trigger");
}

if (ciContent.includes("canary-sources")) {
  errors.push(".forgejo/workflows/ci.yml: must never run manual canary-sources in standard CI");
}

const integContent = readFileSync(path.join(workflowsDir, "integration.yml"), "utf8");
if (!integContent.includes("bash scripts/run-integration-suites.sh")) {
  errors.push(
    ".forgejo/workflows/integration.yml: must run parallel suites via scripts/run-integration-suites.sh"
  );
}
if (!/options:\s*\n(?:\s+-\s+\S+\n)*\s+-\s+canary\b/.test(integContent)) {
  errors.push(
    ".forgejo/workflows/integration.yml: workflow_dispatch suite options must include canary"
  );
}
if (!/options:\s*\n(?:\s+-\s+\S+\n)*\s+-\s+e2e\b/.test(integContent)) {
  errors.push(
    ".forgejo/workflows/integration.yml: workflow_dispatch suite options must include e2e"
  );
}
if (
  !/container:\s*\n\s+if:\s+inputs\.suite != 'canary' && inputs\.suite != 'e2e'/.test(integContent)
) {
  errors.push(
    ".forgejo/workflows/integration.yml: container job must guard against canary and e2e with if: inputs.suite != 'canary' && inputs.suite != 'e2e'"
  );
}
if (
  !/canary:\s*\n\s+if:\s+inputs\.suite == 'canary'/.test(integContent) ||
  !integContent.includes("./scripts/pf canary-sources")
) {
  errors.push(
    ".forgejo/workflows/integration.yml: must define lightweight canary job gated on inputs.suite == 'canary' running ./scripts/pf canary-sources"
  );
}
if (
  !/e2e:\s*\n\s+if:\s+inputs\.suite == 'e2e'/.test(integContent) ||
  !integContent.includes("scripts/test/run.sh --suite ui.e2e --strict")
) {
  errors.push(
    ".forgejo/workflows/integration.yml: must define lightweight e2e job gated on inputs.suite == 'e2e' running scripts/test/run.sh --suite ui.e2e --strict"
  );
}
if (/^\s*schedule:/m.test(integContent)) {
  errors.push(
    ".forgejo/workflows/integration.yml: must not activate an unauthorized schedule cron trigger"
  );
}

const runIntegContent = readFileSync(
  path.join(repoRoot, "scripts/run-integration-suites.sh"),
  "utf8"
);
if (
  !runIntegContent.includes("scripts/ci-pg-container-smoke.sh") ||
  !existsSync(path.join(repoRoot, "scripts/ci-pg-container-smoke.sh"))
) {
  errors.push(
    "scripts/run-integration-suites.sh: must wire existing scripts/ci-pg-container-smoke.sh in database suite"
  );
}

// Causal contract checks for 2-tier scripts/ci-detect-scope.mjs
for (const nonRuntime of [
  "docs/development/testing-and-ci.md",
  "docs/operations/database.md",
  "todo/release-hardening.md",
  ".agents/WORKFLOW.md",
  ".agents/skills/pingufunk-test-gates/SKILL.md",
  "artwork/logo.svg",
  "README.md",
  "README.de.md",
  "AGENTS.md",
  "CHANGELOG.md",
  "CONTRIBUTING.md",
  "SECURITY.md",
  "LICENSE",
]) {
  assert.equal(isNonRuntimePath(nonRuntime), true, `Expected non-runtime for "${nonRuntime}"`);
}

for (const fastRuntimeOnly of [
  "src/components/search-coverage-notice.tsx",
  "src/app/settings/page.tsx",
  "src/sources/arte/index.ts",
  "src/sources/zdf/document.ts",
  "src/catalogue/filmliste-parser.ts",
  "src/server/tool-capabilities.ts",
  "src/lib/ytdlp-binary.ts",
  "Dockerfile",
  "src/app/api/newznab/route.ts",
  "src/transports/ffmpeg.ts",
  "package.json",
  "tests/integration/sqlite-runtime.test.ts",
  "data/shows.json",
]) {
  assert.equal(isNonRuntimePath(fastRuntimeOnly), false);
  assert.equal(isDbPath(fastRuntimeOnly), false, `Did not expect DB tier for "${fastRuntimeOnly}"`);
}

for (const dbPath of [
  "prisma/schema.prisma",
  "prisma.config.ts",
  "yarn.lock",
  "vitest.config.mts",
  ".forgejo/workflows/ci.yml",
  "scripts/ci-detect-scope.mjs",
  "scripts/application-entrypoint.mjs",
  "scripts/migrate-entrypoint.sh",
  "src/lib/db.ts",
  "src/lib/cache.ts",
  "src/lib/settings.ts",
  "src/lib/notification-dedup.ts",
  "src/lib/ui-session-revocation.ts",
  "src/lib/release-signing-key.ts",
  "src/lib/write-gate.ts",
  "src/lib/download-paths.ts",
  "src/catalogue/store.ts",
  "src/catalogue/store-pg.ts",
  "src/catalogue/sync.ts",
  "src/catalogue/types.ts",
  "src/sources/enrichment-store.ts",
  "src/inventory/store.ts",
  "src/inventory/sync.ts",
  "src/metadata/series.ts",
  "src/metadata/movies.ts",
  "src/metadata/arr-bridge.ts",
  "src/metadata/category.ts",
  "src/matching/explain.ts",
  "src/matching/explain-series.ts",
  "src/matching/ruleset-generator.ts",
  "src/downloads/queue-read.ts",
  "src/downloads/queue-mutations.ts",
  "src/downloads/history.ts",
  "src/downloads/categories.ts",
  "src/downloads/enqueue-intent.ts",
  "src/downloads/job-diagnostics.ts",
  "src/protocol/sab-api.ts",
  "src/orchestration/availability.ts",
  "src/orchestration/availability-context.ts",
  "src/orchestration/mediathek-search.ts",
  "src/orchestration/youtube/registry-store.ts",
  "src/orchestration/youtube/registry-refresh.ts",
  "src/server/worker-lease.ts",
  "src/server/worker/supervisor.ts",
  "src/server/runtime-readiness.ts",
  "src/server/history-retention.ts",
  "src/server/orphan-paths.ts",
  "src/server/enrichment-worker.ts",
  "src/server/subtitles.ts",
  "src/app/api/cache/route.ts",
  "src/app/api/downloads/route.ts",
  "src/app/api/health/route.ts",
  "src/app/api/rulesets/route.ts",
  "src/app/api/rulesets/test/route.ts",
  "src/app/api/settings/route.ts",
  "src/app/api/settings/export/route.ts",
  "src/app/api/settings/import/route.ts",
  "src/app/api/shows/route.ts",
  "src/app/api/system/route.ts",
  "scripts/database-auto-migrate.mjs",
  "scripts/check-database-schema.mjs",
  "scripts/test/run-postgresql-suite.sh",
  "tests/integration/postgresql-runtime.test.ts",
  "tests/integration/catalogue-runtime.test.ts",
  "tests/integration/metadata-inventory-runtime.test.ts",
  "tests/integration/sources-enrichment-runtime.test.ts",
  "tests/integration/source-workers-runtime.test.ts",
  "tests/integration/auto-migrate.test.ts",
  "tests/integration/backend-selection.ts",
  "test-matrix/domains/database.json",
]) {
  assert.equal(isDbPath(dbPath), true, `Expected DB tier for "${dbPath}"`);
}

// Automated drift guard: every production file statically or dynamically importing `@/lib/db`
// (or `./db` inside `src/lib/`), or calling `@/catalogue/store`, MUST match `isDbPath()` so
// PostgreSQL integration tests can never silently be skipped.
for (const absPath of walkProdSrc(path.join(repoRoot, "src")).sort()) {
  const relPath = path.relative(repoRoot, absPath).replaceAll("\\", "/");
  const content = readFileSync(absPath, "utf8");
  const importsDb =
    /\bfrom\s+["']@\/lib\/db["']/.test(content) ||
    /\bimport\s*\(\s*["']@\/lib\/db["']\s*\)/.test(content) ||
    (relPath.startsWith("src/lib/") &&
      (/\bfrom\s+["']\.\/db["']/.test(content) ||
        /\bimport\s*\(\s*["']\.\/db["']\s*\)/.test(content))) ||
    /\bfrom\s+["']@\/catalogue\/store["']/.test(content) ||
    /\bimport\s*\(\s*["']@\/catalogue\/store["']\s*\)/.test(content) ||
    (relPath.startsWith("src/catalogue/") &&
      (/\bfrom\s+["']\.\/store["']/.test(content) ||
        /\bimport\s*\(\s*["']\.\/store["']\s*\)/.test(content)));
  if (importsDb && !isDbPath(relPath)) {
    errors.push(
      `DB scope drift: "${relPath}" imports @/lib/db or @/catalogue/store but is not matched by DB_PATTERNS in scripts/ci-detect-scope.mjs`
    );
  }
}

// Keep all PostgreSQL and dual-backend integration tests in DB tier while excluding sqlite-runtime.
const integrationDir = path.join(repoRoot, "tests/integration");
for (const fileName of readdirSync(integrationDir).sort()) {
  if (!fileName.endsWith(".test.ts") && fileName !== "backend-selection.ts") continue;
  const relPath = `tests/integration/${fileName}`;
  if (fileName === "sqlite-runtime.test.ts") {
    assert.equal(
      isDbPath(relPath),
      false,
      `SQLite-only integration test must stay out of DB tier: "${relPath}"`
    );
  } else {
    assert.equal(
      isDbPath(relPath),
      true,
      `Dual-backend/PostgreSQL integration file must trigger DB tier: "${relPath}"`
    );
  }
}

const baseSha = "a".repeat(40);
const headSha = "b".repeat(40);
const passParent = async () => ({ ok: true, reason: "parent ci.yml succeeded" });
const failParent = async () => ({ ok: false, reason: "parent commit has no passing ci.yml run" });

const docsScope = await detectCiScope({
  beforeSha: baseSha,
  headSha,
  gitDiffImpl: () => ["docs/development/testing-and-ci.md", "todo/release-hardening.md"],
  verifyParentRunImpl: passParent,
});
assert.deepEqual({ r: docsScope.runtimeChanged, d: docsScope.dbChanged }, { r: false, d: false });

const uiScope = await detectCiScope({
  beforeSha: baseSha,
  headSha,
  gitDiffImpl: () => [
    "src/app/settings/page.tsx",
    "src/sources/arte/index.ts",
    "src/sources/zdf/document.ts",
    "src/server/tool-capabilities.ts",
  ],
  verifyParentRunImpl: passParent,
});
assert.deepEqual({ r: uiScope.runtimeChanged, d: uiScope.dbChanged }, { r: true, d: false });

const dbScope = await detectCiScope({
  beforeSha: baseSha,
  headSha,
  gitDiffImpl: () => ["src/catalogue/store-pg.ts"],
  verifyParentRunImpl: passParent,
});
assert.deepEqual({ r: dbScope.runtimeChanged, d: dbScope.dbChanged }, { r: true, d: true });

const enrichmentStoreScope = await detectCiScope({
  beforeSha: baseSha,
  headSha,
  gitDiffImpl: () => ["src/sources/enrichment-store.ts"],
  verifyParentRunImpl: passParent,
});
assert.deepEqual(
  { r: enrichmentStoreScope.runtimeChanged, d: enrichmentStoreScope.dbChanged },
  { r: true, d: true }
);

// Fail-open when parent commit did not pass CI (prevents skipped DB/runtime tests after cancellation)
for (const files of [["todo/release-hardening.md"], ["src/app/settings/page.tsx"]]) {
  const unverified = await detectCiScope({
    beforeSha: baseSha,
    headSha,
    gitDiffImpl: () => files,
    verifyParentRunImpl: failParent,
  });
  assert.deepEqual(
    { r: unverified.runtimeChanged, d: unverified.dbChanged },
    { r: true, d: true },
    `Must fail open all tiers when parent CI is unverified (${files.join(",")})`
  );
}

for (const bad of [
  { beforeSha: "0".repeat(40), headSha, gitDiffImpl: () => ["docs/development/testing-and-ci.md"] },
  { beforeSha: baseSha, headSha, gitDiffImpl: () => [] },
  {
    beforeSha: baseSha,
    headSha,
    gitDiffImpl: () => {
      throw new Error("unknown revision");
    },
  },
]) {
  const res = await detectCiScope({ ...bad, verifyParentRunImpl: passParent });
  assert.deepEqual({ r: res.runtimeChanged, d: res.dbChanged }, { r: true, d: true });
}

const apiSuccess = await hasPassingParentCiRun({
  serverUrl: "https://git.example.invalid",
  repository: "owner/repo",
  token: "synthetic-token",
  beforeSha: baseSha,
  fetchImpl: async () => ({
    ok: true,
    json: async () => ({
      workflow_runs: [{ workflow_id: "ci.yml", commit_sha: baseSha, status: "success" }],
    }),
  }),
});
assert.equal(apiSuccess.ok, true);

const apiCancelled = await hasPassingParentCiRun({
  serverUrl: "https://git.example.invalid",
  repository: "owner/repo",
  token: "synthetic-token",
  beforeSha: baseSha,
  fetchImpl: async () => ({
    ok: true,
    json: async () => ({
      workflow_runs: [{ workflow_id: "ci.yml", commit_sha: baseSha, status: "cancelled" }],
    }),
  }),
});
assert.equal(apiCancelled.ok, false);

// Causal contract checks for GHCR manifest validation & SemVer release notes (R8.2a)
const validDigest = `sha256:${"a".repeat(64)}`;
for (const tag of ["main", "latest", `sha-${baseSha}`, "v1.4.0", "v1.4"]) {
  assert.deepEqual(validateGhcrManifestArgs(tag, validDigest, "superions/pingufunk"), {
    tag,
    expected: validDigest,
    repo: "superions/pingufunk",
  });
  assert.deepEqual(validateGhcrManifestArgs(tag, validDigest, "superions/pingufunk-migrator"), {
    tag,
    expected: validDigest,
    repo: "superions/pingufunk-migrator",
  });
}
assert.throws(() => validateGhcrManifestArgs("v01.2.3", validDigest), /Invalid image tag/);
assert.throws(() => validateGhcrManifestArgs("v1.2.3-rc1", validDigest), /Invalid image tag/);
assert.throws(() => validateGhcrManifestArgs("main", "md5:bad"), /Invalid image identity/);
assert.throws(
  () => validateGhcrManifestArgs("main", validDigest, "evil/pingufunk"),
  /Unsupported GHCR repository/
);

assert.deepEqual(parseSemverTag("refs/tags/v1.4.2"), {
  tag: "v1.4.2",
  version: "1.4.2",
  minorTag: "v1.4",
});
assert.throws(() => parseSemverTag("v1.4"), /Invalid SemVer release tag/);
assert.throws(() => parseSemverTag("v01.4.0"), /Invalid SemVer release tag/);

const realChangelog = readFileSync(path.join(repoRoot, "CHANGELOG.md"), "utf8");
const notes130 = buildReleaseNotes({
  tag: "refs/tags/v1.3.0",
  sha: baseSha,
  changelogMarkdown: realChangelog,
  packageVersion: "1.3.0",
  runnerDigest: validDigest,
  migratorDigest: validDigest,
});
assert.equal(notes130.includes("# Pingufunk v1.3.0"), true);
assert.equal(notes130.includes(`ghcr.io/superions/pingufunk:v1.3.0@${validDigest}`), true);
assert.equal(notes130.includes(`ghcr.io/superions/pingufunk-migrator:v1.3.0@${validDigest}`), true);
assert.equal(notes130.includes(":v1.3`, `:latest`"), true);
assert.throws(() => extractChangelogSection(realChangelog, "9.9.9"), /missing a release heading/);
assert.throws(
  () =>
    buildReleaseNotes({
      tag: "v1.3.0",
      sha: baseSha,
      changelogMarkdown: realChangelog,
      packageVersion: "1.4.0",
    }),
  /does not match package\.json version/
);

if (errors.length > 0) {
  console.error("CI workflow verification failed:");
  for (const error of errors) console.error(`  - ${error}`);
  process.exit(1);
}

console.log(
  `CI workflow and 2-tier scope verification passed (${workflowFiles.length} workflow(s) checked).`
);

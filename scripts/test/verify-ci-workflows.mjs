#!/usr/bin/env node
// Verifies Forgejo workflow references, toolchain convergence and CI scope detection.

import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import process from "node:process";

import { detectCiScope, hasPassingParentCiRun, isNonRuntimePath } from "../ci-detect-scope.mjs";

const repoRoot = path.resolve(import.meta.dirname, "../..");
const workflowsDir = path.join(repoRoot, ".forgejo/workflows");
const errors = [];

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
  if (!content.includes("yarn install --immutable")) {
    errors.push(`${relPath}: must install dependencies via yarn install --immutable`);
  }

  for (const match of content.matchAll(/(?:bash|node)\s+(scripts\/[A-Za-z0-9._/-]+)/g)) {
    const scriptRel = match[1];
    if (!existsSync(path.join(repoRoot, scriptRel))) {
      errors.push(`${relPath}: references missing script "${scriptRel}"`);
    }
  }
}

const ciContent = readFileSync(path.join(workflowsDir, "ci.yml"), "utf8");
if (!ciContent.includes("scripts/test/run.sh --tier fast --tier contract --strict")) {
  errors.push(
    ".forgejo/workflows/ci.yml: checks job must run via scripts/test/run.sh --tier fast --tier contract --strict"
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
if (!ciContent.includes("needs.scope.outputs.runtime_changed == 'true'")) {
  errors.push(
    ".forgejo/workflows/ci.yml: heavy runtime jobs must gate on needs.scope.outputs.runtime_changed == 'true'"
  );
}
if (
  !ciContent.includes("needs.checks.result == 'success'") ||
  !ciContent.includes("needs.container.result == 'skipped'")
) {
  errors.push(
    ".forgejo/workflows/ci.yml: export-public-source must require passing checks and allow skipped runtime jobs on docs-only commits"
  );
}

// Causal contract checks for scripts/ci-detect-scope.mjs
for (const nonRuntime of [
  "docs/ci-release.md",
  "todo/release-hardening.md",
  ".agents/skills/pingufunk-test-gates/SKILL.md",
  "artwork/logo.svg",
  "README.md",
  "README.de.md",
  "AGENTS.md",
  "CONTRIBUTING.md",
  "LICENSE",
]) {
  assert.equal(
    isNonRuntimePath(nonRuntime),
    true,
    `Expected non-runtime classification for "${nonRuntime}"`
  );
}

for (const runtime of [
  "src/app/api/newznab/route.ts",
  "Dockerfile",
  ".dockerignore",
  ".forgejo/workflows/ci.yml",
  "docker/media-tools/APKBUILD",
  "prisma/schema.prisma",
  "scripts/media-container-smoke.sh",
  "package.json",
  "yarn.lock",
  "test-matrix/domains/ci-container.json",
  "tests/integration/postgresql-runtime.test.ts",
  "data/shows.json",
  "public/favicon.ico",
  "../docs/escape.md",
  "",
]) {
  assert.equal(
    isNonRuntimePath(runtime),
    false,
    `Expected runtime classification for "${runtime}"`
  );
}

const baseSha = "a".repeat(40);
const headSha = "b".repeat(40);

const docsPassingParent = await detectCiScope({
  beforeSha: baseSha,
  headSha,
  gitDiffImpl: () => ["docs/ci-release.md", "todo/release-hardening.md"],
  verifyParentRunImpl: async () => ({ ok: true, reason: "parent ci.yml succeeded" }),
});
assert.equal(docsPassingParent.runtimeChanged, false);

const docsCancelledParent = await detectCiScope({
  beforeSha: baseSha,
  headSha,
  gitDiffImpl: () => ["todo/release-hardening.md"],
  verifyParentRunImpl: async () => ({
    ok: false,
    reason: "parent commit has no passing ci.yml run",
  }),
});
assert.equal(
  docsCancelledParent.runtimeChanged,
  true,
  "Docs-only push on top of an untested/cancelled parent commit must fail open"
);

const mixedScope = await detectCiScope({
  beforeSha: baseSha,
  headSha,
  gitDiffImpl: () => ["docs/ci-release.md", "Dockerfile"],
  verifyParentRunImpl: async () => ({ ok: true }),
});
assert.equal(mixedScope.runtimeChanged, true);

const initialBranch = await detectCiScope({
  beforeSha: "0".repeat(40),
  headSha,
  gitDiffImpl: () => ["docs/ci-release.md"],
  verifyParentRunImpl: async () => ({ ok: true }),
});
assert.equal(initialBranch.runtimeChanged, true);

const emptyDiff = await detectCiScope({
  beforeSha: baseSha,
  headSha,
  gitDiffImpl: () => [],
  verifyParentRunImpl: async () => ({ ok: true }),
});
assert.equal(emptyDiff.runtimeChanged, true);

const unreachableParent = await detectCiScope({
  beforeSha: baseSha,
  headSha,
  gitDiffImpl: () => {
    throw new Error("unknown revision");
  },
  verifyParentRunImpl: async () => ({ ok: true }),
});
assert.equal(unreachableParent.runtimeChanged, true);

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

if (errors.length > 0) {
  console.error("CI workflow verification failed:");
  for (const error of errors) console.error(`  - ${error}`);
  process.exit(1);
}

console.log(
  `CI workflow and scope verification passed (${workflowFiles.length} workflow(s) checked).`
);

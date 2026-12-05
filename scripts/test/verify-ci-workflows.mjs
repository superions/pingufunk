#!/usr/bin/env node
// Verifies Forgejo workflow references and toolchain convergence.

import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import process from "node:process";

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

if (errors.length > 0) {
  console.error("CI workflow verification failed:");
  for (const error of errors) console.error(`  - ${error}`);
  process.exit(1);
}

console.log(`CI workflow verification passed (${workflowFiles.length} workflow(s) checked).`);

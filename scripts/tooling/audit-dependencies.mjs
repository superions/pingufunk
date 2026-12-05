#!/usr/bin/env node
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import process from "node:process";

import { runWithProcessTreeTimeout } from "../test/process-tree-runner.mjs";
import { REPO_ROOT } from "./cli-resolve.mjs";

const DEFAULT_TIMEOUT_MS = 120_000;
const yarnRelease = resolve(REPO_ROOT, ".yarn/releases/yarn-4.19.0.cjs");
const extraArgs = process.argv.slice(2);
// Temporary --no-deprecations until M3.1 removes EOL eslint@9.x.
const auditArgs = [
  "npm",
  "audit",
  "--all",
  "--recursive",
  "--severity",
  "low",
  "--no-deprecations",
  ...extraArgs,
];

const command = existsSync(yarnRelease) ? process.execPath : "yarn";
const args = existsSync(yarnRelease) ? [yarnRelease, ...auditArgs] : auditArgs;

const result = await runWithProcessTreeTimeout(command, args, {
  cwd: REPO_ROOT,
  env: {
    ...process.env,
    NEXT_TELEMETRY_DISABLED: "1",
  },
  stdio: "inherit",
  timeoutMs: DEFAULT_TIMEOUT_MS,
});

if (result.timedOut) {
  console.error(`audit: exceeded ${DEFAULT_TIMEOUT_MS / 1000}s; process group terminated`);
}
if (result.error) {
  console.error(result.error);
}
process.exit(result.status ?? 1);

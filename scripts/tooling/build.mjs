#!/usr/bin/env node
import process from "node:process";

import { runWithProcessTreeTimeout } from "../test/process-tree-runner.mjs";
import { buildBinInvocation, REPO_ROOT, resolvePackageBin } from "./cli-resolve.mjs";
import { runPreflight } from "./preflight.mjs";

const DEFAULT_TIMEOUT_MS = 300_000;
const rawArgs = process.argv.slice(2);
const skipPreflight =
  rawArgs.includes("--skip-preflight") || process.env.PINGUFUNK_SKIP_PREFLIGHT === "1";
const nextExtraArgs = rawArgs.filter((arg) => arg !== "--skip-preflight");

if (!skipPreflight) {
  const preflight = runPreflight();
  if (!preflight.ok) {
    console.error("build: preflight failed:");
    for (const error of preflight.errors) {
      console.error(`  - ${error}`);
    }
    process.exit(1);
  }
}

const nextBin = resolvePackageBin("next", "next");
const { command, args } = buildBinInvocation(nextBin, ["build", ...nextExtraArgs]);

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
  console.error(`build: exceeded ${DEFAULT_TIMEOUT_MS / 1000}s; process group terminated`);
}
if (result.error) {
  console.error(result.error);
}
process.exit(result.status ?? 1);

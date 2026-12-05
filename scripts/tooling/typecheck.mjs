#!/usr/bin/env node
import process from "node:process";

import { runWithProcessTreeTimeout } from "../test/process-tree-runner.mjs";
import { buildBinInvocation, REPO_ROOT, resolvePackageBin } from "./cli-resolve.mjs";

const DEFAULT_TIMEOUT_MS = 120_000;
const extraArgs = process.argv.slice(2);
const tscBin = resolvePackageBin("typescript", "tsc");
const { command, args } = buildBinInvocation(tscBin, ["--noEmit", ...extraArgs]);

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
  console.error(`typecheck: exceeded ${DEFAULT_TIMEOUT_MS / 1000}s; process group terminated`);
}
if (result.error) {
  console.error(result.error);
}
process.exit(result.status ?? 1);

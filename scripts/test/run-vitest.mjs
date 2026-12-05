#!/usr/bin/env node
import { spawn } from "node:child_process";
import { resolve } from "node:path";
import process from "node:process";

import { REPO_ROOT, resolvePackageBin } from "../tooling/cli-resolve.mjs";
import { runWithProcessTreeTimeout } from "./process-tree-runner.mjs";
import {
  createVitestDiagnosticContract,
  DEFAULT_VITEST_DIAGNOSTIC_TIMEOUT_SECONDS,
  VitestDiagnosticUsageError,
} from "./vitest-diagnostic-contract.mjs";

const invocationCwd = resolve(process.env.INIT_CWD ?? REPO_ROOT);

function fail(message) {
  console.error(`vitest wrapper: ${message}`);
  process.exit(2);
}

const rawArgs = process.argv.slice(2);
const separator = rawArgs.indexOf("--");
const wrapperArgs = separator >= 0 ? rawArgs.slice(0, separator) : [];
const vitestArgs = separator >= 0 ? rawArgs.slice(separator + 1) : rawArgs;
const dryRun = wrapperArgs.includes("--dry-run");
if (wrapperArgs.some((argument) => argument !== "--dry-run")) {
  fail("only --dry-run is accepted before --");
}

const matrixSuiteId = process.env.PINGUFUNK_MATRIX_SUITE_ID || null;
let contract;
try {
  contract = createVitestDiagnosticContract(vitestArgs, { matrixSuiteId });
} catch (error) {
  if (error instanceof VitestDiagnosticUsageError) fail(error.message);
  throw error;
}

if (dryRun) {
  console.log(JSON.stringify(contract, null, 2));
  process.exit(0);
}

const vitestEntrypoint = resolvePackageBin("vitest", "vitest");
const childEnv = {
  ...process.env,
  NEXT_TELEMETRY_DISABLED: "1",
};

function runInCurrentGroup(args) {
  return new Promise((resolvePromise) => {
    const child = spawn(process.execPath, [vitestEntrypoint, ...args], {
      cwd: invocationCwd,
      env: childEnv,
      stdio: "inherit",
    });
    child.once("error", (error) => resolvePromise({ error, status: 1 }));
    child.once("close", (status, signal) => resolvePromise({ signal, status }));
  });
}

if (matrixSuiteId || !contract.boundedRun) {
  const result = await runInCurrentGroup(contract.args);
  if (result.error) console.error(result.error);
  process.exit(result.status ?? 1);
}

const result = await runWithProcessTreeTimeout(
  process.execPath,
  [vitestEntrypoint, ...contract.args],
  {
    cwd: invocationCwd,
    env: childEnv,
    stdio: "inherit",
    timeoutMs: DEFAULT_VITEST_DIAGNOSTIC_TIMEOUT_SECONDS * 1000,
  }
);

if (result.timedOut) {
  console.error(
    `vitest wrapper: exceeded ${DEFAULT_VITEST_DIAGNOSTIC_TIMEOUT_SECONDS}s; complete process group terminated`
  );
}
if (result.error) console.error(result.error);
process.exit(result.status ?? 1);

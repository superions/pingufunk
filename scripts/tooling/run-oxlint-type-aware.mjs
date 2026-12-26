#!/usr/bin/env node
// Runs Oxlint type-aware Promise/async correctness gates powered by
// oxlint-tsgolint over src/ and tests/ without incurring a Yarn startup.

import { spawn } from "node:child_process";
import { resolve } from "node:path";
import process from "node:process";

import { runWithProcessTreeTimeout } from "../test/process-tree-runner.mjs";
import { buildBinInvocation, REPO_ROOT, resolvePackageBin } from "./cli-resolve.mjs";

const DEFAULT_TIMEOUT_MS = 120_000;
const TYPE_AWARE_RULES = [
  "typescript/no-floating-promises",
  "typescript/return-await",
  "typescript/await-thenable",
  "typescript/no-misused-promises",
];

function listTrackedTsFiles() {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], {
      cwd: REPO_ROOT,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const entries = [];
    let remainder = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      const parts = `${remainder}${chunk}`.split("\0");
      remainder = parts.pop() ?? "";
      for (const part of parts) {
        if (part) entries.push(part);
      }
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    child.on("error", rejectPromise);
    child.on("close", (status) => {
      if (status !== 0) {
        rejectPromise(new Error(`git ls-files failed (${status}): ${stderr.trim()}`));
        return;
      }
      if (remainder) entries.push(remainder);
      resolvePromise(
        entries
          .filter(
            (file) =>
              (file.startsWith("src/") || file.startsWith("tests/")) &&
              /\.(?:ts|tsx|mts|cts)$/.test(file) &&
              !/\.d\.(?:ts|mts|cts)$/.test(file)
          )
          .sort()
      );
    });
  });
}

const explicitArgs = process.argv.slice(2).filter((arg) => !arg.startsWith("-"));
const targetFiles = explicitArgs.length > 0 ? explicitArgs : await listTrackedTsFiles();

if (targetFiles.length === 0) {
  console.error("oxlint type-aware: no target TypeScript files selected");
  process.exit(1);
}

const oxlintBin = resolvePackageBin("oxlint", "oxlint");
// Type-aware Promise/async checks are executed natively by oxlint-tsgolint;
// skip loading JS plugins via a minimal config so the Go checker runs at full speed.
const cliArgs = [
  "--type-aware",
  "--deny-warnings",
  "--config",
  resolve(REPO_ROOT, "scripts/tooling/oxlint-type-aware.json"),
  "-A",
  "all",
  ...TYPE_AWARE_RULES.flatMap((rule) => ["-D", rule]),
  ...targetFiles,
];
const { command, args } = buildBinInvocation(oxlintBin, cliArgs);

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
  console.error(
    `oxlint type-aware: exceeded ${DEFAULT_TIMEOUT_MS / 1000}s; process group terminated`
  );
}
if (result.error) {
  console.error(result.error);
}
if ((result.status ?? 1) !== 0) {
  process.exit(result.status ?? 1);
}

console.log(`Oxlint type-aware gates passed (${targetFiles.length} files).`);

#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import process from "node:process";

import { runWithProcessTreeTimeout } from "../test/process-tree-runner.mjs";
import { buildBinInvocation, REPO_ROOT, resolvePackageBin } from "./cli-resolve.mjs";

const DEFAULT_TIMEOUT_MS = 120_000;
const argv = process.argv.slice(2);
const fix = argv.includes("--fix");
const changedOnly = argv.includes("--changed");
const staticOnly = argv.includes("--static-only");
const formatOnly = argv.includes("--format-only");

if (staticOnly && formatOnly) {
  console.error("lint: --static-only and --format-only are mutually exclusive");
  process.exit(2);
}

function gitLines(args) {
  try {
    return execFileSync("git", args, {
      cwd: REPO_ROOT,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    })
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean);
  } catch {
    return [];
  }
}

function collectChangedFiles() {
  const combined = new Set([
    ...gitLines(["diff", "--name-only", "--cached"]),
    ...gitLines(["diff", "--name-only"]),
    ...gitLines(["diff", "--name-only", "origin/main...HEAD"]),
    ...gitLines(["ls-files", "--others", "--exclude-standard"]),
  ]);
  return [...combined].filter((rel) => existsSync(resolve(REPO_ROOT, rel)));
}

async function runBin(packageName, binName, cliArgs, label) {
  const binPath = resolvePackageBin(packageName, binName);
  const { command, args } = buildBinInvocation(binPath, cliArgs);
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
    console.error(`${label}: exceeded ${DEFAULT_TIMEOUT_MS / 1000}s; process group terminated`);
  }
  if (result.error) {
    console.error(result.error);
  }
  return result.status ?? 1;
}

const changedFiles = changedOnly ? collectChangedFiles() : null;

if (!formatOnly) {
  const lintTargets = changedFiles
    ? changedFiles.filter((file) => /^src\/.*\.(?:ts|tsx|js|jsx|mjs|cjs)$/.test(file))
    : ["src/"];

  if (lintTargets.length > 0) {
    const eslintArgs = [...(fix ? ["--fix"] : []), ...lintTargets];
    const status = await runBin("eslint", "eslint", eslintArgs, "lint");
    if (status !== 0) process.exit(status);
  } else {
    console.log("lint: no changed files in lint scope");
  }
}

if (!staticOnly) {
  const formatTargets = changedFiles
    ? changedFiles.filter((file) => /^src\/.*\.(?:ts|tsx|json|css)$/.test(file))
    : ["src/**/*.{ts,tsx,json,css}"];

  if (formatTargets.length > 0) {
    const prettierArgs = [
      ...(fix ? ["--write"] : ["--check"]),
      "--cache",
      "--ignore-unknown",
      ...formatTargets,
    ];
    const status = await runBin("prettier", "prettier", prettierArgs, "format");
    if (status !== 0) process.exit(status);
  } else {
    console.log("format: no changed files in format scope");
  }
}

#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import process from "node:process";

import { runWithProcessTreeTimeout } from "../test/process-tree-runner.mjs";
import { buildBinInvocation, REPO_ROOT, resolvePackageBin } from "./cli-resolve.mjs";

const DEFAULT_TIMEOUT_MS = 120_000;
const rawArgs = process.argv.slice(2);
const sep = rawArgs.indexOf("--");
const flagArgs = sep >= 0 ? rawArgs.slice(0, sep) : rawArgs;
const explicitFiles = sep >= 0 ? rawArgs.slice(sep + 1) : [];

const fix = flagArgs.includes("--fix");
const changedOnly = flagArgs.includes("--changed");
const oxlintOnly = flagArgs.includes("--oxlint-only") || flagArgs.includes("--static-only");
const typeAwareOnly = flagArgs.includes("--type-aware-only");
const formatOnly = flagArgs.includes("--format-only");

const selectedModes = [oxlintOnly, typeAwareOnly, formatOnly].filter(Boolean).length;
if (selectedModes > 1) {
  console.error("lint: --oxlint-only, --type-aware-only and --format-only are mutually exclusive");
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

if (!formatOnly && !typeAwareOnly) {
  const lintTargets =
    explicitFiles.length > 0
      ? explicitFiles
      : changedFiles
        ? changedFiles.filter((file) =>
            /^(?:src|tests|scripts)\/.*\.(?:ts|tsx|js|jsx|mjs|cjs)$/.test(file)
          )
        : ["src", "tests", "scripts"];

  if (lintTargets.length > 0) {
    const oxlintArgs = ["--deny-warnings", ...(fix ? ["--fix"] : []), ...lintTargets];
    const status = await runBin("oxlint", "oxlint", oxlintArgs, "oxlint");
    if (status !== 0) process.exit(status);
  } else {
    console.log("oxlint: no changed files in lint scope");
  }
}

if (typeAwareOnly || (!oxlintOnly && !formatOnly)) {
  const typeAwareTargets =
    explicitFiles.length > 0
      ? explicitFiles.filter((file) => /^(?:src|tests)\/.*\.(?:ts|tsx|mts|cts)$/.test(file))
      : changedFiles
        ? changedFiles.filter((file) => /^(?:src|tests)\/.*\.(?:ts|tsx|mts|cts)$/.test(file))
        : null;

  if (typeAwareTargets === null || typeAwareTargets.length > 0) {
    const result = await runWithProcessTreeTimeout(
      process.execPath,
      [
        resolve(REPO_ROOT, "scripts/tooling/run-oxlint-type-aware.mjs"),
        ...(typeAwareTargets ?? []),
      ],
      {
        cwd: REPO_ROOT,
        env: { ...process.env, NEXT_TELEMETRY_DISABLED: "1" },
        stdio: "inherit",
        timeoutMs: DEFAULT_TIMEOUT_MS,
      }
    );
    if ((result.status ?? 1) !== 0) process.exit(result.status ?? 1);
  } else {
    console.log("oxlint type-aware: no changed TypeScript files in scope");
  }
}

if (!oxlintOnly && !typeAwareOnly) {
  const formatTargets =
    explicitFiles.length > 0
      ? explicitFiles
      : changedFiles
        ? changedFiles
        : [
            "src",
            "tests",
            "scripts",
            "test-matrix",
            "prisma.config.ts",
            "prisma/legacy/sqlite/prisma.config.ts",
            "next.config.ts",
            "playwright.config.ts",
            "vitest.config.mts",
          ];

  if (formatTargets.length > 0) {
    const prettierArgs = [
      ...(fix ? ["--write"] : ["--check"]),
      "--cache",
      "--ignore-unknown",
      ...formatTargets,
    ];
    const status = await runBin("prettier", "prettier", prettierArgs, "prettier");
    if (status !== 0) process.exit(status);
  } else {
    console.log("prettier: no changed files in format scope");
  }
}

#!/usr/bin/env node
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import process from "node:process";

import { runWithProcessTreeTimeout } from "./test/process-tree-runner.mjs";
import { buildBinInvocation, REPO_ROOT, resolvePackageBin } from "./tooling/cli-resolve.mjs";

const USAGE = `Usage: ./scripts/pf <command> [args...]

Commands:
  preflight           Verify Node 26, lockfile parity, and generated Prisma clients
  check               Run preflight, legacy tooling guard, lint, typecheck, and data validation
  lint [flags]        Run static linter + Prettier (--fix, --changed, --static-only, --format-only)
  typecheck [args]    Run TypeScript type check directly
  validate            Validate data/*.json schemas and regex patterns using Node 26
  build [args]        Run preflight and production Next.js build
  audit [args]        Run Yarn dependency security audit
  guard               Run legacy tooling guard
  test [args]         Run Pingufunk test suite (matrix runner once M2.3 lands)
  vitest [args]       Run Vitest directly (scoped diagnostic wrapper once M2.2 lands)
  db:migrate [args]   Run database migrations via scripts/database-migrate.mjs
  db:generate         Regenerate SQLite and PostgreSQL Prisma clients
  dev [args]          Start development server via application-entrypoint.mjs
  start [args]        Start production server via application-entrypoint.mjs
`;

async function runNodeScript(scriptRelPath, args = [], timeoutMs = 300_000) {
  const result = await runWithProcessTreeTimeout(
    process.execPath,
    [resolve(REPO_ROOT, scriptRelPath), ...args],
    {
      cwd: REPO_ROOT,
      env: {
        ...process.env,
        NEXT_TELEMETRY_DISABLED: "1",
      },
      stdio: "inherit",
      timeoutMs,
    }
  );
  if (result.timedOut) {
    console.error(`pf: ${scriptRelPath} exceeded ${timeoutMs / 1000}s; process group terminated`);
  }
  if (result.error) {
    console.error(result.error);
  }
  return result.status ?? 1;
}

const [command, ...restArgs] = process.argv.slice(2);

if (!command || command === "-h" || command === "--help" || command === "help") {
  process.stdout.write(USAGE);
  process.exit(0);
}

switch (command) {
  case "preflight":
    process.exit(await runNodeScript("scripts/tooling/preflight.mjs", restArgs, 30_000));

  case "guard":
    process.exit(await runNodeScript("scripts/tooling/forbid-legacy-tooling.mjs", restArgs, 30_000));

  case "precommit": {
    const guardCode = await runNodeScript("scripts/tooling/forbid-legacy-tooling.mjs", [], 30_000);
    if (guardCode !== 0) process.exit(guardCode);
    const lintStagedBin = resolvePackageBin("lint-staged", "lint-staged");
    const invocation = buildBinInvocation(lintStagedBin, restArgs);
    const result = await runWithProcessTreeTimeout(invocation.command, invocation.args, {
      cwd: REPO_ROOT,
      env: { ...process.env, NEXT_TELEMETRY_DISABLED: "1" },
      stdio: "inherit",
      timeoutMs: 120_000,
    });
    process.exit(result.status ?? 1);
  }

  case "lint":
    process.exit(await runNodeScript("scripts/tooling/lint.mjs", restArgs, 120_000));

  case "typecheck":
    process.exit(await runNodeScript("scripts/tooling/typecheck.mjs", restArgs, 120_000));

  case "validate":
    process.exit(await runNodeScript("scripts/validate-data.ts", restArgs, 60_000));

  case "build":
    process.exit(await runNodeScript("scripts/tooling/build.mjs", restArgs, 300_000));

  case "audit":
    process.exit(await runNodeScript("scripts/tooling/audit-dependencies.mjs", restArgs, 120_000));

  case "db:migrate":
    process.exit(await runNodeScript("scripts/database-migrate.mjs", restArgs, 120_000));

  case "db:generate":
    process.exit(await runNodeScript("scripts/generate-database-clients.mjs", restArgs, 120_000));

  case "dev":
  case "start":
    process.exit(
      await runNodeScript("scripts/application-entrypoint.mjs", [command, ...restArgs], 86_400_000)
    );

  case "check": {
    for (const [label, script, args] of [
      ["preflight", "scripts/tooling/preflight.mjs", []],
      ["guard", "scripts/tooling/forbid-legacy-tooling.mjs", []],
      ["lint", "scripts/tooling/lint.mjs", restArgs],
      ["typecheck", "scripts/tooling/typecheck.mjs", []],
      ["validate", "scripts/validate-data.ts", []],
    ]) {
      const code = await runNodeScript(script, args, 120_000);
      if (code !== 0) {
        console.error(`pf check: step "${label}" failed with exit code ${code}`);
        process.exit(code);
      }
    }
    process.exit(0);
  }

  case "vitest": {
    const diagnosticWrapper = resolve(REPO_ROOT, "scripts/test/run-vitest.mjs");
    if (existsSync(diagnosticWrapper)) {
      process.exit(await runNodeScript("scripts/test/run-vitest.mjs", restArgs, 360_000));
    }
    const vitestBin = resolvePackageBin("vitest", "vitest");
    const invocation = buildBinInvocation(vitestBin, restArgs);
    const result = await runWithProcessTreeTimeout(invocation.command, invocation.args, {
      cwd: REPO_ROOT,
      env: { ...process.env, NEXT_TELEMETRY_DISABLED: "1" },
      stdio: "inherit",
      timeoutMs: 300_000,
    });
    process.exit(result.status ?? 1);
  }

  case "test": {
    const matrixRunner = resolve(REPO_ROOT, "scripts/test/run.mjs");
    if (existsSync(matrixRunner)) {
      process.exit(await runNodeScript("scripts/test/run.mjs", restArgs, 1_800_000));
    }
    const vitestBin = resolvePackageBin("vitest", "vitest");
    const invocation = buildBinInvocation(vitestBin, ["run", ...restArgs]);
    const result = await runWithProcessTreeTimeout(invocation.command, invocation.args, {
      cwd: REPO_ROOT,
      env: { ...process.env, NEXT_TELEMETRY_DISABLED: "1" },
      stdio: "inherit",
      timeoutMs: 300_000,
    });
    process.exit(result.status ?? 1);
  }

  default:
    console.error(`pf: unknown command "${command}"\n`);
    process.stderr.write(USAGE);
    process.exit(2);
}

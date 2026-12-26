#!/usr/bin/env node
import { resolve } from "node:path";
import process from "node:process";

import { runWithProcessTreeTimeout } from "./test/process-tree-runner.mjs";
import { buildBinInvocation, REPO_ROOT, resolvePackageBin } from "./tooling/cli-resolve.mjs";

const USAGE = `Usage: ./scripts/pf <command> [args...]

Commands:
  preflight           Verify Node 26, lockfile parity, and generated Prisma 7 clients
  check               Run preflight, legacy tooling guard, architecture guard, docs guard, dead-code (knip), lint, typecheck, and data validation
  precommit           Run legacy tooling guard and lint-staged on staged Git paths
  lint [flags]        Run Oxlint + oxlint-tsgolint + Prettier (--fix, --changed, --static-only, --oxlint-only, --format-only)
  typecheck [args]    Run TypeScript 7 (tsgo) type check directly
  validate            Validate data/*.json schemas and regex patterns using Node 26
  build [args]        Run preflight and production Next.js 16.5 build
  audit [args]        Run Yarn dependency security audit
  guard               Run legacy tooling guard
  test [args]         Run Pingufunk domain test matrix (scripts/test/run.mjs)
  vitest [args]       Run scoped Vitest 5 diagnostic wrapper (scripts/test/run-vitest.mjs)
  canary-sources      Run manual broadcaster contract canary (--source, --fixture, --strict, --json)
  db:migrate [args]   Run database migrations via scripts/database-migrate.mjs
  db:generate         Regenerate SQLite and PostgreSQL Prisma 7 clients and DMMF snapshots
  dev [args]          Start development server via application-entrypoint.mjs
  start [args]        Start production server via application-entrypoint.mjs
`;

async function runNodeScript(
  scriptRelPath,
  args = [],
  timeoutMs = 300_000,
  nodeFlags = [],
  extraEnv = {}
) {
  const result = await runWithProcessTreeTimeout(
    process.execPath,
    [...nodeFlags, resolve(REPO_ROOT, scriptRelPath), ...args],
    {
      cwd: REPO_ROOT,
      env: {
        ...process.env,
        NEXT_TELEMETRY_DISABLED: "1",
        ...extraEnv,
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
    process.exit(
      await runNodeScript("scripts/tooling/forbid-legacy-tooling.mjs", restArgs, 30_000)
    );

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
    process.exit(
      await runNodeScript("scripts/validate-data.ts", restArgs, 60_000, [
        "--disable-warning=MODULE_TYPELESS_PACKAGE_JSON",
      ])
    );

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
    for (const [label, script, args, nodeFlags] of [
      ["preflight", "scripts/tooling/preflight.mjs", [], []],
      ["guard", "scripts/tooling/forbid-legacy-tooling.mjs", [], []],
      ["architecture", "scripts/tooling/verify-architecture-boundaries.mjs", [], []],
      ["docs", "scripts/tooling/verify-docs-contracts.mjs", [], []],
      ["dead-code", "node_modules/knip/bin/knip.js", [], []],
      ["lint", "scripts/tooling/lint.mjs", restArgs, []],
      ["typecheck", "scripts/tooling/typecheck.mjs", [], []],
      [
        "validate",
        "scripts/validate-data.ts",
        [],
        ["--disable-warning=MODULE_TYPELESS_PACKAGE_JSON"],
      ],
    ]) {
      const code = await runNodeScript(script, args, 120_000, nodeFlags);
      if (code !== 0) {
        console.error(`pf check: step "${label}" failed with exit code ${code}`);
        process.exit(code);
      }
    }
    process.exit(0);
  }

  case "vitest":
    process.exit(await runNodeScript("scripts/test/run-vitest.mjs", restArgs, 360_000));

  case "test":
    process.exit(await runNodeScript("scripts/test/run.mjs", restArgs, 1_800_000));

  case "canary-sources":
    process.exit(
      await runNodeScript(
        "scripts/tooling/canary-sources.mjs",
        restArgs,
        120_000,
        [
          "--disable-warning=MODULE_TYPELESS_PACKAGE_JSON",
          "--import",
          resolve(REPO_ROOT, "tests/fixtures/node-ts-alias-hook.mjs"),
        ],
        { PINGUFUNK_WRITES_ENABLED: "0" }
      )
    );

  default:
    console.error(`pf: unknown command "${command}"\n`);
    process.stderr.write(USAGE);
    process.exit(2);
}

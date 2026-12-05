#!/usr/bin/env node
import { existsSync, readFileSync, statSync } from "node:fs";
import { resolve } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const REPO_ROOT = resolve(import.meta.dirname, "../..");
const REQUIRED_NODE_MAJOR = 26;
const STALE_TOLERANCE_MS = 1_000;

/**
 * Parse Yarn Berry yarn.lock into a map of descriptor -> resolved version.
 * Handles single and multi-descriptor stanza headers cleanly.
 */
export function parseYarnLockVersions(lockContent) {
  const versions = new Map();
  let currentDescriptors = [];

  for (const rawLine of lockContent.split(/\r?\n/)) {
    if (!rawLine || rawLine.startsWith("#")) continue;

    if (!rawLine.startsWith(" ")) {
      if (rawLine.endsWith(":") && !rawLine.startsWith("__metadata")) {
        const header = rawLine.slice(0, -1).trim();
        const unquoted =
          header.startsWith('"') && header.endsWith('"') ? header.slice(1, -1) : header;
        currentDescriptors = unquoted
          .split(/,\s*/)
          .map((item) => item.trim().replace(/^"|"$/g, ""))
          .filter(Boolean);
      } else {
        currentDescriptors = [];
      }
      continue;
    }

    if (currentDescriptors.length > 0) {
      const versionMatch = rawLine.match(/^  version:\s*["']?([^"'\s]+)["']?\s*$/);
      if (versionMatch) {
        const version = versionMatch[1];
        for (const descriptor of currentDescriptors) {
          versions.set(descriptor, version);
        }
        currentDescriptors = [];
      }
    }
  }

  return versions;
}

function expectedPrismaClientPaths(repoRoot) {
  const pgSchemaPath = resolve(repoRoot, "prisma/schema.prisma");
  const sqliteSchemaPath = resolve(repoRoot, "prisma/legacy/sqlite/schema.prisma");
  const pgSchema = existsSync(pgSchemaPath) ? readFileSync(pgSchemaPath, "utf8") : "";
  const isPrisma7 = /provider\s*=\s*"prisma-client"/.test(pgSchema);

  if (isPrisma7) {
    return [
      {
        label: "PostgreSQL Prisma 7 client",
        schemaPath: pgSchemaPath,
        candidates: [
          resolve(repoRoot, "generated/postgresql/client.ts"),
          resolve(repoRoot, "generated/postgresql/client.js"),
        ],
      },
      {
        label: "PostgreSQL Prisma 7 DMMF snapshot",
        schemaPath: pgSchemaPath,
        candidates: [resolve(repoRoot, "generated/postgresql/dmmf.json")],
      },
      {
        label: "SQLite Prisma 7 client",
        schemaPath: sqliteSchemaPath,
        candidates: [
          resolve(repoRoot, "generated/sqlite/client.ts"),
          resolve(repoRoot, "generated/sqlite/client.js"),
        ],
      },
      {
        label: "SQLite Prisma 7 DMMF snapshot",
        schemaPath: sqliteSchemaPath,
        candidates: [resolve(repoRoot, "generated/sqlite/dmmf.json")],
      },
      {
        label: "generated ESM package marker",
        schemaPath: pgSchemaPath,
        candidates: [resolve(repoRoot, "generated/package.json")],
        checkMtime: false,
      },
    ];
  }

  return [
    {
      label: "PostgreSQL Prisma client",
      schemaPath: pgSchemaPath,
      candidates: [resolve(repoRoot, "node_modules/.prisma/client/index.js")],
    },
    {
      label: "SQLite Prisma client",
      schemaPath: sqliteSchemaPath,
      candidates: [resolve(repoRoot, "generated/sqlite/index.js")],
    },
  ];
}

/**
 * Verify Node.js version, yarn.lock <-> node_modules parity, and Prisma client
 * presence/freshness before running local or CI checks.
 */
export function runPreflight({
  repoRoot = REPO_ROOT,
  env = process.env,
  nodeVersion = process.versions.node,
} = {}) {
  const errors = [];
  const major = Number(String(nodeVersion).split(".")[0]);

  if (env.PINGUFUNK_IGNORE_NODE_VERSION !== "1" && major !== REQUIRED_NODE_MAJOR) {
    errors.push(
      `Node.js ${REQUIRED_NODE_MAJOR}.x required (found v${nodeVersion}). Set PINGUFUNK_IGNORE_NODE_VERSION=1 only for emergency lockfile maintenance.`
    );
  }

  const pkgPath = resolve(repoRoot, "package.json");
  const lockPath = resolve(repoRoot, "yarn.lock");
  const nodeModulesPath = resolve(repoRoot, "node_modules");

  if (!existsSync(pkgPath)) {
    errors.push("Missing package.json");
  }
  if (!existsSync(lockPath)) {
    errors.push("Missing yarn.lock; run yarn install to generate the lockfile.");
  }
  if (!existsSync(nodeModulesPath)) {
    errors.push("Missing node_modules; run yarn install --immutable.");
  }

  if (errors.length === 0) {
    const pkg = JSON.parse(readFileSync(pkgPath, "utf8"));
    const lockVersions = parseYarnLockVersions(readFileSync(lockPath, "utf8"));
    const directDeps = {
      ...pkg.dependencies,
      ...pkg.devDependencies,
    };

    for (const [name, rawRange] of Object.entries(directDeps)) {
      if (
        typeof rawRange !== "string" ||
        rawRange.startsWith("file:") ||
        rawRange.startsWith("portal:")
      ) {
        continue;
      }
      const descriptor = `${name}@npm:${rawRange}`;
      const lockedVersion = lockVersions.get(descriptor);
      const installedPkgPath = resolve(nodeModulesPath, name, "package.json");

      if (!existsSync(installedPkgPath)) {
        errors.push(
          `Dependency "${name}" is missing from node_modules (expected ${lockedVersion ?? rawRange}); run yarn install --immutable.`
        );
        continue;
      }

      if (!lockedVersion) {
        errors.push(
          `Lockfile drift: "${descriptor}" in package.json is missing from yarn.lock; run yarn install.`
        );
        continue;
      }

      const installedVersion = JSON.parse(readFileSync(installedPkgPath, "utf8")).version;
      if (installedVersion !== lockedVersion) {
        errors.push(
          `Lockfile/node_modules drift for "${name}": yarn.lock expects ${lockedVersion}, node_modules has ${installedVersion}; run yarn install --immutable.`
        );
      }
    }

    for (const client of expectedPrismaClientPaths(repoRoot)) {
      const existingEntry = client.candidates.find((candidate) => existsSync(candidate));
      if (!existingEntry) {
        errors.push(
          `Missing generated ${client.label} (${client.candidates[0]}); run ./scripts/pf db:generate.`
        );
        continue;
      }
      if (client.checkMtime !== false && existsSync(client.schemaPath)) {
        const schemaMtime = statSync(client.schemaPath).mtimeMs;
        const clientMtime = statSync(existingEntry).mtimeMs;
        if (schemaMtime - clientMtime > STALE_TOLERANCE_MS) {
          errors.push(
            `Stale generated ${client.label}: ${client.schemaPath} is newer than ${existingEntry}; run ./scripts/pf db:generate.`
          );
        }
      }
    }
  }

  return {
    ok: errors.length === 0,
    errors,
    nodeVersion,
  };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  const result = runPreflight();
  if (!result.ok) {
    console.error("Pingufunk preflight failed:");
    for (const error of result.errors) {
      console.error(`  - ${error}`);
    }
    process.exit(1);
  }
  console.log(
    `Pingufunk preflight passed (Node v${result.nodeVersion}, lockfile parity & Prisma clients verified).`
  );
}

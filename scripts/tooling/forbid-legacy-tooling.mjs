#!/usr/bin/env node
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const REPO_ROOT = resolve(import.meta.dirname, "../..");

export const FORBIDDEN_FILES = [
  "package-lock.json",
  "eslint.config.mjs",
  "tools/minimatch-compat",
  ".npmrc",
  "tailwind.config.ts",
];

export const FORBIDDEN_DEPENDENCIES = [
  "eslint",
  "eslint-config-next",
  "eslint-config-prettier",
  "minimatch",
  "tsx",
  "autoprefixer",
];

export const PROTECTED_RUNTIME_SCRIPTS = [
  "scripts/application-entrypoint.mjs",
  "scripts/check-database-schema.mjs",
  "scripts/check-postgresql-schema.mjs",
  "scripts/check-sqlite-schema.mjs",
  "scripts/create-prisma-client.mjs",
  "scripts/database-auto-migrate.mjs",
  "scripts/database-config.mjs",
  "scripts/database-migrate.mjs",
  "scripts/download-directories.mjs",
  "scripts/generate-database-clients.mjs",
  "scripts/load-database-environment.mjs",
  "scripts/migrate-entrypoint.sh",
  "scripts/postgresql-import.mjs",
  "scripts/postgresql-migration-cli.mjs",
  "scripts/postgresql-preflight.mjs",
  "scripts/postgresql-prepare.mjs",
  "scripts/postgresql-row-transform.mjs",
  "scripts/postgresql-run-manifest.mjs",
  "scripts/postgresql-snapshot.mjs",
  "scripts/postgresql-transport.mjs",
  "scripts/postgresql-verify.mjs",
  "scripts/resolve-database-url.mjs",
  "scripts/sqlite-baseline.mjs",
  "scripts/sqlite-schema.mjs",
];

const DIRECT_NPM_OR_NPX_RE =
  /(?:^|[;&|(\s])(?:npx\s+|(?<!yarn\s)npm\s+(?:ci|install|run|exec|test|audit|i)\b)/;

function listFiles(dirPath, predicate) {
  if (!existsSync(dirPath)) return [];
  return readdirSync(dirPath, { withFileTypes: true })
    .filter((entry) => entry.isFile() && predicate(entry.name))
    .map((entry) => resolve(dirPath, entry.name));
}

function activeToolingFiles(repoRoot) {
  const candidates = [
    resolve(repoRoot, "Dockerfile"),
    resolve(repoRoot, ".husky/pre-commit"),
    resolve(repoRoot, "scripts/pf"),
    resolve(repoRoot, "scripts/pf.mjs"),
    ...listFiles(resolve(repoRoot, ".forgejo/workflows"), (name) => /\.ya?ml$/.test(name)),
    ...listFiles(
      resolve(repoRoot, "scripts/tooling"),
      (name) =>
        /\.(?:sh|mjs|ts)$/.test(name) &&
        name !== "forbid-legacy-tooling.mjs" &&
        !name.endsWith(".test.mjs")
    ),
    ...listFiles(
      resolve(repoRoot, "scripts/test"),
      (name) => /\.(?:sh|mjs|ts)$/.test(name) && !name.endsWith(".test.mjs")
    ),
    ...listFiles(resolve(repoRoot, "scripts"), (name) => /^ci-.*\.sh$/.test(name)),
  ];
  return candidates.filter((filePath) => existsSync(filePath));
}

/**
 * Hard gate guarding against legacy package-manager/ESLint regressions, direct
 * npm/npx invocations in active tooling/workflows, and broken container script paths.
 */
export function checkLegacyTooling({ repoRoot = REPO_ROOT } = {}) {
  const errors = [];

  for (const relPath of FORBIDDEN_FILES) {
    if (existsSync(resolve(repoRoot, relPath))) {
      errors.push(`Forbidden legacy artifact present: ${relPath}`);
    }
  }

  for (const relPath of PROTECTED_RUNTIME_SCRIPTS) {
    if (!existsSync(resolve(repoRoot, relPath))) {
      errors.push(`Protected container runtime/migration script missing: ${relPath}`);
    }
  }

  const pkgPath = resolve(repoRoot, "package.json");
  if (existsSync(pkgPath)) {
    const pkg = JSON.parse(readFileSync(pkgPath, "utf8"));
    if ("overrides" in pkg) {
      errors.push('package.json must not contain npm-only "overrides"; use Yarn "resolutions"');
    }
    if (pkg.packageManager !== "yarn@4.19.0") {
      errors.push(
        `package.json packageManager must be "yarn@4.19.0", found "${pkg.packageManager ?? ""}"`
      );
    }
    const allDeps = {
      ...pkg.dependencies,
      ...pkg.devDependencies,
    };
    for (const forbiddenDep of FORBIDDEN_DEPENDENCIES) {
      if (forbiddenDep in allDeps) {
        errors.push(`Forbidden legacy dependency in package.json: ${forbiddenDep}`);
      }
    }
    for (const [scriptName, scriptCommand] of Object.entries(pkg.scripts ?? {})) {
      if (typeof scriptCommand === "string" && DIRECT_NPM_OR_NPX_RE.test(scriptCommand)) {
        errors.push(
          `package.json script "${scriptName}" invokes npm/npx directly: ${scriptCommand}`
        );
      }
    }
  }

  for (const filePath of activeToolingFiles(repoRoot)) {
    const relPath = filePath.slice(repoRoot.length + 1);
    const lines = readFileSync(filePath, "utf8").split(/\r?\n/);
    for (let index = 0; index < lines.length; index += 1) {
      const trimmed = lines[index].trim();
      if (
        !trimmed ||
        trimmed.startsWith("#") ||
        trimmed.startsWith("//") ||
        trimmed.startsWith("*")
      ) {
        continue;
      }
      if (DIRECT_NPM_OR_NPX_RE.test(trimmed)) {
        errors.push(`${relPath}:${index + 1} invokes npm/npx directly: ${trimmed}`);
      }
    }
  }

  return { ok: errors.length === 0, errors };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  const result = checkLegacyTooling();
  if (!result.ok) {
    console.error("Legacy tooling guard failed:");
    for (const error of result.errors) {
      console.error(`  - ${error}`);
    }
    process.exit(1);
  }
  console.log("Legacy tooling guard passed.");
}

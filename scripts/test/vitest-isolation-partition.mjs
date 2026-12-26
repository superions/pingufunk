import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, posix, relative, resolve } from "node:path";

const IGNORED_DIRS = new Set([
  ".git",
  ".next",
  ".vitest",
  "build",
  "coverage",
  "dist",
  "generated",
  "node_modules",
  "out",
  "output",
]);

// Excludes .tsx/.jsx specs intentionally so UI tests run exclusively in the happy-dom `unit-ui` project.
const SPEC_FILE_RE = /\.(?:spec|test)\.[cm]?[jt]s$/;

/**
 * Detects unit tests that mutate module registries, globals, or process.env
 * and therefore require per-file Vitest isolation (`isolate: true`).
 * Pure tests without these patterns share worker module graphs (`isolate: false`).
 */
export const ISOLATION_REQUIRED_PATTERN =
  /\bvi\.(?:mock|doMock|unmock|resetModules|importActual|importMock|stubGlobal|stubEnv|unstubAllEnvs|unstubAllGlobals)\b|\bObject\.defineProperty\s*\(\s*(?:globalThis|window|navigator|document)\b|\b(?:globalThis|window)\.[A-Za-z_$][\w$]*\s*=|\bprocess\.env\.[A-Za-z_$][\w$]*\s*=|\bdelete\s+process\.env\./;

function walkSpecFiles(absDir, rootDir, out) {
  if (!existsSync(absDir)) return;
  for (const entry of readdirSync(absDir, { withFileTypes: true })) {
    if (IGNORED_DIRS.has(entry.name)) continue;
    const absPath = join(absDir, entry.name);
    if (entry.isDirectory()) {
      walkSpecFiles(absPath, rootDir, out);
    } else if (SPEC_FILE_RE.test(entry.name)) {
      out.push(relative(rootDir, absPath).split("\\").join(posix.sep));
    }
  }
}

/**
 * Scans `scanDirs` (relative to `rootDir`) and returns sorted root-relative
 * POSIX paths of test files that require `isolate: true`.
 */
export function findIsolatedSpecFiles(rootDir, scanDirs) {
  const candidates = [];
  for (const dir of scanDirs) {
    walkSpecFiles(resolve(rootDir, dir), rootDir, candidates);
  }
  const isolated = [];
  for (const relPath of candidates) {
    const source = readFileSync(resolve(rootDir, relPath), "utf8");
    if (ISOLATION_REQUIRED_PATTERN.test(source)) {
      isolated.push(relPath);
    }
  }
  isolated.sort();
  return isolated;
}

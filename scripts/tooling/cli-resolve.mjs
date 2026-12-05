import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";

export const REPO_ROOT = resolve(import.meta.dirname, "../..");

/**
 * Resolve the installed CLI entrypoint of a pinned package directly from
 * node_modules without incurring a nested package-manager startup.
 */
export function resolvePackageBin(packageName, binName = packageName) {
  const require = createRequire(resolve(REPO_ROOT, "package.json"));
  const pkgJsonPath = require.resolve(`${packageName}/package.json`);
  const pkgJson = JSON.parse(readFileSync(pkgJsonPath, "utf8"));
  const binField = pkgJson.bin;
  const relativeBin =
    typeof binField === "string"
      ? binField
      : binField && typeof binField === "object"
        ? binField[binName]
        : null;
  if (!relativeBin) {
    throw new Error(`Installed package "${packageName}" has no "${binName}" CLI entrypoint`);
  }
  return resolve(dirname(pkgJsonPath), relativeBin);
}

/**
 * Return command + prefix arguments for invoking a resolved CLI binary.
 * JavaScript entrypoints run through process.execPath; native executables run directly.
 */
export function buildBinInvocation(binPath, args = []) {
  if (/\.(?:[cm]?js)$/.test(binPath)) {
    return { command: process.execPath, args: [binPath, ...args] };
  }
  return { command: binPath, args };
}

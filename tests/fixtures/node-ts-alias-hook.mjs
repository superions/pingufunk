import { existsSync } from "node:fs";
import { registerHooks } from "node:module";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const REPO_ROOT = resolve(import.meta.dirname, "../..");
const SRC_ROOT = resolve(REPO_ROOT, "src");

function resolveTsCandidate(basePath) {
  if (existsSync(`${basePath}.ts`)) return `${basePath}.ts`;
  if (existsSync(`${basePath}.tsx`)) return `${basePath}.tsx`;
  if (existsSync(resolve(basePath, "index.ts"))) return resolve(basePath, "index.ts");
  if (existsSync(resolve(basePath, "index.js"))) return resolve(basePath, "index.js");
  if (existsSync(resolve(basePath, "index.mjs"))) return resolve(basePath, "index.mjs");
  return null;
}

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith("@/")) {
      const candidate = resolveTsCandidate(resolve(SRC_ROOT, specifier.slice(2)));
      if (candidate) {
        return { url: pathToFileURL(candidate).href, shortCircuit: true };
      }
    }
    if (
      (specifier.startsWith("./") || specifier.startsWith("../")) &&
      context.parentURL?.startsWith("file://")
    ) {
      const parentDir = dirname(fileURLToPath(context.parentURL));
      const direct = resolve(parentDir, specifier);
      if (!existsSync(direct) || (!/\.[a-z0-9]+$/i.test(specifier) && existsSync(direct))) {
        const candidate = resolveTsCandidate(direct);
        if (candidate) {
          return { url: pathToFileURL(candidate).href, shortCircuit: true };
        }
      }
    }
    return nextResolve(specifier, context);
  },
});

#!/usr/bin/env node
/**
 * Pingufunk 4-pillar & layer architecture boundary guard.
 *
 * Enforces:
 * 1. Zero files under `src/services/` (permanently dissolved).
 * 2. Directed layer/pillar import boundaries across `src/**\/*.{ts,tsx}`:
 *    - `types`         -> `types`
 *    - `lib`           -> `lib`, `types`
 *    - `metadata`      -> `lib`, `types`, `metadata`
 *    - `inventory`     -> `lib`, `types`, `metadata`, `inventory`
 *    - `catalogue`     -> `lib`, `types`, `catalogue`
 *    - `sources`       -> `lib`, `types`, `metadata`, `sources`
 *    - `transports`    -> `lib`, `types`, `sources`, `transports`
 *    - `server`        -> `lib`, `types`, `metadata`, `catalogue`, `inventory`, `sources`, `matching`, `orchestration`, `transports`, `server`
 *    - `orchestration` -> `lib`, `types`, `metadata`, `inventory`, `catalogue`, `sources`, `matching`, `orchestration`
 *    - `downloads`     -> `lib`, `types`, `inventory`, `matching`, `orchestration`, `server`, `downloads`
 *    - `matching` / `protocol` / `server` -> never `app`
 */
import fs from "node:fs";
import path from "node:path";
import process from "node:process";

function parseRootArg(argv) {
  const idx = argv.indexOf("--root");
  if (idx !== -1 && argv[idx + 1]) {
    return path.resolve(argv[idx + 1]);
  }
  return process.cwd();
}

const ROOT = parseRootArg(process.argv.slice(2));
const SRC_ROOT = path.join(ROOT, "src");

const ALLOWED_TARGETS = {
  types: new Set(["types"]),
  lib: new Set(["lib", "types"]),
  metadata: new Set(["lib", "types", "metadata"]),
  inventory: new Set(["lib", "types", "metadata", "inventory"]),
  catalogue: new Set(["lib", "types", "catalogue"]),
  sources: new Set(["lib", "types", "metadata", "sources"]),
  transports: new Set(["lib", "types", "sources", "transports"]),
  server: new Set([
    "lib",
    "types",
    "metadata",
    "catalogue",
    "inventory",
    "sources",
    "matching",
    "orchestration",
    "transports",
    "server",
  ]),
  orchestration: new Set([
    "lib",
    "types",
    "metadata",
    "inventory",
    "catalogue",
    "sources",
    "matching",
    "orchestration",
  ]),
  downloads: new Set([
    "lib",
    "types",
    "inventory",
    "matching",
    "orchestration",
    "server",
    "downloads",
  ]),
};

const ALLOWED_EXACT_PATHS = {};

const NO_APP_LAYERS = new Set([
  "types",
  "lib",
  "metadata",
  "inventory",
  "catalogue",
  "sources",
  "transports",
  "matching",
  "protocol",
  "downloads",
  "orchestration",
  "server",
]);

function walkFiles(dir) {
  if (!fs.existsSync(dir)) return [];
  const results = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...walkFiles(full));
    } else if (/\.(ts|tsx|mts|cts|js|mjs|cjs)$/.test(entry.name)) {
      results.push(full);
    }
  }
  return results;
}

function normalizeSpecToSrcRel(spec, fileRelFromSrc) {
  if (spec.startsWith("@/")) {
    return spec.slice(2).replace(/\.(ts|tsx|mts|cts|js|mjs)$/, "");
  }
  if (spec.startsWith("./") || spec.startsWith("../")) {
    const joined = path.posix.normalize(path.posix.join(path.posix.dirname(fileRelFromSrc), spec));
    if (joined.startsWith("..")) return null; // external to src/ (e.g. generated/)
    return joined.replace(/\.(ts|tsx|mts|cts|js|mjs)$/, "");
  }
  return null;
}

function extractImportSpecifiers(source) {
  // Strip block and single-line comments to avoid false positives in JSDoc examples.
  const stripped = source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
  const specs = [];
  const patterns = [
    /\b(?:import|export)\s+(?:type\s+)?[\s\S]*?\sfrom\s*(["'])([^"']+)\1/g,
    /\bimport\s*(["'])([^"']+)\1/g,
    /\bimport\s*\(\s*(["'])([^"']+)\1\s*\)/g,
  ];
  for (const pattern of patterns) {
    for (const match of stripped.matchAll(pattern)) {
      specs.push(match[2]);
    }
  }
  return specs;
}

const violations = [];

// 1. Forbid src/services/ entirely.
const servicesDir = path.join(SRC_ROOT, "services");
if (fs.existsSync(servicesDir)) {
  const legacyFiles = walkFiles(servicesDir);
  if (legacyFiles.length > 0) {
    for (const f of legacyFiles) {
      violations.push(
        `Forbidden legacy directory src/services/: ${path.relative(ROOT, f).replaceAll(path.sep, "/")}`
      );
    }
  } else {
    violations.push("Forbidden legacy directory src/services/ still exists (remove empty dir).");
  }
}

// 2. Scan production TS/TSX modules under src/.
const allSrcFiles = walkFiles(SRC_ROOT).filter((file) => {
  const rel = path.relative(SRC_ROOT, file).replaceAll(path.sep, "/");
  return /\.(ts|tsx)$/.test(rel) && !/\.test\.tsx?$/.test(rel);
});

for (const absFile of allSrcFiles) {
  const relFromSrc = path.relative(SRC_ROOT, absFile).replaceAll(path.sep, "/");
  const sourceLayer = relFromSrc.split("/")[0];
  const content = fs.readFileSync(absFile, "utf8");
  const specs = extractImportSpecifiers(content);

  for (const spec of specs) {
    const targetSrcRel = normalizeSpecToSrcRel(spec, relFromSrc);
    if (!targetSrcRel) continue;
    const targetLayer = targetSrcRel.split("/")[0];

    if (targetLayer === "services") {
      violations.push(`src/${relFromSrc} imports forbidden legacy layer "${spec}"`);
      continue;
    }

    if (NO_APP_LAYERS.has(sourceLayer) && targetLayer === "app") {
      violations.push(`src/${relFromSrc} (${sourceLayer}) must not import app layer "${spec}"`);
      continue;
    }

    const allowedLayers = ALLOWED_TARGETS[sourceLayer];
    if (allowedLayers && !allowedLayers.has(targetLayer)) {
      const exactAllowed = ALLOWED_EXACT_PATHS[sourceLayer];
      if (exactAllowed && exactAllowed.has(targetSrcRel)) {
        continue;
      }
      violations.push(
        `src/${relFromSrc} (${sourceLayer}) illegally imports ${targetLayer} ("${spec}")`
      );
    }
  }
}

if (violations.length > 0) {
  console.error(`Architecture boundary check failed (${violations.length} violation(s)):`);
  for (const v of violations) {
    console.error(`  - ${v}`);
  }
  process.exit(1);
}

console.log(
  `Architecture boundary guard passed (${allSrcFiles.length} production files scanned, 0 violations, src/services absent).`
);

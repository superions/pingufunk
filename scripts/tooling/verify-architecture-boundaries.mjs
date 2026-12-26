#!/usr/bin/env node
/**
 * Pingufunk 4-pillar & 15-layer directed acyclic architecture guard.
 *
 * Enforces:
 * 1. Zero files under `src/services/` (permanently dissolved).
 * 2. Positive `ALLOWED_TARGETS` for all 15 non-`app` layers under `src/`:
 *    `types`, `lib`, `metadata`, `catalogue`, `inventory`, `sources`,
 *    `matching`, `orchestration`, `transports`, `server`, `downloads`,
 *    `protocol`, `contexts`, `hooks`, `components` (0 `ALLOWED_EXACT_PATHS`).
 * 3. Deterministic Layer-level and File-level DFS cycle detection across `src/`.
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
  lib: new Set(["types", "lib"]),
  metadata: new Set(["types", "lib", "metadata"]),
  catalogue: new Set(["types", "lib", "catalogue"]),
  inventory: new Set(["types", "lib", "metadata", "inventory"]),
  sources: new Set(["types", "lib", "metadata", "sources"]),
  matching: new Set(["types", "lib", "metadata", "catalogue", "inventory", "sources", "matching"]),
  orchestration: new Set([
    "types",
    "lib",
    "metadata",
    "catalogue",
    "inventory",
    "sources",
    "matching",
    "orchestration",
  ]),
  transports: new Set(["types", "lib", "sources", "transports"]),
  server: new Set([
    "types",
    "lib",
    "metadata",
    "catalogue",
    "inventory",
    "sources",
    "matching",
    "orchestration",
    "transports",
    "server",
  ]),
  downloads: new Set([
    "types",
    "lib",
    "inventory",
    "matching",
    "orchestration",
    "server",
    "downloads",
  ]),
  protocol: new Set([
    "types",
    "lib",
    "metadata",
    "catalogue",
    "inventory",
    "sources",
    "matching",
    "orchestration",
    "downloads",
    "protocol",
  ]),
  contexts: new Set(["types", "lib", "contexts"]),
  hooks: new Set(["types", "lib", "contexts", "hooks"]),
  components: new Set(["types", "lib", "contexts", "hooks", "components"]),
};

const ALLOWED_EXACT_PATHS = {};

const PRIVATE_SOURCE_MODULE_RE = /^sources\/(?:ard|zdf|arte|srf|orf|youtube|generic)(?:\/|$)/;
const CLIENT_FORBIDDEN_NODE_BUILTINS = new Set([
  "fs",
  "fs/promises",
  "child_process",
  "crypto",
  "path",
  "os",
  "net",
  "http",
  "https",
  "stream",
  "zlib",
  "sqlite",
]);

function isUseClientModule(source) {
  const leading = source.replace(/^(?:\s|\/\*[\s\S]*?\*\/|\/\/[^\n]*\n)*/g, "");
  return /^["']use client["']\s*;?/.test(leading);
}

function isForbiddenClientImport(spec, targetSrcRel) {
  if (spec.startsWith("node:") || CLIENT_FORBIDDEN_NODE_BUILTINS.has(spec)) return true;
  if (spec.includes("/generated/") || spec.startsWith("generated/")) return true;
  if (spec.includes("/scripts/") || spec.startsWith("scripts/")) return true;
  if (targetSrcRel === "lib/db" || targetSrcRel?.startsWith("server/")) return true;
  return false;
}

const NO_APP_LAYERS = new Set(Object.keys(ALLOWED_TARGETS));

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

function resolveTargetFile(targetSrcRel, knownFiles) {
  for (const candidate of [
    targetSrcRel,
    `${targetSrcRel}.ts`,
    `${targetSrcRel}.tsx`,
    `${targetSrcRel}/index.ts`,
    `${targetSrcRel}/index.tsx`,
  ]) {
    if (knownFiles.has(candidate)) return candidate;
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

function canonicalCycleKey(cycleNodes) {
  // cycleNodes ends with a repeat of cycleNodes[0]; rotate core so lexicographically smallest is first.
  const core = cycleNodes.slice(0, -1);
  let minIdx = 0;
  for (let i = 1; i < core.length; i++) {
    if (core[i] < core[minIdx]) minIdx = i;
  }
  const rotated = [...core.slice(minIdx), ...core.slice(0, minIdx), core[minIdx]];
  return rotated.join(" -> ");
}

function detectCycles(graph) {
  const nodes = [...graph.keys()].sort();
  const state = new Map(); // 0=unvisited, 1=visiting, 2=visited
  const stack = [];
  const found = new Set();

  function dfs(node) {
    state.set(node, 1);
    stack.push(node);
    const neighbors = [...(graph.get(node) ?? [])].sort();
    for (const next of neighbors) {
      const nextState = state.get(next) ?? 0;
      if (nextState === 1) {
        const idx = stack.indexOf(next);
        if (idx !== -1) {
          found.add(canonicalCycleKey([...stack.slice(idx), next]));
        }
      } else if (nextState === 0) {
        dfs(next);
      }
    }
    stack.pop();
    state.set(node, 2);
  }

  for (const node of nodes) {
    if ((state.get(node) ?? 0) === 0) {
      dfs(node);
    }
  }
  return [...found].sort();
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
const allSrcFiles = walkFiles(SRC_ROOT)
  .filter((file) => {
    const rel = path.relative(SRC_ROOT, file).replaceAll(path.sep, "/");
    return /\.(ts|tsx)$/.test(rel) && !/\.test\.tsx?$/.test(rel);
  })
  .sort();

const knownFiles = new Set(
  allSrcFiles.map((file) => path.relative(SRC_ROOT, file).replaceAll(path.sep, "/"))
);
const fileGraph = new Map();
const layerGraph = new Map();

for (const absFile of allSrcFiles) {
  const relFromSrc = path.relative(SRC_ROOT, absFile).replaceAll(path.sep, "/");
  const isLayeredFile = relFromSrc.includes("/");
  const sourceLayer = isLayeredFile ? relFromSrc.split("/")[0] : null;
  if (!fileGraph.has(relFromSrc)) fileGraph.set(relFromSrc, new Set());
  if (sourceLayer && !layerGraph.has(sourceLayer)) layerGraph.set(sourceLayer, new Set());

  const content = fs.readFileSync(absFile, "utf8");
  const isClient = isUseClientModule(content);
  const specs = extractImportSpecifiers(content);

  for (const spec of specs) {
    const targetSrcRel = normalizeSpecToSrcRel(spec, relFromSrc);
    if (isClient && isForbiddenClientImport(spec, targetSrcRel)) {
      violations.push(
        `Client component src/${relFromSrc} must not import server-only module "${spec}"`
      );
    }
    if (!targetSrcRel) continue;
    const targetLayer = targetSrcRel.split("/")[0];

    const resolvedFile = resolveTargetFile(targetSrcRel, knownFiles);
    if (resolvedFile && resolvedFile !== relFromSrc) {
      fileGraph.get(relFromSrc).add(resolvedFile);
    }
    if (sourceLayer && targetLayer && sourceLayer !== targetLayer) {
      layerGraph.get(sourceLayer).add(targetLayer);
    }

    if (targetLayer === "services") {
      violations.push(`src/${relFromSrc} imports forbidden legacy layer "${spec}"`);
      continue;
    }

    if (sourceLayer && NO_APP_LAYERS.has(sourceLayer) && targetLayer === "app") {
      violations.push(`src/${relFromSrc} (${sourceLayer}) must not import app layer "${spec}"`);
      continue;
    }

    if (sourceLayer !== "sources" && PRIVATE_SOURCE_MODULE_RE.test(targetSrcRel)) {
      violations.push(
        `src/${relFromSrc} (${sourceLayer ?? "root"}) must not import private source module "${spec}" (use @/sources/registry or a top-level @/sources/* facade)`
      );
      continue;
    }

    const allowedLayers = sourceLayer ? ALLOWED_TARGETS[sourceLayer] : undefined;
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

// 3. Enforce acyclic layer graph and file graph via deterministic DFS.
for (const cycle of detectCycles(layerGraph)) {
  violations.push(`Layer import cycle detected: ${cycle}`);
}
for (const cycle of detectCycles(fileGraph)) {
  violations.push(`File import cycle detected: ${cycle}`);
}

if (violations.length > 0) {
  console.error(`Architecture boundary check failed (${violations.length} violation(s)):`);
  for (const v of violations) {
    console.error(`  - ${v}`);
  }
  process.exit(1);
}

console.log(
  `Architecture boundary guard passed (${allSrcFiles.length} production files scanned, 0 violations, 0 layer cycles, 0 file cycles, src/services absent).`
);

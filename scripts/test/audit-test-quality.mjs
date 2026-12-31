#!/usr/bin/env node
// Non-increase test quality ratchet for Pingufunk.
// Prevents skipped/focused tests, empty catches, source-string assertions, and
// long unencapsulated sleeps from creeping back into unit or integration suites.

import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const REPO_ROOT = path.resolve(import.meta.dirname, "../..");

const SKIP_OR_ONLY_RE =
  /\b(?:(?:it|test|describe)\.(?:skip|only|skipIf|runIf)|(?:it|test)\.(?:todo|fails)|xit|xtest|xdescribe|fit|fdescribe)\s*\(/g;
const EMPTY_CATCH_RE = /catch\s*(?:\([^)]*\))?\s*\{\s*(?:\/\*[\s\S]*?\*\/\s*|\/\/[^\n]*\n\s*)*\}/g;
const EMPTY_PROMISE_CATCH_RE =
  /\.catch\s*\(\s*(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*=>\s*\{\s*(?:\/\*[\s\S]*?\*\/\s*|\/\/[^\n]*\n\s*)*\}\s*\)/g;
const SOURCE_STRING_CHECK_RE = /readFileSync\([^)]*(?:["'`]\.\.\/|["'`])(?:[^"'`]*\/)?src\//g;
const LONG_TIMEOUT_RE = /setTimeout\s*\([^,]+,\s*(\d[\d_]*)\s*\)/g;

function walkTests(dir, out = []) {
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkTests(full, out);
    } else if (/\.(?:test|spec)\.tsx?$/.test(entry.name)) {
      out.push(full);
    }
  }
  return out;
}

function classifyDomain(relPath) {
  if (
    relPath.startsWith("src/metadata/") ||
    relPath.startsWith("src/inventory/") ||
    /^src\/orchestration\/.*availability.*\.test\.ts$/.test(relPath) ||
    relPath === "tests/integration/metadata-inventory-runtime.test.ts" ||
    relPath.includes("arr-resilience") ||
    relPath.includes("radarr-provider")
  ) {
    return "metadata-inventory";
  }
  if (
    relPath.startsWith("src/catalogue/") ||
    relPath.startsWith("src/sources/") ||
    relPath === "src/lib/demand-enrichment-hook.test.ts" ||
    relPath === "src/lib/hls-manifest.test.ts" ||
    relPath.includes("ard-cdn") ||
    relPath.includes("arte-consumer") ||
    relPath === "tests/integration/catalogue-runtime.test.ts" ||
    relPath === "tests/integration/sources-enrichment-runtime.test.ts" ||
    relPath === "tests/integration/youtube-catalogue-runtime.test.ts" ||
    relPath === "tests/integration/youtube-mapping-runtime.test.ts" ||
    relPath === "tests/integration/source-admission-runtime.test.ts"
  ) {
    return "catalogue-sources";
  }
  if (
    relPath.startsWith("src/matching/") ||
    relPath.startsWith("src/orchestration/") ||
    relPath.startsWith("src/protocol/") ||
    relPath.startsWith("src/downloads/") ||
    relPath.startsWith("src/app/api/") ||
    (relPath.startsWith("src/lib/") &&
      ![
        "src/lib/db-schema.test.ts",
        "src/lib/ytdlp.test.ts",
        "src/lib/bandwidth-policy.test.ts",
        "src/lib/observability.test.ts",
        "src/lib/live-events.test.ts",
        "src/lib/subtitle-convert.test.ts",
      ].includes(relPath)) ||
    relPath.includes("movie-matcher") ||
    relPath.includes("sonarr-matcher") ||
    relPath.includes("stability-fixes") ||
    relPath === "tests/integration/media-expectations-runtime.test.ts" ||
    relPath === "tests/integration/enqueue-runtime.test.ts" ||
    relPath === "tests/integration/download-read-runtime.test.ts" ||
    relPath === "tests/integration/settings-runtime.test.ts" ||
    relPath === "tests/integration/protocol-sab-newznab-runtime.test.ts"
  ) {
    return "matching-protocol";
  }
  if (
    relPath.startsWith("src/server/") ||
    relPath.startsWith("src/transports/") ||
    relPath === "src/lib/ytdlp.test.ts" ||
    relPath === "src/lib/bandwidth-policy.test.ts" ||
    relPath === "src/lib/live-events.test.ts" ||
    relPath === "src/lib/subtitle-convert.test.ts" ||
    relPath === "src/instrumentation.test.ts" ||
    relPath === "src/lib/observability.test.ts" ||
    relPath === "tests/integration/hls-progress-runtime.test.ts" ||
    relPath === "tests/integration/source-workers-runtime.test.ts" ||
    relPath === "tests/integration/worker-lease-runtime.test.ts"
  ) {
    return "downloads-transports";
  }
  if (
    relPath.startsWith("tests/e2e/") ||
    (relPath.startsWith("src/app/") && relPath.endsWith(".test.tsx")) ||
    (relPath.startsWith("src/components/") && relPath.endsWith(".test.tsx")) ||
    relPath.startsWith("src/hooks/") ||
    relPath.startsWith("src/contexts/")
  ) {
    return "ui";
  }
  return "database";
}

export function auditTestQuality({ repoRoot = REPO_ROOT } = {}) {
  const budgetsPath = path.join(repoRoot, "test-matrix/test-quality-budgets.json");
  const budgets = JSON.parse(readFileSync(budgetsPath, "utf8"));
  const testFiles = [
    ...walkTests(path.join(repoRoot, "src")),
    ...walkTests(path.join(repoRoot, "tests")),
  ].sort();

  const observed = {};
  const details = [];

  for (const domain of Object.keys(budgets.domains ?? {})) {
    observed[domain] = {
      skipped_or_focused: 0,
      empty_catch: 0,
      source_string_assertion: 0,
      long_unit_sleep: 0,
    };
  }

  for (const fullPath of testFiles) {
    const relPath = path.relative(repoRoot, fullPath).replaceAll("\\", "/");
    const domain = classifyDomain(relPath);
    if (!observed[domain]) {
      observed[domain] = {
        skipped_or_focused: 0,
        empty_catch: 0,
        source_string_assertion: 0,
        long_unit_sleep: 0,
      };
    }

    const source = readFileSync(fullPath, "utf8");
    const skips = (source.match(SKIP_OR_ONLY_RE) ?? []).length;
    const emptyCatches =
      (source.match(EMPTY_CATCH_RE) ?? []).length +
      (source.match(EMPTY_PROMISE_CATCH_RE) ?? []).length;
    const srcReads = (source.match(SOURCE_STRING_CHECK_RE) ?? []).length;
    const longSleeps = relPath.startsWith("src/")
      ? [...source.matchAll(LONG_TIMEOUT_RE)].filter(
          (match) => Number(match[1].replaceAll("_", "")) > 2000
        ).length
      : 0;

    observed[domain].skipped_or_focused += skips;
    observed[domain].empty_catch += emptyCatches;
    observed[domain].source_string_assertion += srcReads;
    observed[domain].long_unit_sleep += longSleeps;

    if (skips || emptyCatches || srcReads || longSleeps) {
      details.push({ file: relPath, domain, skips, emptyCatches, srcReads, longSleeps });
    }
  }

  const violations = [];
  for (const [domain, counts] of Object.entries(observed)) {
    const domainBudget = budgets.domains?.[domain];
    if (!domainBudget) {
      violations.push(`Domain "${domain}" is missing from test-matrix/test-quality-budgets.json`);
      continue;
    }
    for (const [metric, count] of Object.entries(counts)) {
      const limit = Number(domainBudget[metric] ?? 0);
      if (count > limit) {
        violations.push(
          `Test quality ratchet exceeded for ${domain}.${metric}: observed ${count}, budget ${limit}`
        );
      }
    }
  }

  return {
    ok: violations.length === 0,
    filesScanned: testFiles.length,
    observed,
    details,
    violations,
  };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const result = auditTestQuality();
  if (!result.ok) {
    console.error("Test quality ratchet failed:");
    for (const violation of result.violations) {
      console.error(`  - ${violation}`);
    }
    for (const item of result.details) {
      console.error(`  detail: ${JSON.stringify(item)}`);
    }
    process.exit(1);
  }
  console.log(
    `Test quality ratchet passed (${result.filesScanned} test files scanned, 0 violations).`
  );
}

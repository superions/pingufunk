#!/usr/bin/env node
// Classifies a Forgejo push range into three fail-open CI tiers:
// - runtime_changed: false only for strictly non-runtime docs/todo/skills/meta
// - db_changed:      true for Prisma/schema/migration/store/worker-DB/dual-backend-test/lockfile changes
// - core_changed:    true for Dockerfile/protocol/transport/matching/DB/workflow changes
//
// Fails open (all true) on any missing/unreachable base commit, empty diff or
// unverified parent CI run so a superseded core/DB commit can never skip
// PostgreSQL tests, container smokes or GHCR publication.

import { execFileSync } from "node:child_process";
import { appendFileSync, realpathSync } from "node:fs";
import process from "node:process";
import { pathToFileURL } from "node:url";

const SHA_RE = /^[0-9a-f]{40}$/;
const ZERO_SHA = "0".repeat(40);

const NON_RUNTIME_PATTERNS = [
  /^docs\//,
  /^todo\//,
  /^\.agents\//,
  /^artwork\//,
  /^README(?:\.[a-z]{2})?\.md$/,
  /^(?:AGENTS|CHANGELOG|CONTRIBUTING|CODE_OF_CONDUCT|SECURITY|LICENSE)(?:\.md)?$/,
];

// Keep db_changed focused on paths that can affect Prisma schemas, dual-backend
// SQLite/PostgreSQL persistence stores, PG-specific catalogue FTS, worker leases,
// or the PostgreSQL/dual-backend integration harness. Pure UI, matching rules,
// source parsers, and non-DB media/CI paths stay out of db_changed.
const DB_PATTERNS = [
  /^prisma\//,
  /^prisma\.config\./,
  /^yarn\.lock$/,
  /^src\/lib\/(?:prisma|database|db|write-gate|download-paths)/,
  /^src\/catalogue\/(?:store-pg|types)\.ts$/,
  /^src\/sources\/enrichment-store\.ts$/,
  /^src\/inventory\/(?:store|sync)\.ts$/,
  /^src\/metadata\/(?:series|movies|arr-bridge|category)\.ts$/,
  /^src\/downloads\/(?:queue-read|queue-mutations|history|categories|enqueue-intent|job-diagnostics)\.ts$/,
  /^src\/orchestration\/youtube\/registry-store\.ts$/,
  /^src\/server\/(?:worker-lease|runtime-readiness|history-retention)\.ts$/,
  /^src\/server\/worker\//,
  /^src\/app\/api\/cache\/route\.ts$/,
  /^scripts\/(?:create-prisma-client|database-|resolve-database-url|load-database-environment|sqlite-|check-database-|check-sqlite|check-postgresql|postgresql-|generate-database-clients)/,
  /^scripts\/test\/run-postgresql-suite\.sh$/,
  /^tests\/integration\/(?:postgresql-|auto-migrate\.test\.ts$|backend-selection\.ts$)/,
  /^tests\/integration\/(?!sqlite-runtime\.test\.ts$).*-runtime\.test\.ts$/,
  /^test-matrix\/domains\/database\.json$/,
];

const CORE_CONTAINER_PATTERNS = [
  ...DB_PATTERNS,
  /^Dockerfile$/,
  /^\.dockerignore$/,
  /^\.forgejo\/workflows\/ci\.yml$/,
  /^docker\//,
  /^entrypoint\.sh$/,
  /^next\.config\./,
  /^src\/app\/api\/(?:newznab|download|downloads|health|system)\//,
  /^src\/transports\//,
  /^src\/matching\//,
  /^src\/orchestration\/(?:sonarr-rss|tv-search-candidates)\.ts$/,
  /^src\/protocol\//,
  /^src\/downloads\//,
  /^src\/lib\/(?:mp4-|newznab|sab|indexer-url|api-key-auth|settings-schema)/,
  /^scripts\/(?:media-container-|arr-test-|tv-delivery-|ci-fast-container-|ci-publish-ghcr|ci-export-github|ci-detect-scope)/,
];

function normalizePath(rawPath) {
  if (typeof rawPath !== "string" || !rawPath.trim()) return null;
  const normalized = rawPath.replaceAll("\\", "/").replace(/^\.\//, "");
  if (normalized.startsWith("/") || normalized.split("/").includes("..")) return null;
  return normalized;
}

export function isNonRuntimePath(rawPath) {
  const normalized = normalizePath(rawPath);
  if (!normalized) return false;
  return NON_RUNTIME_PATTERNS.some((pattern) => pattern.test(normalized));
}

export function isDbPath(rawPath) {
  const normalized = normalizePath(rawPath);
  if (!normalized) return true;
  return DB_PATTERNS.some((pattern) => pattern.test(normalized));
}

export function isCoreContainerPath(rawPath) {
  const normalized = normalizePath(rawPath);
  if (!normalized) return true;
  return CORE_CONTAINER_PATTERNS.some((pattern) => pattern.test(normalized));
}

function defaultGitDiff(beforeSha, headSha, cwd) {
  const output = execFileSync("git", ["diff", "--name-only", `${beforeSha}..${headSha}`], {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  return output
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
}

export async function hasPassingParentCiRun({
  serverUrl,
  repository,
  token,
  beforeSha,
  fetchImpl = globalThis.fetch,
}) {
  if (!serverUrl || !repository || !token || !SHA_RE.test(beforeSha ?? "")) {
    return { ok: false, reason: "missing Forgejo API context" };
  }
  let base;
  try {
    base = new URL(serverUrl);
  } catch {
    return { ok: false, reason: "invalid Forgejo URL" };
  }
  if (base.protocol !== "https:") {
    return { ok: false, reason: "non-HTTPS Forgejo URL" };
  }
  const [owner, repo, extra] = repository.split("/");
  if (!owner || !repo || extra) {
    return { ok: false, reason: "invalid repository identifier" };
  }
  const url = new URL(
    `/api/v1/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/actions/runs?page=1&limit=20`,
    base
  );
  try {
    const response = await fetchImpl(url, {
      headers: { Authorization: `token ${token}` },
      signal: AbortSignal.timeout(15_000),
    });
    if (!response.ok) {
      return { ok: false, reason: `HTTP ${response.status}` };
    }
    const payload = await response.json();
    const runs = Array.isArray(payload?.workflow_runs) ? payload.workflow_runs : [];
    const passed = runs.some(
      (run) =>
        (run?.workflow_id === "ci.yml" || run?.workflow_id === ".forgejo/workflows/ci.yml") &&
        run?.commit_sha === beforeSha &&
        run?.status === "success"
    );
    return passed
      ? { ok: true, reason: "parent ci.yml succeeded" }
      : { ok: false, reason: "parent commit has no passing ci.yml run" };
  } catch {
    return { ok: false, reason: "Forgejo API request failed" };
  }
}

export async function detectCiScope({
  beforeSha,
  headSha,
  cwd = process.cwd(),
  gitDiffImpl = defaultGitDiff,
  verifyParentRunImpl,
}) {
  const failOpen = (reason, files = []) => ({
    runtimeChanged: true,
    dbChanged: true,
    coreChanged: true,
    reason,
    files,
  });

  if (!beforeSha || !SHA_RE.test(beforeSha) || beforeSha === ZERO_SHA) {
    return failOpen("missing or initial base commit");
  }
  if (!headSha || !SHA_RE.test(headSha)) {
    return failOpen("missing or invalid head commit");
  }
  let files;
  try {
    files = gitDiffImpl(beforeSha, headSha, cwd);
  } catch {
    return failOpen("base commit range unreachable");
  }
  if (!Array.isArray(files) || files.length === 0) {
    return failOpen("empty diff");
  }

  const runtimeFiles = files.filter((file) => !isNonRuntimePath(file));
  const dbFiles = runtimeFiles.filter((file) => isDbPath(file));
  const coreFiles = runtimeFiles.filter((file) => isCoreContainerPath(file));

  // If the full tier already runs, no parent API call is needed.
  if (runtimeFiles.length > 0 && dbFiles.length > 0 && coreFiles.length > 0) {
    return {
      runtimeChanged: true,
      dbChanged: true,
      coreChanged: true,
      reason: `${runtimeFiles.length} runtime path(s) changed (db=${dbFiles.length}, core=${coreFiles.length})`,
      files,
    };
  }

  // Skipping ANY gate (docs-only, PG-integration, or full core container smoke)
  // requires proof that the parent commit already passed ci.yml.
  if (!verifyParentRunImpl) {
    return failOpen("parent CI verification unavailable", files);
  }
  const parent = await verifyParentRunImpl(beforeSha);
  if (!parent?.ok) {
    return failOpen(`parent CI unverified (${parent?.reason ?? "unknown"})`, files);
  }

  const runtimeChanged = runtimeFiles.length > 0;
  const dbChanged = dbFiles.length > 0;
  const coreChanged = dbChanged || coreFiles.length > 0;
  const tier = !runtimeChanged ? "docs-only" : coreChanged ? "core" : "fast-runtime";
  return {
    runtimeChanged,
    dbChanged,
    coreChanged,
    reason: `${tier} (${files.length} file(s), runtime=${runtimeFiles.length}, db=${dbFiles.length}, core=${coreFiles.length}; parent CI passed)`,
    files,
  };
}

function isDirectEntrypoint() {
  if (!process.argv[1]) return false;
  try {
    return import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href;
  } catch {
    return false;
  }
}

if (isDirectEntrypoint()) {
  const result = await detectCiScope({
    beforeSha: process.env.BEFORE_SHA,
    headSha: process.env.GITHUB_SHA,
    verifyParentRunImpl: (beforeSha) =>
      hasPassingParentCiRun({
        serverUrl: process.env.GITHUB_SERVER_URL,
        repository: process.env.GITHUB_REPOSITORY,
        token: process.env.FORGEJO_TOKEN,
        beforeSha,
      }),
  });
  const lines = [
    `runtime_changed=${result.runtimeChanged ? "true" : "false"}`,
    `db_changed=${result.dbChanged ? "true" : "false"}`,
    `core_changed=${result.coreChanged ? "true" : "false"}`,
  ];
  if (process.env.GITHUB_OUTPUT) {
    appendFileSync(process.env.GITHUB_OUTPUT, `${lines.join("\n")}\n`, "utf8");
  }
  console.log(`CI scope: ${lines.join(" ")} (${result.reason})`);
}

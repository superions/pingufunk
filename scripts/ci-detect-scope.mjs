#!/usr/bin/env node
// Classifies a Forgejo push range into two fail-open CI tiers:
// - runtime_changed: false only for strictly non-runtime docs/todo/skills/meta
// - db_changed:      true for Prisma/schema/migration/store/DB-consumer/dual-backend-test/lockfile changes
//
// Fails open (all true) on any missing/unreachable base commit, empty diff or
// unverified parent CI run so a superseded DB/runtime commit can never skip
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

// Keep db_changed aligned with every file that touches Prisma schemas, dual-backend
// SQLite/PostgreSQL persistence stores, `@/lib/db` consumers, worker leases,
// or the PostgreSQL/dual-backend integration harness.
const DB_PATTERNS = [
  /^prisma\//,
  /^prisma\.config\./,
  /^yarn\.lock$/,
  /^vitest\.config\.mts$/,
  /^\.forgejo\/workflows\/ci\.yml$/,
  /^scripts\/ci-detect-scope\.mjs$/,
  /^src\/lib\/(?:prisma|database|db|write-gate|download-paths|cache|settings|notification-dedup|ui-session-revocation|release-signing-key)/,
  /^src\/catalogue\/(?:store|store-pg|store-pg-query|sync|types)\.ts$/,
  /^src\/sources\/enrichment-(?:store|health)\.ts$/,
  /^src\/inventory\/(?:store|store-delta|sync)\.ts$/,
  /^src\/metadata\/(?:series|movies|arr-bridge|category)\.ts$/,
  /^src\/matching\/(?:explain|explain-series|ruleset-generator)\.ts$/,
  /^src\/downloads\/(?:queue-read|queue-mutations|history|categories|enqueue-intent|job-diagnostics)\.ts$/,
  /^src\/protocol\/sab-api\.ts$/,
  /^src\/orchestration\/(?:availability|availability-context|mediathek-search)\.ts$/,
  /^src\/orchestration\/youtube\/(?:registry-store|registry-refresh)\.ts$/,
  /^src\/server\/(?:activity-store|worker-lease|runtime-readiness|history-retention|db-maintenance|orphan-paths|enrichment-worker|enrichment-worker-tasks|sqlite-backup|subtitles)\.ts$/,
  /^src\/server\/worker\//,
  /^src\/app\/api\/(?:cache|diagnostics|downloads|health|metrics|rulesets(?:\/(?:test|suggest))?|settings(?:\/(?:export|import))?|shows|system(?:\/backup)?)\/route\.ts$/,
  /^scripts\/(?:application-entrypoint\.mjs$|migrate-entrypoint\.sh$|create-prisma-client|database-|resolve-database-url|load-database-environment|sqlite-|check-database-|check-sqlite|check-postgresql|postgresql-|generate-database-clients)/,
  /^scripts\/test\/run-postgresql-suite\.sh$/,
  /^tests\/integration\/(?:postgresql-|auto-migrate\.test\.ts$|backend-selection\.ts$)/,
  /^tests\/integration\/(?!sqlite-runtime\.test\.ts$).*-runtime\.test\.ts$/,
  /^test-matrix\/domains\/database\.json$/,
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

  // If both tiers already run, no parent API call is needed.
  if (runtimeFiles.length > 0 && dbFiles.length > 0) {
    return {
      runtimeChanged: true,
      dbChanged: true,
      reason: `${runtimeFiles.length} runtime path(s) changed (db=${dbFiles.length})`,
      files,
    };
  }

  // Skipping ANY gate (docs-only or PG-integration) requires proof that the
  // parent commit already passed ci.yml.
  if (!verifyParentRunImpl) {
    return failOpen("parent CI verification unavailable", files);
  }
  const parent = await verifyParentRunImpl(beforeSha);
  if (!parent?.ok) {
    return failOpen(`parent CI unverified (${parent?.reason ?? "unknown"})`, files);
  }

  const runtimeChanged = runtimeFiles.length > 0;
  const dbChanged = dbFiles.length > 0;
  const tier = !runtimeChanged ? "docs-only" : dbChanged ? "db-runtime" : "fast-runtime";
  return {
    runtimeChanged,
    dbChanged,
    reason: `${tier} (${files.length} file(s), runtime=${runtimeFiles.length}, db=${dbFiles.length}; parent CI passed)`,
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
  ];
  if (process.env.GITHUB_OUTPUT) {
    appendFileSync(process.env.GITHUB_OUTPUT, `${lines.join("\n")}\n`, "utf8");
  }
  console.log(`CI scope: ${lines.join(" ")} (${result.reason})`);
}

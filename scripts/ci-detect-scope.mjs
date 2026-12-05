#!/usr/bin/env node
// Classifies a Forgejo push range as runtime-affecting vs. strictly non-runtime
// documentation/planning/skill changes. Fails open to runtime_changed=true on
// any missing/unreachable base commit, empty diff, mixed path or unverified
// parent CI run so a superseded runtime commit can never skip verification or
// GHCR publication.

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
  /^(?:AGENTS|CONTRIBUTING|CODE_OF_CONDUCT|SECURITY|LICENSE)(?:\.md)?$/,
];

export function isNonRuntimePath(rawPath) {
  if (typeof rawPath !== "string" || !rawPath.trim()) return false;
  const normalized = rawPath.replaceAll("\\", "/").replace(/^\.\//, "");
  if (normalized.startsWith("/") || normalized.split("/").includes("..")) return false;
  return NON_RUNTIME_PATTERNS.some((pattern) => pattern.test(normalized));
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
  if (!beforeSha || !SHA_RE.test(beforeSha) || beforeSha === ZERO_SHA) {
    return { runtimeChanged: true, reason: "missing or initial base commit", files: [] };
  }
  if (!headSha || !SHA_RE.test(headSha)) {
    return { runtimeChanged: true, reason: "missing or invalid head commit", files: [] };
  }
  let files;
  try {
    files = gitDiffImpl(beforeSha, headSha, cwd);
  } catch {
    return { runtimeChanged: true, reason: "base commit range unreachable", files: [] };
  }
  if (!Array.isArray(files) || files.length === 0) {
    return { runtimeChanged: true, reason: "empty diff", files: [] };
  }
  const runtimeFiles = files.filter((file) => !isNonRuntimePath(file));
  if (runtimeFiles.length > 0) {
    return {
      runtimeChanged: true,
      reason: `${runtimeFiles.length} runtime path(s) changed`,
      files,
    };
  }
  if (!verifyParentRunImpl) {
    return {
      runtimeChanged: true,
      reason: "parent CI verification unavailable",
      files,
    };
  }
  const parent = await verifyParentRunImpl(beforeSha);
  if (!parent?.ok) {
    return {
      runtimeChanged: true,
      reason: `parent CI unverified (${parent?.reason ?? "unknown"})`,
      files,
    };
  }
  return {
    runtimeChanged: false,
    reason: `${files.length} non-runtime file(s) changed and parent CI passed`,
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
  const value = result.runtimeChanged ? "true" : "false";
  if (process.env.GITHUB_OUTPUT) {
    appendFileSync(process.env.GITHUB_OUTPUT, `runtime_changed=${value}\n`, "utf8");
  }
  console.log(`CI scope: runtime_changed=${value} (${result.reason})`);
}

#!/usr/bin/env node
// Verifies a GHCR OCI manifest tag against an expected local image config digest
// (exit 0 = matches and prints content digest, exit 3 = tag does not exist yet, exit 1 = mismatch/error).

import { realpathSync } from "node:fs";
import process from "node:process";
import { pathToFileURL } from "node:url";

const ALLOWED_REPOS = new Set(["superions/pingufunk", "superions/pingufunk-migrator"]);
const ALLOWED_TAG_RE =
  /^(?:main|latest|sha-[0-9a-f]{40}|v(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)(?:\.(?:0|[1-9][0-9]*))?)$/;
const DIGEST_RE = /^sha256:[0-9a-f]{64}$/;

export function validateGhcrManifestArgs(tag, expected, repo = "superions/pingufunk") {
  if (!ALLOWED_TAG_RE.test(tag ?? "")) {
    throw new Error(`Invalid image tag: ${tag ?? ""}`);
  }
  if (!DIGEST_RE.test(expected ?? "")) {
    throw new Error("Invalid image identity");
  }
  if (!ALLOWED_REPOS.has(repo)) {
    throw new Error(`Unsupported GHCR repository: ${repo}`);
  }
  return { tag, expected, repo };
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
  const [rawTag, rawExpected, rawRepo] = process.argv.slice(2);
  const { tag, expected, repo } = validateGhcrManifestArgs(
    rawTag,
    rawExpected,
    rawRepo || process.env.PINGUFUNK_PUBLISH_REPO || "superions/pingufunk"
  );
  if (!process.env.PUBLIC_GHCR_TOKEN) throw new Error("The GHCR token is required");

  const scope = `repository:${repo}:pull`;
  const tokenUrl = new URL("https://ghcr.io/token");
  tokenUrl.searchParams.set("service", "ghcr.io");
  tokenUrl.searchParams.set("scope", scope);
  const tokenResponse = await fetch(tokenUrl, {
    headers: {
      Authorization: `Basic ${Buffer.from(`superions:${process.env.PUBLIC_GHCR_TOKEN}`).toString("base64")}`,
    },
    signal: AbortSignal.timeout(15_000),
  });
  if (!tokenResponse.ok) {
    throw new Error(`Cannot authenticate to GHCR: HTTP ${tokenResponse.status}`);
  }
  const token = (await tokenResponse.json()).token;
  if (!token) throw new Error("GHCR did not issue a read token");

  const response = await fetch(`https://ghcr.io/v2/${repo}/manifests/${tag}`, {
    headers: {
      Authorization: `Bearer ${token}`,
      Accept:
        "application/vnd.oci.image.manifest.v1+json, application/vnd.docker.distribution.manifest.v2+json",
    },
    signal: AbortSignal.timeout(15_000),
  });
  if (response.status === 404) process.exit(3);
  if (!response.ok) throw new Error(`Cannot read GHCR manifest: HTTP ${response.status}`);
  const manifest = await response.json();
  if (manifest.config?.digest !== expected) {
    throw new Error("Published image differs from the tested image");
  }
  const digest = response.headers.get("docker-content-digest");
  if (!DIGEST_RE.test(digest ?? "")) {
    throw new Error("GHCR did not return an image digest");
  }
  console.log(digest);
}

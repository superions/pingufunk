#!/usr/bin/env node
// Derives verified release notes for a SemVer tag (vX.Y.Z) directly from CHANGELOG.md,
// validates package.json parity, and appends immutable GHCR runner & migrator image references.

import { appendFileSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";

const SEMVER_TAG_RE = /^v(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$/;
const SHA_RE = /^[0-9a-f]{40}$/;
const DIGEST_RE = /^sha256:[0-9a-f]{64}$/;

export function parseSemverTag(rawTag) {
  const normalized = (rawTag ?? "").replace(/^refs\/tags\//, "");
  const match = SEMVER_TAG_RE.exec(normalized);
  if (!match) {
    throw new Error(`Invalid SemVer release tag "${rawTag ?? ""}" (expected vX.Y.Z)`);
  }
  const [, major, minor, patch] = match;
  return {
    tag: normalized,
    version: `${major}.${minor}.${patch}`,
    minorTag: `v${major}.${minor}`,
  };
}

export function extractChangelogSection(changelogMarkdown, version) {
  const lines = changelogMarkdown.split(/\r?\n/);
  const headingPrefix = `## [${version}]`;
  let startIndex = -1;
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].startsWith(headingPrefix)) {
      startIndex = i + 1;
      break;
    }
  }
  if (startIndex < 0) {
    throw new Error(`CHANGELOG.md is missing a release heading for version "${version}"`);
  }
  let endIndex = lines.length;
  for (let i = startIndex; i < lines.length; i++) {
    if (lines[i].startsWith("## [")) {
      endIndex = i;
      break;
    }
  }
  const body = lines.slice(startIndex, endIndex).join("\n").trim();
  if (!body) {
    throw new Error(`CHANGELOG.md section for version "${version}" is empty`);
  }
  return body;
}

export function buildReleaseNotes({
  tag,
  sha,
  changelogMarkdown,
  packageVersion,
  runnerDigest,
  migratorDigest,
}) {
  const parsed = parseSemverTag(tag);
  if (!SHA_RE.test(sha ?? "")) {
    throw new Error("A full 40-character commit SHA is required");
  }
  if (packageVersion && packageVersion !== parsed.version) {
    throw new Error(
      `Release tag ${parsed.tag} does not match package.json version ${packageVersion}`
    );
  }
  if (runnerDigest && !DIGEST_RE.test(runnerDigest)) {
    throw new Error("Invalid runner image digest");
  }
  if (migratorDigest && !DIGEST_RE.test(migratorDigest)) {
    throw new Error("Invalid migrator image digest");
  }

  const changelogBody = extractChangelogSection(changelogMarkdown, parsed.version);
  const runnerPin = runnerDigest
    ? `ghcr.io/superions/pingufunk:${parsed.tag}@${runnerDigest}`
    : `ghcr.io/superions/pingufunk:${parsed.tag}`;
  const migratorPin = migratorDigest
    ? `ghcr.io/superions/pingufunk-migrator:${parsed.tag}@${migratorDigest}`
    : `ghcr.io/superions/pingufunk-migrator:${parsed.tag}`;

  return [
    `# Pingufunk ${parsed.tag}`,
    "",
    changelogBody,
    "",
    "## Container-Images (GHCR)",
    "",
    `- **Runner (unveränderlich):** \`${runnerPin}\``,
    `- **Runner-Tags:** \`:${parsed.tag}\`, \`:${parsed.minorTag}\`, \`:latest\`, \`:sha-${sha}\``,
    `- **Migrator (unveränderlich):** \`${migratorPin}\``,
    `- **Migrator-Tags:** \`:${parsed.tag}\`, \`:${parsed.minorTag}\`, \`:latest\`, \`:sha-${sha}\``,
    `- **Commit:** \`${sha}\``,
    "",
  ].join("\n");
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
  const args = process.argv.slice(2);
  const getFlag = (name) => {
    const idx = args.indexOf(name);
    return idx >= 0 && args[idx + 1] ? args[idx + 1] : undefined;
  };
  const tag = getFlag("--tag") ?? process.env.GITHUB_REF ?? "";
  const sha = getFlag("--sha") ?? process.env.GITHUB_SHA ?? "";
  const outputPath = getFlag("--output");
  const repoRoot = path.resolve(import.meta.dirname, "..");

  const pkg = JSON.parse(readFileSync(path.join(repoRoot, "package.json"), "utf8"));
  const changelog = readFileSync(path.join(repoRoot, "CHANGELOG.md"), "utf8");
  const notes = buildReleaseNotes({
    tag,
    sha,
    changelogMarkdown: changelog,
    packageVersion: pkg.version,
    runnerDigest: process.env.PINGUFUNK_RUNNER_DIGEST || undefined,
    migratorDigest: process.env.PINGUFUNK_MIGRATOR_DIGEST || undefined,
  });

  if (outputPath) {
    writeFileSync(outputPath, notes, "utf8");
  }
  if (process.env.GITHUB_STEP_SUMMARY) {
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${notes}\n`, "utf8");
  }
  process.stdout.write(notes);
}

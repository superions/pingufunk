#!/usr/bin/env node
/**
 * Fast, 100% offline bidirectional documentation drift & link guard (`docs.guard`).
 *
 * Verifies:
 * 1. Bidirectional settings parity between SETTING_DEFINITIONS / CREDENTIAL_ENV and
 *    docs/operations/configuration.md (no missing settings AND no stale documented keys).
 * 2. Word-boundary env/secret parity between RUNTIME_ENV_SPEC / SERVER_SECRET_ENVS and
 *    docs/operations/configuration.md + .env.example (no missing OR stale PINGUFUNK_* vars),
 *    plus docker-compose*.yml env hygiene.
 * 3. Bidirectional API route parity between src/app/api/<route>/route.ts and
 *    docs/development/api-reference.md.
 * 4. Relative Markdown links across README*, CHANGELOG, CONTRIBUTING, SECURITY, AGENTS,
 *    artwork/, docs/, and .agents/, plus invalid MatchingStrategy enum hygiene across all docs/.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const DEFAULT_REPO_ROOT = path.resolve(import.meta.dirname, "../..");
const CONTAINER_STANDARD_ENVS = new Set(["TZ", "PUID", "PGID", "PORT", "NODE_ENV"]);
const FORBIDDEN_STRATEGY_RE = /\b(?:DateBased|TitleMatch)\b/;

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function hasEnvToken(text, envName) {
  return new RegExp(`(?<![A-Z0-9_])${escapeRegExp(envName)}(?![A-Z0-9_])`).test(text);
}

function walkFiles(dir, predicate, out = []) {
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walkFiles(full, predicate, out);
    else if (predicate(entry.name, full)) out.push(full);
  }
  return out;
}

function extractSettingKeys(schemaSource) {
  const blockMatch = schemaSource.match(
    /export const SETTING_DEFINITIONS\s*=\s*\{([\s\S]*?)\}\s*as const/
  );
  if (!blockMatch) return [];
  return [...blockMatch[1].matchAll(/^\s+"([a-zA-Z0-9._-]+)"\s*:/gm)].map((m) => m[1]);
}

function extractCredentialSettingKeys(redactionSource) {
  const block =
    redactionSource.match(/export const CREDENTIAL_ENV\s*=\s*\{([\s\S]*?)\}\s*as const/)?.[1] ?? "";
  return [...block.matchAll(/"([a-zA-Z0-9._-]+)"\s*:/g)].map((m) => m[1]);
}

function extractEnvNames(envSource, redactionSource) {
  const runtimeSpecNames = [...envSource.matchAll(/name:\s*"([A-Z0-9_]+)"/g)].map((m) => m[1]);
  const credentialEnvs = [
    ...(
      redactionSource.match(/export const CREDENTIAL_ENV\s*=\s*\{([\s\S]*?)\}\s*as const/)?.[1] ??
      ""
    ).matchAll(/:\s*"([A-Z0-9_]+)"/g),
  ].map((m) => m[1]);
  const directSecrets = [
    ...(
      envSource.match(/export const SERVER_SECRET_ENVS\s*=\s*\[([\s\S]*?)\]\s*as const/)?.[1] ?? ""
    ).matchAll(/"([A-Z0-9_]+)"/g),
  ].map((m) => m[1]);
  const secrets = [...new Set([...credentialEnvs, ...directSecrets])];
  const allEnv = [...new Set([...runtimeSpecNames, ...secrets])];
  return { allEnv, secrets };
}

function extractComposeEnvVars(composeSource) {
  const vars = [];
  const lines = composeSource.split(/\r?\n/);
  let inEnv = false;
  let envIndent = 0;
  for (const line of lines) {
    if (/^\s*(?:#.*)?$/.test(line)) continue;
    const indent = line.match(/^(\s*)/)[1].length;
    if (/^\s+environment\s*:\s*$/.test(line)) {
      inEnv = true;
      envIndent = indent;
      continue;
    }
    if (inEnv && indent <= envIndent) {
      inEnv = false;
    }
    if (!inEnv) continue;
    const listMatch = line.match(/^\s+-\s+([A-Z][A-Z0-9_]*)(?:=|$)/);
    if (listMatch) {
      vars.push(listMatch[1]);
      continue;
    }
    const mapMatch = line.match(/^\s+([A-Z][A-Z0-9_]*)\s*:/);
    if (mapMatch) {
      vars.push(mapMatch[1]);
    }
  }
  return vars;
}

function stripFencedCode(markdown) {
  return markdown.replace(/```[\s\S]*?```/g, "");
}

function checkRelativeLinks(repoRoot, mdPaths, errors) {
  const linkRe = /!?\[[^\]]*\]\(([^)]+)\)/g;
  for (const mdPath of mdPaths) {
    if (!existsSync(mdPath)) continue;
    const content = stripFencedCode(readFileSync(mdPath, "utf8"));
    const relMd = path.relative(repoRoot, mdPath).replaceAll("\\", "/");
    for (const match of content.matchAll(linkRe)) {
      const rawTarget = match[1].trim().split(/\s+/)[0];
      if (
        !rawTarget ||
        rawTarget.startsWith("#") ||
        /^(?:https?:|mailto:|data:|tel:)/i.test(rawTarget)
      ) {
        continue;
      }
      const cleanPath = rawTarget.split(/[?#]/)[0];
      if (!cleanPath) continue;
      const targetAbs = path.resolve(path.dirname(mdPath), cleanPath);
      if (!existsSync(targetAbs)) {
        errors.push(`Broken relative link in ${relMd}: "${rawTarget}"`);
      }
    }
  }
}

export function verifyDocsContracts({ repoRoot = DEFAULT_REPO_ROOT } = {}) {
  const errors = [];

  const schemaPath = path.join(repoRoot, "src/lib/settings-schema.ts");
  const envPath = path.join(repoRoot, "src/lib/env.ts");
  const redactionPath = path.join(repoRoot, "src/lib/settings-redaction.ts");
  const configDocPath = path.join(repoRoot, "docs/operations/configuration.md");
  const envExamplePath = path.join(repoRoot, ".env.example");
  const apiRefPath = path.join(repoRoot, "docs/development/api-reference.md");

  const configDoc = existsSync(configDocPath) ? readFileSync(configDocPath, "utf8") : "";
  const envExample = existsSync(envExamplePath) ? readFileSync(envExamplePath, "utf8") : "";
  const apiRef = existsSync(apiRefPath) ? readFileSync(apiRefPath, "utf8") : "";

  if (!configDoc) errors.push("Missing docs/operations/configuration.md");
  if (!envExample) errors.push("Missing .env.example");
  if (!apiRef) errors.push("Missing docs/development/api-reference.md");

  // 1. Bidirectional settings coverage
  const settingKeys = existsSync(schemaPath)
    ? extractSettingKeys(readFileSync(schemaPath, "utf8"))
    : [];
  const credentialSettingKeys = existsSync(redactionPath)
    ? extractCredentialSettingKeys(readFileSync(redactionPath, "utf8"))
    : [];
  const knownSettingKeys = new Set([...settingKeys, ...credentialSettingKeys]);
  for (const key of settingKeys) {
    if (!configDoc.includes(`\`${key}\``)) {
      errors.push(`Undocumented setting "${key}" in docs/operations/configuration.md`);
    }
  }
  if (knownSettingKeys.size > 0 && configDoc) {
    const documentedKeys = new Set(
      [
        ...configDoc.matchAll(
          /`((?:api|cache|catalogue|download|integration|matching|notifications|provider)\.[a-zA-Z0-9._-]+)`/g
        ),
      ].map((m) => m[1])
    );
    for (const key of documentedKeys) {
      if (!knownSettingKeys.has(key)) {
        errors.push(`Stale or unknown setting "${key}" in docs/operations/configuration.md`);
      }
    }
  }

  // 2. Bidirectional word-boundary env/secret coverage & docker-compose hygiene
  const { allEnv, secrets } =
    existsSync(envPath) && existsSync(redactionPath)
      ? extractEnvNames(readFileSync(envPath, "utf8"), readFileSync(redactionPath, "utf8"))
      : { allEnv: [], secrets: [] };

  const knownEnvTokens = new Set([...allEnv, ...secrets.map((s) => `${s}_FILE`)]);

  for (const name of allEnv) {
    if (!hasEnvToken(configDoc, name)) {
      errors.push(`Undocumented env var "${name}" in docs/operations/configuration.md`);
    }
    if (!hasEnvToken(envExample, name)) {
      errors.push(`Missing env var "${name}" in .env.example`);
    }
  }
  for (const secret of secrets) {
    const fileVar = `${secret}_FILE`;
    if (!hasEnvToken(configDoc, fileVar)) {
      errors.push(`Undocumented secret file var "${fileVar}" in docs/operations/configuration.md`);
    }
    if (!hasEnvToken(envExample, fileVar)) {
      errors.push(`Missing secret file var "${fileVar}" in .env.example`);
    }
  }
  if (knownEnvTokens.size > 0) {
    for (const [label, text] of [
      ["docs/operations/configuration.md", configDoc],
      [".env.example", envExample],
    ]) {
      const mentioned = new Set(text.match(/\bPINGUFUNK_[A-Z0-9_]+\b/g) ?? []);
      for (const token of mentioned) {
        if (!knownEnvTokens.has(token)) {
          errors.push(`Stale or unknown env var "${token}" in ${label}`);
        }
      }
    }
  }

  const allowedComposeEnvs = new Set([...knownEnvTokens, ...CONTAINER_STANDARD_ENVS]);
  const composeFiles = readdirSync(repoRoot)
    .filter((name) => /^docker-compose(?:\.[^.]+)?\.ya?ml$/.test(name))
    .sort();
  for (const composeName of composeFiles) {
    const vars = extractComposeEnvVars(readFileSync(path.join(repoRoot, composeName), "utf8"));
    for (const envName of vars) {
      if (!allowedComposeEnvs.has(envName)) {
        errors.push(`Unknown or dead env var "${envName}" in ${composeName}`);
      }
    }
  }

  // 3. Bidirectional API route completeness
  const apiDir = path.join(repoRoot, "src/app/api");
  const routeFiles = walkFiles(apiDir, (name) => name === "route.ts").sort();
  const actualRoutes = new Set(
    routeFiles.map(
      (routeFile) =>
        "/" +
        path.relative(path.join(repoRoot, "src/app"), path.dirname(routeFile)).replaceAll("\\", "/")
    )
  );
  for (const routePath of actualRoutes) {
    if (!apiRef.includes(`\`${routePath}\``)) {
      errors.push(`Undocumented API route "${routePath}" in docs/development/api-reference.md`);
    }
  }
  if (actualRoutes.size > 0 && apiRef) {
    const documentedRoutes = new Set(
      [...apiRef.matchAll(/`(\/api(?:\/[a-zA-Z0-9_[\]-]+)*)`/g)].map((m) => m[1])
    );
    for (const docRoute of documentedRoutes) {
      if (!actualRoutes.has(docRoute)) {
        errors.push(
          `Stale or unknown API route "${docRoute}" in docs/development/api-reference.md`
        );
      }
    }
  }

  // 4. Relative Markdown links & MatchingStrategy enum hygiene
  const docsMdFiles = walkFiles(path.join(repoRoot, "docs"), (name) => name.endsWith(".md"));
  const mdFiles = [
    path.join(repoRoot, "README.md"),
    path.join(repoRoot, "README.de.md"),
    path.join(repoRoot, "CHANGELOG.md"),
    path.join(repoRoot, "CONTRIBUTING.md"),
    path.join(repoRoot, "SECURITY.md"),
    path.join(repoRoot, "AGENTS.md"),
    path.join(repoRoot, "artwork/README.md"),
    ...docsMdFiles,
    ...walkFiles(path.join(repoRoot, ".agents"), (name) => name.endsWith(".md")),
  ].sort();
  checkRelativeLinks(repoRoot, mdFiles, errors);

  const strategyCheckFiles = [
    path.join(repoRoot, "CONTRIBUTING.md"),
    path.join(repoRoot, ".github/ISSUE_TEMPLATE/new_show.md"),
    ...docsMdFiles,
  ];
  for (const abs of strategyCheckFiles) {
    if (existsSync(abs) && FORBIDDEN_STRATEGY_RE.test(readFileSync(abs, "utf8"))) {
      const rel = path.relative(repoRoot, abs).replaceAll("\\", "/");
      errors.push(`Invalid legacy MatchingStrategy name found in ${rel}`);
    }
  }

  return {
    ok: errors.length === 0,
    settingsChecked: settingKeys.length,
    envsChecked: allEnv.length,
    routesChecked: routeFiles.length,
    markdownFilesChecked: mdFiles.filter((f) => existsSync(f)).length,
    errors,
  };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const rootFlagIdx = process.argv.indexOf("--root");
  const repoRoot =
    rootFlagIdx !== -1 && process.argv[rootFlagIdx + 1]
      ? path.resolve(process.argv[rootFlagIdx + 1])
      : DEFAULT_REPO_ROOT;
  const result = verifyDocsContracts({ repoRoot });
  if (!result.ok) {
    console.error("Docs contract guard failed:");
    for (const err of result.errors) console.error(`  - ${err}`);
    process.exit(1);
  }
  console.log(
    `Docs contract guard passed (${result.settingsChecked} settings, ${result.envsChecked} env vars, ${result.routesChecked} API routes, ${result.markdownFilesChecked} markdown files verified).`
  );
}

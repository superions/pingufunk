#!/usr/bin/env node
/**
 * Fast, 100% offline bidirectional documentation drift & link guard (`docs.guard`).
 *
 * Verifies:
 * 1. Bidirectional settings parity between SETTING_DEFINITIONS / CREDENTIAL_ENV and
 *    docs/operations/configuration.md (dynamically derived setting prefixes, fail-closed).
 * 2. Bidirectional word-boundary env/secret parity between RUNTIME_ENV_SPEC / SERVER_SECRET_ENVS
 *    and docs/operations/configuration.md + .env.example (including non-PINGUFUNK_* vars),
 *    plus hardened docker-compose*.yml env hygiene.
 * 3. Bidirectional API route & HTTP method parity between src/app/api/<route>/route.ts and
 *    docs/development/api-reference.md.
 * 4. Relative Markdown links across README*, CHANGELOG, CONTRIBUTING, SECURITY, AGENTS,
 *    artwork/, docs/, and .agents/, plus invalid MatchingStrategy enum hygiene across all docs/.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const DEFAULT_REPO_ROOT = path.resolve(import.meta.dirname, "../..");
const CONTAINER_STANDARD_ENVS = new Set(["TZ", "PUID", "PGID", "UMASK", "PORT", "NODE_ENV"]);
const FORBIDDEN_STRATEGY_RE = /\b(?:DateBased|TitleMatch)\b/;
const HTTP_METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE"];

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

/** Parse Compose `environment:` list/map entries including inline comments, quotes, and same-indent sequences. */
function extractComposeEnvVars(composeSource) {
  const vars = [];
  const lines = composeSource.split(/\r?\n/);
  let inEnv = false;
  let envIndent = 0;
  for (const line of lines) {
    if (/^\s*(?:#.*)?$/.test(line)) continue;
    const indent = line.match(/^(\s*)/)[1].length;
    if (/^\s+environment\s*:\s*(?:#.*)?$/.test(line)) {
      inEnv = true;
      envIndent = indent;
      continue;
    }
    if (inEnv) {
      const isListItem = /^\s+-\s+/.test(line);
      if (indent < envIndent || (indent === envIndent && !isListItem)) {
        inEnv = false;
      }
    }
    if (!inEnv) continue;
    const listMatch = line.match(/^\s+-\s+["']?([A-Z][A-Z0-9_]*)(?:=|\s|$|["'])/);
    if (listMatch) {
      vars.push(listMatch[1]);
      continue;
    }
    const mapMatch = line.match(/^\s+["']?([A-Z][A-Z0-9_]*)["']?\s*:/);
    if (mapMatch) {
      vars.push(mapMatch[1]);
    }
  }
  return vars;
}

/** Extract all env variable names declared (active or commented) as KEY=... in .env.example. */
function extractEnvExampleKeys(envExampleSource) {
  const keys = new Set();
  for (const line of envExampleSource.split(/\r?\n/)) {
    const match = line.match(/^\s*(?:#\s*)?([A-Z][A-Z0-9_]{1,})\s*=/);
    if (match) keys.add(match[1]);
  }
  return keys;
}

/** Extract env variable names documented in env/secret tables of docs/operations/configuration.md. */
function extractConfigDocTableEnvTokens(configDoc) {
  const tokens = new Set();
  const envSections = configDoc.split(/^##\s+3\./m)[0] ?? configDoc;
  for (const line of envSections.split(/\r?\n/)) {
    if (!line.trim().startsWith("|")) continue;
    const cells = line
      .split("|")
      .slice(1, -1)
      .map((cell) => cell.trim());
    if (cells.length < 2) continue;
    // Section 1 tables list the env var in column 0; Section 2 secret table lists them in columns 1 & 2.
    const candidateCells = /^\d+$/.test(cells[0]) ? cells.slice(1, 3) : [cells[0]];
    for (const cell of candidateCells) {
      for (const match of cell.matchAll(/`([A-Z][A-Z0-9_]{1,})`/g)) {
        tokens.add(match[1]);
      }
    }
  }
  return tokens;
}

function extractRouteHttpMethods(routeSource) {
  const methods = new Set();
  const stripped = routeSource.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
  for (const method of HTTP_METHODS) {
    const declRe = new RegExp(
      `\\bexport\\s+(?:async\\s+function|function|const|let|var)\\s+${method}\\b`
    );
    if (declRe.test(stripped)) {
      methods.add(method);
      continue;
    }
    const reexportRe = new RegExp(`\\bexport\\s*\\{[^}]*\\b${method}\\b[^}]*\\}`);
    if (reexportRe.test(stripped)) {
      methods.add(method);
    }
  }
  return methods;
}

function extractDocumentedRouteMethods(apiRef) {
  const map = new Map();
  for (const line of apiRef.split(/\r?\n/)) {
    if (!line.trim().startsWith("|")) continue;
    const cells = line
      .split("|")
      .slice(1, -1)
      .map((cell) => cell.trim());
    if (cells.length < 2) continue;
    const routeMatch = cells[0].match(/^`(\/api(?:\/[a-zA-Z0-9_[\]-]+)*)`$/);
    if (!routeMatch) continue;
    const methods = new Set();
    for (const m of cells[1].matchAll(/\b(GET|POST|PUT|PATCH|DELETE)\b/g)) {
      methods.add(m[1]);
    }
    if (methods.size > 0) {
      map.set(routeMatch[1], methods);
    }
  }
  return map;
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

  // 1. Bidirectional settings coverage (fail-closed on empty extraction; dynamic prefixes)
  const settingKeys = existsSync(schemaPath)
    ? extractSettingKeys(readFileSync(schemaPath, "utf8"))
    : [];
  if (settingKeys.length === 0) {
    errors.push("Failed to extract SETTING_DEFINITIONS keys from src/lib/settings-schema.ts");
  }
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
    const prefixes = [...new Set([...knownSettingKeys].map((k) => k.split(".")[0]))]
      .filter(Boolean)
      .sort();
    const settingKeyRe = new RegExp(
      `\`((?:${prefixes.map(escapeRegExp).join("|")})\\.[a-zA-Z0-9._-]+)\``,
      "g"
    );
    const documentedKeys = new Set([...configDoc.matchAll(settingKeyRe)].map((m) => m[1]));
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
  if (allEnv.length === 0) {
    errors.push("Failed to extract RUNTIME_ENV_SPEC / SERVER_SECRET_ENVS from src/lib/env.ts");
  }

  const knownEnvTokens = new Set([...allEnv, ...secrets.map((s) => `${s}_FILE`)]);
  const allowedEnvTokens = new Set([...knownEnvTokens, ...CONTAINER_STANDARD_ENVS]);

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
    for (const key of extractEnvExampleKeys(envExample)) {
      if (!allowedEnvTokens.has(key)) {
        errors.push(`Stale or unknown env var "${key}" in .env.example`);
      }
    }
    for (const key of extractConfigDocTableEnvTokens(configDoc)) {
      if (!allowedEnvTokens.has(key)) {
        errors.push(`Stale or unknown env var "${key}" in docs/operations/configuration.md`);
      }
    }
  }

  const composeFiles = readdirSync(repoRoot)
    .filter((name) => /^docker-compose(?:\.[^.]+)?\.ya?ml$/.test(name))
    .sort();
  for (const composeName of composeFiles) {
    const vars = extractComposeEnvVars(readFileSync(path.join(repoRoot, composeName), "utf8"));
    for (const envName of vars) {
      if (!allowedEnvTokens.has(envName)) {
        errors.push(`Unknown or dead env var "${envName}" in ${composeName}`);
      }
    }
  }

  // 3. Bidirectional API route & HTTP method parity
  const apiDir = path.join(repoRoot, "src/app/api");
  const routeFiles = walkFiles(apiDir, (name) => name === "route.ts").sort();
  if (routeFiles.length === 0) {
    errors.push("Failed to discover any API route files under src/app/api/");
  }
  const actualRouteMethods = new Map();
  for (const routeFile of routeFiles) {
    const routePath =
      "/" +
      path.relative(path.join(repoRoot, "src/app"), path.dirname(routeFile)).replaceAll("\\", "/");
    actualRouteMethods.set(routePath, extractRouteHttpMethods(readFileSync(routeFile, "utf8")));
  }
  const actualRoutes = new Set(actualRouteMethods.keys());
  const documentedMethodsByRoute = extractDocumentedRouteMethods(apiRef);

  for (const [routePath, actualMethods] of actualRouteMethods.entries()) {
    if (actualMethods.size === 0) {
      errors.push(`Failed to extract exported HTTP methods for API route "${routePath}"`);
    }
    if (!apiRef.includes(`\`${routePath}\``)) {
      errors.push(`Undocumented API route "${routePath}" in docs/development/api-reference.md`);
      continue;
    }
    const docMethods = documentedMethodsByRoute.get(routePath);
    if (!docMethods) {
      errors.push(
        `Missing HTTP method table entry for "${routePath}" in docs/development/api-reference.md`
      );
      continue;
    }
    if (actualMethods.size > 0) {
      const actualSorted = [...actualMethods].sort().join(",");
      const docSorted = [...docMethods].sort().join(",");
      if (actualSorted !== docSorted) {
        errors.push(
          `HTTP method mismatch for "${routePath}" in docs/development/api-reference.md: documented [${docSorted}] vs actual [${actualSorted}]`
        );
      }
    }
  }
  if (actualRoutes.size > 0 && apiRef) {
    const documentedRoutes = new Set(
      [
        ...apiRef.matchAll(
          /`(?:(?:GET|POST|PUT|PATCH|DELETE)\s+)?(\/api(?:\/[a-zA-Z0-9_[\]-]+)*)(?:[?#][^`]*)?`/g
        ),
      ].map((m) => m[1])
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

// Pure validation and suite-selection engine for the Pingufunk test matrix.
// Shared by run.mjs and verify-matrix-self-check.mjs so routing, doc-only
// boundaries, and subsumption execute identically everywhere.

import { ALLOWED_EXECUTION_CLASSES, ALLOWED_TIERS } from "./matrix-loader.mjs";

export const REQUIRED_SUITE_FIELDS = [
  "id",
  "tier",
  "owner_domain",
  "command",
  "cwd",
  "blocking_mode",
  "default_gate",
  "default_inclusion_reason",
  "required_services",
  "timeout_seconds",
  "execution_class",
  "cleanup_isolation_rule",
];

function validateTestQualityBudgets(testQualityBudgets, errors) {
  if (testQualityBudgets.schema_version !== 1) {
    errors.push("test quality budgets: unsupported schema_version");
  }
  const domains = testQualityBudgets.domains;
  if (!domains || typeof domains !== "object") {
    errors.push("test quality budgets: missing domains");
    return;
  }
  for (const [domain, counts] of Object.entries(domains)) {
    for (const [pattern, value] of Object.entries(counts ?? {})) {
      if (!Number.isInteger(value) || value < 0) {
        errors.push(`test quality budgets: ${domain}.${pattern} must be a non-negative integer`);
      }
    }
  }
}

export function validateMatrix(matrix) {
  const { suites, owners, pathRules, runtimeBudgets, testQualityBudgets } = matrix;
  const suiteById = new Map(suites.map((suite) => [suite.id, suite]));
  const runtimeBudgetTolerancePercent = Number(
    runtimeBudgets.policy?.fluctuation_tolerance_percent
  );
  const errors = [];

  if (runtimeBudgets.schema_version !== 1) {
    errors.push("runtime budgets: unsupported schema_version");
  }
  if (
    !Number.isFinite(runtimeBudgetTolerancePercent) ||
    runtimeBudgetTolerancePercent < 0 ||
    runtimeBudgetTolerancePercent > 100
  ) {
    errors.push("runtime budgets: policy.fluctuation_tolerance_percent must be between 0 and 100");
  }

  const seen = new Set();
  for (const suite of suites) {
    if (seen.has(suite.id)) errors.push(`duplicate suite id: ${suite.id}`);
    seen.add(suite.id);
    for (const field of REQUIRED_SUITE_FIELDS) {
      if (!(field in suite)) errors.push(`${suite.id}: missing field ${field}`);
    }
    if (!owners[suite.owner_domain]) {
      errors.push(`${suite.id}: unknown owner_domain ${suite.owner_domain}`);
    }
    if (!ALLOWED_TIERS.has(suite.tier)) {
      errors.push(`${suite.id}: unknown tier "${suite.tier}"`);
    }
    if (!ALLOWED_EXECUTION_CLASSES.has(suite.execution_class)) {
      errors.push(`${suite.id}: unknown execution_class "${suite.execution_class}"`);
    }
    if ((suite.tier === "retired") !== (suite.execution_class === "not-runnable")) {
      errors.push(
        `${suite.id}: execution_class "not-runnable" must be used if and only if tier is "retired"`
      );
    }
    if (suite.tier !== "retired" && !String(suite.command ?? "").trim()) {
      errors.push(`${suite.id}: runnable suite has empty command`);
    }
    if (suite.tier !== "retired" && Number(suite.timeout_seconds) <= 0) {
      errors.push(`${suite.id}: timeout_seconds must be positive`);
    }
    if (suite.tier_default === false && !String(suite.replacement_notes ?? "").includes("--tier")) {
      errors.push(
        `${suite.id}: tier_default=false must document the explicit --tier decision in replacement_notes`
      );
    }
  }

  for (const suite of suites) {
    if (
      "subsumes_suites" in suite &&
      (!Array.isArray(suite.subsumes_suites) ||
        !suite.subsumes_suites.every((suiteId) => typeof suiteId === "string"))
    ) {
      errors.push(`${suite.id}: subsumes_suites must be an array of suite ids`);
      continue;
    }
    for (const suiteId of suite.subsumes_suites ?? []) {
      if (suiteId === suite.id) {
        errors.push(`${suite.id}: a suite cannot subsume itself`);
      } else if (!suiteById.has(suiteId)) {
        errors.push(`${suite.id}: subsumes unknown suite ${suiteId}`);
      }
    }
  }

  const seenRuleIds = new Set();
  for (const rule of pathRules) {
    if (seenRuleIds.has(rule.id)) {
      errors.push(`duplicate path rule id: ${rule.id}`);
    }
    seenRuleIds.add(rule.id);
    for (const suiteId of rule.select_suites ?? []) {
      if (!suiteById.has(suiteId)) errors.push(`${rule.id}: unknown suite ${suiteId}`);
    }
    for (const field of ["paths", "exclude_paths"]) {
      if (!(field in rule)) continue;
      if (!Array.isArray(rule[field]) || !rule[field].every((glob) => typeof glob === "string")) {
        errors.push(`${rule.id}: ${field} must be an array of glob strings`);
        continue;
      }
      for (const glob of rule[field]) {
        if (/[{}[\]]/.test(glob)) {
          errors.push(
            `${rule.id}: ${field} glob "${glob}" uses unsupported brace/bracket syntax; expand to explicit globs`
          );
        }
      }
    }
  }

  for (const budget of runtimeBudgets.budgets ?? []) {
    if (!suiteById.has(budget.suite_id)) {
      errors.push(`runtime budget references unknown suite ${budget.suite_id}`);
    }
    for (const field of ["baseline_ms", "warn_budget_ms", "strict_budget_ms"]) {
      if (!(field in budget) || Number(budget[field]) <= 0) {
        errors.push(`${budget.suite_id}: runtime budget ${field} must be a positive number`);
      }
    }
    if (Number(budget.warn_budget_ms) > Number(budget.strict_budget_ms)) {
      errors.push(`${budget.suite_id}: warn_budget_ms must be <= strict_budget_ms`);
    }
  }

  validateTestQualityBudgets(testQualityBudgets, errors);

  if (errors.length > 0) {
    throw new Error(`Invalid test matrix:\n${errors.map((error) => `- ${error}`).join("\n")}`);
  }
}

function globToRegExp(glob) {
  let re = "^";
  for (let index = 0; index < glob.length; index += 1) {
    if (glob.slice(index, index + 4) === "/**/") {
      re += "(?:/|/.+/)";
      index += 3;
    } else if (glob.slice(index, index + 3) === "**/") {
      re += "(?:.*/)?";
      index += 2;
    } else if (glob.slice(index, index + 3) === "/**") {
      re += "(?:/.*)?";
      index += 2;
    } else if (glob[index] === "*" && glob[index + 1] === "*") {
      re += ".*";
      index += 1;
    } else if (glob[index] === "*") {
      re += "[^/]*";
    } else if (glob[index] === "?") {
      re += ".";
    } else {
      re += glob[index].replace(/[|\\{}()[\]^$+?.]/g, "\\$&");
    }
  }
  re += "$";
  return new RegExp(re);
}

const pathRuleRegexCache = new Map();

export function matchesGlob(file, glob) {
  if (!pathRuleRegexCache.has(glob)) {
    pathRuleRegexCache.set(glob, globToRegExp(glob));
  }
  return pathRuleRegexCache.get(glob).test(file);
}

export function selectedFromChanged(pathRules, files) {
  const selection = new Map();
  for (const rule of pathRules) {
    const matched = files.filter(
      (file) =>
        (rule.paths ?? []).some((glob) => matchesGlob(file, glob)) &&
        !(rule.exclude_paths ?? []).some((glob) => matchesGlob(file, glob))
    );
    if (matched.length === 0) continue;
    for (const suiteId of rule.select_suites ?? []) {
      if (!selection.has(suiteId)) selection.set(suiteId, []);
      selection.get(suiteId).push({
        rule: rule.id,
        reason: rule.reason,
        files: matched.slice(0, 12),
        fileCount: matched.length,
      });
    }
  }
  return selection;
}

function canSelectFromTier(suite, includeManual) {
  if (suite.tier_default === false) return false;
  if (suite.blocking_mode === "manual-only") return includeManual;
  return true;
}

export function selectSuites(
  matrix,
  {
    suites: explicitSuiteIds = [],
    tiers = [],
    onlyTiers = [],
    files = [],
    changed = false,
    includeManual = false,
    resolveChangedFiles = () => files,
  } = {}
) {
  const { suites, pathRules } = matrix;
  const suiteById = new Map(suites.map((suite) => [suite.id, suite]));
  const reasons = new Map();
  const add = (suite, reason) => {
    if (!reasons.has(suite.id)) reasons.set(suite.id, []);
    reasons.get(suite.id).push(reason);
  };

  for (const suiteId of explicitSuiteIds) {
    const suite = suiteById.get(suiteId);
    if (!suite) throw new Error(`Unknown suite: ${suiteId}`);
    add(suite, {
      type: "explicit",
      reason: `selected by --suite ${suiteId}`,
    });
  }

  for (const tier of tiers) {
    for (const suite of suites.filter(
      (candidate) =>
        candidate.tier === tier &&
        candidate.tier !== "retired" &&
        canSelectFromTier(candidate, includeManual)
    )) {
      add(suite, { type: "tier", reason: `selected by --tier ${tier}` });
    }
  }

  const hasChangedSelection = changed || files.length > 0;
  let resolvedFiles = [];
  if (hasChangedSelection) {
    resolvedFiles = files.length > 0 ? [...new Set(files)] : resolveChangedFiles();
    const changedSelection = selectedFromChanged(pathRules, resolvedFiles);
    for (const [suiteId, ruleReasons] of changedSelection.entries()) {
      const suite = suiteById.get(suiteId);
      if (!suite) continue;
      add(suite, {
        type: "changed",
        files: resolvedFiles,
        rules: ruleReasons,
      });
    }
    if (resolvedFiles.length === 0 && explicitSuiteIds.length === 0 && tiers.length === 0) {
      return { selected: [], reasons, changedFiles: resolvedFiles };
    }
  }

  const onlyTierSet = onlyTiers.length > 0 ? new Set(onlyTiers) : null;
  const selected = [...reasons.keys()]
    .map((suiteId) => suiteById.get(suiteId))
    .filter((suite) => !onlyTierSet || onlyTierSet.has(suite.tier));

  const retainedIds = new Set(selected.map((suite) => suite.id));
  for (const suite of selected) {
    for (const subsumedId of suite.subsumes_suites ?? []) {
      if (!retainedIds.has(subsumedId)) continue;
      const subsumedWasExplicit = (reasons.get(subsumedId) ?? []).some(
        (reason) => reason.type === "explicit"
      );
      if (subsumedWasExplicit) continue;
      retainedIds.delete(subsumedId);
      reasons.get(suite.id)?.push({
        type: "subsumes",
        reason: `${suite.id} already executes the selected ${subsumedId} scope`,
      });
    }
  }

  return {
    selected: selected.filter((suite) => retainedIds.has(suite.id)),
    reasons,
    changedFiles: hasChangedSelection ? resolvedFiles : [],
  };
}

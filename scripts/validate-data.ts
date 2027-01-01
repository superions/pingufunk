#!/usr/bin/env node
/**
 * Data Validation Script
 * Validates youtube-sources.json, shows.json, and rulesets.json against strict Zod schemas
 * and checks duplicate IDs and regex pattern validity.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { z } from "zod";
import { mediathekProgrammeBindingSchema } from "../src/lib/mediathek-programme.ts";
import { youtubeRegistrySchema } from "../src/lib/youtube-catalogue.ts";

const ROOT_DIR = path.resolve(import.meta.dirname, "..");
const DATA_DIR = path.join(ROOT_DIR, "data");

interface ValidationResult {
  valid: boolean;
  errors: string[];
}

const episodeSchema = z
  .object({
    name: z.string(),
    seasonNumber: z.number().int().min(0),
    episodeNumber: z.number().int().min(1),
    aired: z.iso.date().nullable(),
    runtime: z.number().min(0).nullable().optional(),
  })
  .strict();

const showSchema = z
  .object({
    tvdbId: z.number().int().min(1),
    name: z.string().min(1).max(500),
    germanName: z.string().max(500),
    aliases: z.array(z.string()),
    mediathekProgrammes: mediathekProgrammeBindingSchema.array().max(100).optional(),
    episodes: z.array(episodeSchema),
  })
  .strict();

const showsFileSchema = z.array(showSchema);

const rulesetMediaSchema = z
  .object({
    media_id: z.number().int().min(1),
    media_name: z.string().min(1),
    media_type: z.enum(["show", "movie"]),
    media_tvdbId: z.number().int().min(1).nullable(),
    media_tmdbId: z.number().int().nullable().optional(),
    media_imdbId: z.string().nullable().optional(),
  })
  .strict();

const rulesetSchema = z
  .object({
    id: z.number().int().min(1),
    mediaId: z.number().int().min(1),
    topic: z.string().min(1),
    priority: z.number().int().min(0),
    filters: z.string(),
    titleRegexRules: z.string(),
    episodeRegex: z.string().nullable(),
    seasonRegex: z.string().nullable(),
    matchingStrategy: z.enum([
      "SeasonAndEpisodeNumber",
      "ItemTitleIncludes",
      "ItemTitleExact",
      "ItemTitleEqualsAirdate",
      "ByAbsoluteEpisodeNumber",
    ]),
    media: rulesetMediaSchema,
  })
  .strict();

const rulesetsFileSchema = z.array(rulesetSchema);

type Show = z.infer<typeof showSchema>;
type Ruleset = z.infer<typeof rulesetSchema>;

interface Filter {
  type: string;
  value: string | number;
}

interface TitleRegexRule {
  type: string;
  pattern?: string;
}

function loadJson(filePath: string): unknown {
  const content = fs.readFileSync(filePath, "utf-8");
  return JSON.parse(content);
}

function formatZodPath(issuePath: readonly PropertyKey[]): string {
  if (issuePath.length === 0) return "(root)";
  return "/" + issuePath.map((segment) => String(segment)).join("/");
}

function validateWithZod<T>(
  data: unknown,
  schema: z.ZodType<T>,
  dataName: string
): ValidationResult & { data?: T } {
  const result = schema.safeParse(data);
  if (!result.success) {
    const errors = result.error.issues.map(
      (issue) => `${dataName}${formatZodPath(issue.path)}: ${issue.message}`
    );
    return { valid: false, errors };
  }
  return { valid: true, errors: [], data: result.data };
}

function validateRegexPattern(pattern: string, context: string): string | null {
  try {
    new RegExp(pattern);
    return null;
  } catch (e) {
    return `Invalid regex in ${context}: "${pattern}" - ${(e as Error).message}`;
  }
}

function validateEmbeddedJson(jsonString: string, context: string): ValidationResult {
  try {
    JSON.parse(jsonString);
    return { valid: true, errors: [] };
  } catch (e) {
    return {
      valid: false,
      errors: [`Invalid embedded JSON in ${context}: ${(e as Error).message}`],
    };
  }
}

function validateRulesetRegexPatterns(rulesets: Ruleset[]): ValidationResult {
  const errors: string[] = [];

  for (const ruleset of rulesets) {
    const context = `ruleset ${ruleset.id} (${ruleset.topic})`;

    // Validate episodeRegex
    if (ruleset.episodeRegex && ruleset.episodeRegex.trim() !== "") {
      const err = validateRegexPattern(ruleset.episodeRegex, `${context} episodeRegex`);
      if (err) errors.push(err);
    }

    // Validate seasonRegex
    if (ruleset.seasonRegex && ruleset.seasonRegex.trim() !== "") {
      const err = validateRegexPattern(ruleset.seasonRegex, `${context} seasonRegex`);
      if (err) errors.push(err);
    }

    // Validate filters JSON and regex patterns within
    const filtersResult = validateEmbeddedJson(ruleset.filters, `${context} filters`);
    if (!filtersResult.valid) {
      errors.push(...filtersResult.errors);
    } else {
      const filters: Filter[] = JSON.parse(ruleset.filters);
      for (let i = 0; i < filters.length; i++) {
        const filter = filters[i];
        if (
          (filter.type === "Regex" || filter.type === "NotRegex") &&
          typeof filter.value === "string"
        ) {
          const err = validateRegexPattern(filter.value, `${context} filters[${i}]`);
          if (err) errors.push(err);
        }
      }
    }

    // Validate titleRegexRules JSON and regex patterns within
    const titleRulesResult = validateEmbeddedJson(
      ruleset.titleRegexRules,
      `${context} titleRegexRules`
    );
    if (!titleRulesResult.valid) {
      errors.push(...titleRulesResult.errors);
    } else {
      const titleRules: TitleRegexRule[] = JSON.parse(ruleset.titleRegexRules);
      for (let i = 0; i < titleRules.length; i++) {
        const rule = titleRules[i];
        if (rule.type === "regex" && rule.pattern) {
          const err = validateRegexPattern(rule.pattern, `${context} titleRegexRules[${i}]`);
          if (err) errors.push(err);
        }
      }
    }
  }

  return { valid: errors.length === 0, errors };
}

function checkDuplicateIds(rulesets: Ruleset[]): ValidationResult {
  const errors: string[] = [];
  const seenIds = new Set<number>();

  for (const ruleset of rulesets) {
    if (seenIds.has(ruleset.id)) {
      errors.push(`Duplicate ruleset ID: ${ruleset.id}`);
    }
    seenIds.add(ruleset.id);
  }

  return { valid: errors.length === 0, errors };
}

function checkDuplicateShowIds(shows: Show[]): ValidationResult {
  const errors: string[] = [];
  const seenIds = new Set<number>();

  for (const show of shows) {
    if (seenIds.has(show.tvdbId)) {
      errors.push(`Duplicate show tvdbId: ${show.tvdbId} (${show.name})`);
    }
    seenIds.add(show.tvdbId);
  }

  return { valid: errors.length === 0, errors };
}

async function main(): Promise<void> {
  console.log("Starting data validation...\n");
  let hasErrors = false;
  const allErrors: string[] = [];

  const youtube = youtubeRegistrySchema.safeParse(
    loadJson(path.join(DATA_DIR, "youtube-sources.json"))
  );
  if (
    !youtube.success ||
    youtube.data.channels.some((channel) => channel.enabled) ||
    youtube.data.programMappings.some((mapping) => mapping.enabled)
  ) {
    hasErrors = true;
    allErrors.push(
      "youtube-sources.json: invalid registry or active seed; all presets must be disabled"
    );
  }
  console.log(`YouTube seed: ${youtube.success && !hasErrors ? "PASS" : "FAIL"}`);

  // Validate shows.json
  console.log("Validating shows.json...");
  const showsPath = path.join(DATA_DIR, "shows.json");

  if (fs.existsSync(showsPath)) {
    const rawShows = loadJson(showsPath);

    // Schema validation (includes strict mediathekProgrammes validation)
    const showsSchemaResult = validateWithZod(rawShows, showsFileSchema, "shows.json");
    if (!showsSchemaResult.valid) {
      allErrors.push(...showsSchemaResult.errors);
      hasErrors = true;
    }

    // Duplicate check
    const showsForDuplicates = Array.isArray(rawShows) ? (rawShows as Show[]) : [];
    const showsDuplicateResult = checkDuplicateShowIds(showsForDuplicates);
    if (!showsDuplicateResult.valid) {
      allErrors.push(...showsDuplicateResult.errors);
      hasErrors = true;
    }

    console.log(`  Schema: ${showsSchemaResult.valid ? "PASS" : "FAIL"}`);
    console.log(`  Duplicates: ${showsDuplicateResult.valid ? "PASS" : "FAIL"}`);
  } else {
    console.log("  shows.json not found, skipping...");
  }

  // Validate rulesets.json
  console.log("\nValidating rulesets.json...");
  const rulesetsPath = path.join(DATA_DIR, "rulesets.json");

  if (fs.existsSync(rulesetsPath)) {
    const rawRulesets = loadJson(rulesetsPath);

    // Schema validation
    const rulesetsSchemaResult = validateWithZod(rawRulesets, rulesetsFileSchema, "rulesets.json");
    if (!rulesetsSchemaResult.valid) {
      allErrors.push(...rulesetsSchemaResult.errors);
      hasErrors = true;
    }

    const rulesetsForChecks = Array.isArray(rawRulesets) ? (rawRulesets as Ruleset[]) : [];

    // Duplicate check
    const rulesetsDuplicateResult = checkDuplicateIds(rulesetsForChecks);
    if (!rulesetsDuplicateResult.valid) {
      allErrors.push(...rulesetsDuplicateResult.errors);
      hasErrors = true;
    }

    // Regex validation
    const regexResult = validateRulesetRegexPatterns(rulesetsForChecks);
    if (!regexResult.valid) {
      allErrors.push(...regexResult.errors);
      hasErrors = true;
    }

    console.log(`  Schema: ${rulesetsSchemaResult.valid ? "PASS" : "FAIL"}`);
    console.log(`  Duplicates: ${rulesetsDuplicateResult.valid ? "PASS" : "FAIL"}`);
    console.log(`  Regex patterns: ${regexResult.valid ? "PASS" : "FAIL"}`);
  } else {
    console.log("  rulesets.json not found, skipping...");
  }

  // Summary
  console.log("\n" + "=".repeat(50));
  if (hasErrors) {
    console.log("VALIDATION FAILED\n");
    console.log("Errors:");
    for (const error of allErrors) {
      console.log(`  - ${error}`);
    }
    process.exit(1);
  } else {
    console.log("VALIDATION PASSED");
    console.log("All data files are valid.");
  }
}

main().catch((e) => {
  console.error("Validation script failed:", e);
  process.exit(1);
});

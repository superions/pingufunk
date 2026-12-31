import { z } from "zod";
import { parseGermanDate, resolveFallbackAirDate } from "@/lib/german-date";
import { MAX_REGEX_LENGTH, validateSafeRegex } from "@/lib/safe-regex";

// Prevent Zod v4's browser JIT probe (`new Function`) from triggering strict CSP `script-src: eval` violations.
if (typeof window !== "undefined") {
  z.config({ jitless: true });
}
import type {
  ApiResultItem,
  Filter,
  MatchingStrategy,
  MatchType,
  Ruleset,
  RulesetExtractField,
  TitleRegexRule,
  TitleRegexRuleType,
} from "@/types";

export { validateSafeRegex };

export const CANONICAL_MATCHING_STRATEGIES = [
  "SeasonAndEpisodeNumber",
  "ItemTitleExact",
  "ItemTitleIncludes",
  "ItemTitleEqualsAirdate",
  "ByAbsoluteEpisodeNumber",
] as const;

export type CanonicalMatchingStrategy = (typeof CANONICAL_MATCHING_STRATEGIES)[number];

const RULESET_EXTRACT_FIELDS = ["title", "description", "topic", "url_website"] as const;

const RULESET_FIELDS = [
  "channel",
  "topic",
  "title",
  "description",
  "timestamp",
  "duration",
  "size",
  "url_website",
  "url_video",
  "url_video_low",
  "url_video_hd",
] as const;

const RULESET_MATCH_TYPES = [
  "ExactMatch",
  "Contains",
  "Regex",
  "NotExactMatch",
  "NotContains",
  "NotRegex",
  "GreaterThan",
  "LessThan",
] as const;

const safeRegexString = z.string().superRefine((value, ctx) => {
  if (value === "") return;
  const check = validateSafeRegex(value);
  if (!check.ok) {
    ctx.addIssue({ code: "custom", message: check.error });
  }
});

export const rulesetFilterSchema = z
  .object({
    attribute: z.enum(RULESET_FIELDS),
    type: z.enum(RULESET_MATCH_TYPES),
    value: z.union([z.string().max(MAX_REGEX_LENGTH), z.number().finite()]),
    caseInsensitive: z.boolean().optional(),
  })
  .strict()
  .superRefine((filter, ctx) => {
    if (filter.type === "Regex" || filter.type === "NotRegex") {
      const check = validateSafeRegex(String(filter.value));
      if (!check.ok) {
        ctx.addIssue({ code: "custom", path: ["value"], message: check.error });
      }
    }
    if (filter.type === "GreaterThan" || filter.type === "LessThan") {
      const parsed = Number(filter.value);
      if (!Number.isFinite(parsed)) {
        ctx.addIssue({
          code: "custom",
          path: ["value"],
          message: "Numerischer Filterwert erwartet.",
        });
      }
    }
  });

const rulesetTitleRegexRuleSchema = z
  .discriminatedUnion("type", [
    z
      .object({
        type: z.literal("static"),
        value: z.string().max(256),
      })
      .strict(),
    z
      .object({
        type: z.literal("regex"),
        field: z.enum(RULESET_FIELDS),
        pattern: z.string().min(1).max(MAX_REGEX_LENGTH),
      })
      .strict(),
    z
      .object({
        type: z.literal("replace"),
        field: z.enum(RULESET_FIELDS),
        pattern: z.string().min(1).max(MAX_REGEX_LENGTH),
        replacement: z.string().max(256),
      })
      .strict(),
  ])
  .superRefine((rule, ctx) => {
    if (rule.type === "regex" || rule.type === "replace") {
      const check = validateSafeRegex(rule.pattern);
      if (!check.ok) {
        ctx.addIssue({ code: "custom", path: ["pattern"], message: check.error });
      }
    }
  });

function parseJsonArrayInput(raw: unknown): unknown {
  if (Array.isArray(raw)) return raw;
  if (typeof raw === "string") {
    if (raw.length > 64 * 1024) return Symbol("too-large");
    try {
      return JSON.parse(raw);
    } catch {
      return Symbol("invalid-json");
    }
  }
  return raw;
}

function parseJsonObjectInput(raw: unknown): unknown {
  if (raw && typeof raw === "object" && !Array.isArray(raw)) return raw;
  if (typeof raw === "string") {
    if (raw.length > 16 * 1024) return Symbol("too-large");
    if (raw.trim() === "") return {};
    try {
      const parsed: unknown = JSON.parse(raw);
      return parsed && typeof parsed === "object" && !Array.isArray(parsed)
        ? parsed
        : Symbol("not-object");
    } catch {
      return Symbol("invalid-json");
    }
  }
  return raw;
}

const filtersArraySchema = z.preprocess(parseJsonArrayInput, z.array(rulesetFilterSchema).max(32));

const titleRegexRulesArraySchema = z.preprocess(
  parseJsonArrayInput,
  z.array(rulesetTitleRegexRuleSchema).max(32)
);

const seasonMapObjectSchema = z.preprocess(
  parseJsonObjectInput,
  z
    .record(z.string().trim().min(1).max(32), z.coerce.number().int().min(0).max(9999))
    .refine((map) => Object.keys(map).length <= 128, {
      message: "seasonMap darf höchstens 128 Einträge enthalten.",
    })
);

const staticSeasonSchema = z
  .union([z.null(), z.literal(""), z.coerce.number().int().min(0).max(9999)])
  .optional()
  .transform((value): number | null =>
    value === undefined || value === null || value === "" ? null : value
  );

const sharedRulesetPowerFields = {
  priority: z.coerce.number().int().min(-1000).max(1000).default(0),
  seasonOffset: z.coerce.number().int().min(-1000).max(1000).default(0),
  episodeOffset: z.coerce.number().int().min(-10000).max(10000).default(0),
  staticSeason: staticSeasonSchema,
  seasonMap: seasonMapObjectSchema.optional(),
  seasonMapJson: seasonMapObjectSchema.optional(),
  extractField: z.enum(RULESET_EXTRACT_FIELDS).default("title"),
};

function mergeSeasonMapField<
  T extends { seasonMap?: Record<string, number>; seasonMapJson?: Record<string, number> },
>(
  data: T,
  ctx: z.RefinementCtx
): Omit<T, "seasonMap" | "seasonMapJson"> & { seasonMap: Record<string, number> } {
  if (
    data.seasonMap !== undefined &&
    data.seasonMapJson !== undefined &&
    JSON.stringify(data.seasonMap) !== JSON.stringify(data.seasonMapJson)
  ) {
    ctx.addIssue({
      code: "custom",
      path: ["seasonMap"],
      message: "seasonMap und seasonMapJson widersprechen sich.",
    });
  }
  const { seasonMapJson, seasonMap, ...rest } = data;
  return { ...rest, seasonMap: seasonMap ?? seasonMapJson ?? {} };
}

export const rulesetSaveSchema = z
  .object({
    id: z.string().trim().min(1).max(128).optional(),
    topic: z.string().trim().min(1, "Topic erforderlich").max(300),
    tvdbId: z.coerce.number().int().positive("Gültige positive TVDB-ID erforderlich"),
    showName: z.string().trim().min(1, "Show-Name erforderlich").max(300),
    germanName: z
      .string()
      .trim()
      .max(300)
      .nullable()
      .optional()
      .transform((v) => (v && v.length > 0 ? v : null)),
    matchingStrategy: z.enum(CANONICAL_MATCHING_STRATEGIES),
    filters: filtersArraySchema.default([]),
    seasonRegex: safeRegexString.default(""),
    episodeRegex: safeRegexString.default(""),
    titleRegexRules: titleRegexRulesArraySchema.default([]),
    ...sharedRulesetPowerFields,
  })
  .strict()
  .transform(mergeSeasonMapField);

export const rulesetTestSchema = z
  .object({
    topic: z.string().trim().min(1, "Topic erforderlich").max(300),
    tvdbId: z.coerce.number().int().positive().optional(),
    matchingStrategy: z.enum(CANONICAL_MATCHING_STRATEGIES),
    filters: filtersArraySchema.default([]),
    seasonRegex: safeRegexString.default(""),
    episodeRegex: safeRegexString.default(""),
    titleRegexRules: titleRegexRulesArraySchema.default([]),
    ...sharedRulesetPowerFields,
  })
  .strict()
  .transform(mergeSeasonMapField);

export const rulesetSuggestSchema = z
  .object({
    topic: z.string().trim().min(1).max(300).optional(),
    tvdbId: z.coerce.number().int().positive().optional(),
    showName: z.string().trim().min(1).max(300).optional(),
    germanName: z
      .string()
      .trim()
      .max(300)
      .nullable()
      .optional()
      .transform((v) => (v && v.length > 0 ? v : null)),
  })
  .strict()
  .refine((data) => Boolean(data.topic || data.showName || data.germanName || data.tvdbId), {
    message: "Mindestens topic, showName oder tvdbId erforderlich.",
  });

export type RulesetTestDraft = z.infer<typeof rulesetTestSchema>;
type RulesetDryRunDraft = Pick<
  RulesetTestDraft,
  "topic" | "matchingStrategy" | "filters" | "seasonRegex" | "episodeRegex" | "titleRegexRules"
> &
  Partial<
    Pick<
      RulesetTestDraft,
      | "tvdbId"
      | "priority"
      | "seasonOffset"
      | "episodeOffset"
      | "staticSeason"
      | "seasonMap"
      | "extractField"
    >
  >;

export interface RulesetCoordinateConfig {
  seasonRegex: string | null;
  episodeRegex: string | null;
  extractField?: RulesetExtractField | string | null;
  seasonOffset?: number | null;
  episodeOffset?: number | null;
  staticSeason?: number | null;
  seasonMap?: Record<string, number> | string | null;
}

export function normalizeExtractField(raw: unknown): RulesetExtractField {
  return (RULESET_EXTRACT_FIELDS as readonly string[]).includes(String(raw ?? ""))
    ? (raw as RulesetExtractField)
    : "title";
}

export function parseSeasonMap(raw: unknown): Record<string, number> {
  if (!raw) return {};
  let candidate: unknown = raw;
  if (typeof raw === "string") {
    if (raw.length > 16 * 1024 || raw.trim() === "") return {};
    try {
      candidate = JSON.parse(raw);
    } catch {
      return {};
    }
  }
  if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) return {};
  const result: Record<string, number> = {};
  let count = 0;
  for (const [key, value] of Object.entries(candidate)) {
    const trimmed = key.trim();
    if (!trimmed || trimmed.length > 32) continue;
    if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value > 9999) {
      continue;
    }
    result[trimmed] = value;
    count++;
    if (count >= 128) break;
  }
  return result;
}

function getFieldValue(item: ApiResultItem, fieldName: string): string {
  switch (fieldName) {
    case "channel":
      return item.channel;
    case "topic":
      return item.topic;
    case "title":
      return item.title;
    case "description":
      return item.description;
    case "timestamp":
      return item.filmlisteTimestamp.toString();
    case "duration":
      return item.duration.toString();
    case "size":
      return item.size.toString();
    case "url_website":
      return item.url_website;
    case "url_video":
      return item.url_video;
    case "url_video_low":
      return item.url_video_low;
    case "url_video_hd":
      return item.url_video_hd;
    default:
      return "";
  }
}

export function filterMatches(item: ApiResultItem, filter: Filter): boolean {
  const attributeValue = getFieldValue(item, filter.attribute);
  const filterValue = String(filter.value);
  // Normalize legacy `"LowerThan"` alias shipped in bundled `data/rulesets.json` (Doctor Who).
  const normalizedType =
    (filter.type as string) === "LowerThan" ? ("LessThan" as MatchType) : filter.type;

  switch (normalizedType) {
    case "ExactMatch" as MatchType:
      return attributeValue.toLowerCase() === filterValue.toLowerCase();
    case "NotExactMatch" as MatchType:
      return attributeValue.toLowerCase() !== filterValue.toLowerCase();
    case "Contains" as MatchType:
      return attributeValue.toLowerCase().includes(filterValue.toLowerCase());
    case "NotContains" as MatchType:
      return !attributeValue.toLowerCase().includes(filterValue.toLowerCase());
    case "Regex" as MatchType: {
      if (!validateSafeRegex(filterValue).ok) return false;
      try {
        return new RegExp(filterValue, filter.caseInsensitive ? "i" : "").test(attributeValue);
      } catch {
        return false;
      }
    }
    case "NotRegex" as MatchType: {
      // Fail closed on invalid or unsafe regex patterns so malformed filters never match blindly.
      if (!validateSafeRegex(filterValue).ok) return false;
      try {
        return !new RegExp(filterValue, filter.caseInsensitive ? "i" : "").test(attributeValue);
      } catch {
        return false;
      }
    }
    case "GreaterThan" as MatchType: {
      const attrNum = parseFloat(attributeValue);
      const filterNum = parseFloat(filterValue);
      // Duration filter values are authored in minutes while catalogue durations are stored in seconds.
      const threshold = filter.attribute === "duration" ? filterNum * 60 : filterNum;
      return !Number.isNaN(attrNum) && !Number.isNaN(filterNum) && attrNum > threshold;
    }
    case "LessThan" as MatchType: {
      const attrNum = parseFloat(attributeValue);
      const filterNum = parseFloat(filterValue);
      const threshold = filter.attribute === "duration" ? filterNum * 60 : filterNum;
      return !Number.isNaN(attrNum) && !Number.isNaN(filterNum) && attrNum < threshold;
    }
    default:
      return false;
  }
}

function extractValueUsingRegex(
  item: ApiResultItem,
  pattern: string | null,
  field: RulesetExtractField | string = "title"
): string | null {
  if (!pattern || !validateSafeRegex(pattern).ok) return null;
  const fieldValue = getFieldValue(item, normalizeExtractField(field));
  if (!fieldValue) return null;
  try {
    const match = fieldValue.match(pattern);
    return match && match.length > 1 ? match[1] : null;
  } catch {
    return null;
  }
}

/**
 * Resolve target `(season, episode)` coordinates with shared support for `extractField`,
 * `staticSeason`, `seasonMap`, `seasonOffset`, and `episodeOffset`. Shared between live
 * Stage-3 matching (`series-rulesets.ts`) and dry-run previews so both never diverge.
 */
export function resolveRulesetSeasonAndEpisode(
  item: ApiResultItem,
  config: RulesetCoordinateConfig
): { season: number | null; episode: number | null } {
  const field = normalizeExtractField(config.extractField);
  let season: number | null = null;
  if (
    typeof config.staticSeason === "number" &&
    Number.isInteger(config.staticSeason) &&
    config.staticSeason >= 0
  ) {
    season = config.staticSeason;
  } else {
    const seasonStr = extractValueUsingRegex(item, config.seasonRegex, field);
    if (seasonStr !== null) {
      const map = parseSeasonMap(config.seasonMap);
      const rawKey = seasonStr.trim();
      const parsedRaw = Number.parseInt(rawKey, 10);
      const numericKey = Number.isInteger(parsedRaw) ? String(parsedRaw) : null;
      if (Object.hasOwn(map, rawKey)) {
        season = map[rawKey];
      } else if (numericKey !== null && Object.hasOwn(map, numericKey)) {
        season = map[numericKey];
      } else if (Number.isInteger(parsedRaw)) {
        const mapped = parsedRaw + (config.seasonOffset ?? 0);
        season = mapped >= 0 ? mapped : null;
      }
    }
  }

  const episodeStr = extractValueUsingRegex(item, config.episodeRegex, field);
  let episode: number | null = null;
  if (episodeStr !== null) {
    const parsedEp = Number.parseInt(episodeStr.trim(), 10);
    if (Number.isInteger(parsedEp)) {
      const mappedEp = parsedEp + (config.episodeOffset ?? 0);
      episode = mappedEp > 0 ? mappedEp : null;
    }
  }
  return { season, episode };
}

export function resolveRulesetAbsoluteEpisode(
  item: ApiResultItem,
  config: RulesetCoordinateConfig
): number | null {
  const field = normalizeExtractField(config.extractField);
  const episodeStr = extractValueUsingRegex(item, config.episodeRegex, field);
  if (episodeStr === null) return null;
  const parsed = Number.parseInt(episodeStr.trim(), 10);
  if (!Number.isInteger(parsed)) return null;
  const mapped = parsed + (config.episodeOffset ?? 0);
  return mapped > 0 ? mapped : null;
}

export function buildTitleFromRegexRules(item: ApiResultItem, rulesJson: string): string | null {
  let rules: TitleRegexRule[];
  try {
    const parsed: unknown = JSON.parse(rulesJson);
    if (!Array.isArray(parsed)) return null;
    rules = parsed as TitleRegexRule[];
  } catch {
    return null;
  }
  let parts: string[] = [];
  for (const rule of rules) {
    if (rule.type === ("static" as TitleRegexRuleType)) {
      if (rule.value) parts.push(rule.value);
    } else if (rule.type === ("regex" as TitleRegexRuleType)) {
      if (!rule.field || !rule.pattern || !validateSafeRegex(rule.pattern).ok) continue;
      const fieldValue = getFieldValue(item, rule.field);
      if (!fieldValue) continue;
      try {
        const match = fieldValue.match(rule.pattern);
        if (match) parts.push(match.length > 1 ? match[1] : match[0]);
      } catch {
        /* Invalid regex rule is ignored safely. */
      }
    } else if (rule.type === ("replace" as TitleRegexRuleType)) {
      if (
        !rule.field ||
        !rule.pattern ||
        typeof rule.replacement !== "string" ||
        !validateSafeRegex(rule.pattern).ok
      ) {
        continue;
      }
      const sourceText = parts.length > 0 ? parts.join("") : getFieldValue(item, rule.field);
      if (!sourceText) continue;
      try {
        const replaced = sourceText.replace(new RegExp(rule.pattern, "g"), rule.replacement);
        parts = [replaced];
      } catch {
        /* Invalid regex rule is ignored safely. */
      }
    }
  }
  const combined = parts.join("");
  return combined.length > 0 ? combined : null;
}

export function draftToRuntimeRuleset(draft: RulesetTestDraft): Ruleset {
  const tvdbId = draft.tvdbId ?? 0;
  return {
    id: 0,
    mediaId: tvdbId,
    topic: draft.topic,
    priority: draft.priority,
    filters: JSON.stringify(draft.filters),
    titleRegexRules: JSON.stringify(draft.titleRegexRules),
    episodeRegex: draft.episodeRegex || null,
    seasonRegex: draft.seasonRegex || null,
    seasonOffset: draft.seasonOffset,
    episodeOffset: draft.episodeOffset,
    staticSeason: draft.staticSeason,
    seasonMap: draft.seasonMap,
    extractField: draft.extractField,
    matchingStrategy: draft.matchingStrategy as MatchingStrategy,
    media: {
      media_id: tvdbId,
      media_name: draft.topic,
      media_type: "show",
      media_tvdbId: tvdbId > 0 ? tvdbId : null,
      media_tmdbId: null,
      media_imdbId: null,
    },
  };
}

export interface RulesetDryRunResolvedEpisode {
  seasonNumber: number;
  episodeNumber: number;
  name: string;
  aired: string | null;
  runtimeMinutes: number | null;
}

export interface RulesetDryRunCandidate {
  channel: string;
  topic: string;
  title: string;
  duration: number;
  matched: boolean;
  season: number | null;
  episode: number | null;
  absoluteEpisode: number | null;
  extractedTitle: string | null;
  extractedAirDate: string | null;
  rejectionReason: string | null;
  resolvedEpisode?: RulesetDryRunResolvedEpisode | null;
  runtimeRejected?: boolean;
  expectedRuntimeMinutes?: number | null;
}

/**
 * Evaluate a ruleset draft against one catalogue item using the exact same pure helpers as
 * `series-rulesets.ts` so dry-run previews and live matching never diverge.
 */
export function evaluateRulesetDraftAgainstItem(
  item: ApiResultItem,
  draft: RulesetDryRunDraft
): RulesetDryRunCandidate {
  const base = {
    channel: item.channel,
    topic: item.topic,
    title: item.title,
    duration: item.duration,
    season: null as number | null,
    episode: null as number | null,
    absoluteEpisode: null as number | null,
    extractedTitle: null as string | null,
    extractedAirDate: null as string | null,
  };

  for (const filter of draft.filters) {
    if (!filterMatches(item, filter as Filter)) {
      return {
        ...base,
        matched: false,
        rejectionReason: `Filter nicht erfüllt: ${filter.attribute} ${filter.type} "${filter.value}"`,
      };
    }
  }

  const rulesJson = JSON.stringify(draft.titleRegexRules);
  switch (draft.matchingStrategy) {
    case "SeasonAndEpisodeNumber": {
      const { season, episode } = resolveRulesetSeasonAndEpisode(item, draft);
      if (season !== null && episode !== null) {
        return { ...base, matched: true, season, episode, rejectionReason: null };
      }
      return {
        ...base,
        matched: false,
        season,
        episode,
        rejectionReason: "seasonRegex oder episodeRegex lieferte keine gültige Capture-Gruppe.",
      };
    }
    case "ByAbsoluteEpisodeNumber": {
      const abs = resolveRulesetAbsoluteEpisode(item, draft);
      if (abs !== null) {
        return { ...base, matched: true, absoluteEpisode: abs, rejectionReason: null };
      }
      return {
        ...base,
        matched: false,
        rejectionReason: "episodeRegex lieferte keine positive absolute Episodennummer.",
      };
    }
    case "ItemTitleEqualsAirdate": {
      const extracted = buildTitleFromRegexRules(item, rulesJson) || item.title;
      const parsedDate = parseGermanDate(extracted);
      if (parsedDate) {
        return {
          ...base,
          matched: true,
          extractedTitle: extracted,
          extractedAirDate: parsedDate.toISOString().slice(0, 10),
          rejectionReason: null,
        };
      }
      const fallbackDate = resolveFallbackAirDate(item, true);
      if (fallbackDate) {
        return {
          ...base,
          matched: true,
          extractedTitle: extracted,
          extractedAirDate: fallbackDate.toISOString().slice(0, 10),
          rejectionReason: null,
        };
      }
      return {
        ...base,
        matched: false,
        extractedTitle: extracted,
        rejectionReason: "Kein gültiges Sendedatum extrahierbar.",
      };
    }
    case "ItemTitleExact":
    case "ItemTitleIncludes": {
      const extracted = buildTitleFromRegexRules(item, rulesJson) || item.title;
      if (!extracted.trim()) {
        return {
          ...base,
          matched: false,
          rejectionReason: "Kein Episodentitel extrahierbar.",
        };
      }
      return {
        ...base,
        matched: true,
        extractedTitle: extracted.trim(),
        rejectionReason: null,
      };
    }
  }
}

import { z } from "zod";
import { sourceEpoch } from "@/lib/content-dates";
import { formatBerlinCalendarDate, parseGermanDate } from "@/lib/german-date";
import { MAX_REGEX_LENGTH, validateSafeRegex } from "@/lib/safe-regex";
import type { ApiResultItem, Filter, MatchType, TitleRegexRule, TitleRegexRuleType } from "@/types";

export { validateSafeRegex };

export const CANONICAL_MATCHING_STRATEGIES = [
  "SeasonAndEpisodeNumber",
  "ItemTitleExact",
  "ItemTitleIncludes",
  "ItemTitleEqualsAirdate",
  "ByAbsoluteEpisodeNumber",
] as const;

export type CanonicalMatchingStrategy = (typeof CANONICAL_MATCHING_STRATEGIES)[number];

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
  "NotContains",
  "Regex",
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

function normalizeLegacyFilterInput(raw: unknown): unknown {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return raw;
  const record = raw as Record<string, unknown>;
  // Bundled RundfunkArr rulesets use "LowerThan" (e.g. Doctor Who); normalize canonically.
  if (record.type === "LowerThan") {
    return { ...record, type: "LessThan" };
  }
  return raw;
}

function normalizeLegacyTitleRuleInput(raw: unknown): unknown {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return raw;
  const record = raw as Record<string, unknown>;
  // Strip unused legacy sibling keys from RundfunkArr rulesets while keeping unknown keys rejected.
  if (record.type === "regex" && typeof record.value === "string") {
    const { value: _unused, ...rest } = record;
    return rest;
  }
  if (record.type === "static") {
    const rest: Record<string, unknown> = { ...record };
    if (typeof rest.field === "string") delete rest.field;
    if (typeof rest.pattern === "string") delete rest.pattern;
    return rest;
  }
  return raw;
}

export const rulesetFilterSchema = z.preprocess(
  normalizeLegacyFilterInput,
  z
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
    })
);

const rulesetTitleRegexRuleSchema = z.preprocess(
  normalizeLegacyTitleRuleInput,
  z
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
    ])
    .superRefine((rule, ctx) => {
      if (rule.type === "regex") {
        const check = validateSafeRegex(rule.pattern);
        if (!check.ok) {
          ctx.addIssue({ code: "custom", path: ["pattern"], message: check.error });
        }
      }
    })
);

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

const filtersArraySchema = z.preprocess(parseJsonArrayInput, z.array(rulesetFilterSchema).max(32));

const titleRegexRulesArraySchema = z.preprocess(
  parseJsonArrayInput,
  z.array(rulesetTitleRegexRuleSchema).max(32)
);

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
  })
  .strict();

export const rulesetTestSchema = z
  .object({
    topic: z.string().trim().min(1, "Topic erforderlich").max(300),
    tvdbId: z.coerce.number().int().positive().optional(),
    matchingStrategy: z.enum(CANONICAL_MATCHING_STRATEGIES),
    filters: filtersArraySchema.default([]),
    seasonRegex: safeRegexString.default(""),
    episodeRegex: safeRegexString.default(""),
    titleRegexRules: titleRegexRulesArraySchema.default([]),
  })
  .strict();

export type RulesetTestDraft = z.infer<typeof rulesetTestSchema>;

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
      return (
        sourceEpoch(item.contentDates?.broadcastAt) ??
        sourceEpoch(item.filmlisteTimestamp) ??
        item.filmlisteTimestamp
      ).toString();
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
  const normalizedType = (filter.type as string) === "LowerThan" ? "LessThan" : filter.type;
  // Duration filters specify minutes while ApiResultItem.duration is seconds; all other numeric fields compare raw units.
  const numericMultiplier = filter.attribute === "duration" ? 60 : 1;
  switch (normalizedType) {
    case "ExactMatch" as MatchType:
      return attributeValue.toLowerCase() === filterValue.toLowerCase();
    case "Contains" as MatchType:
      return attributeValue.toLowerCase().includes(filterValue.toLowerCase());
    case "NotContains" as MatchType:
      return !attributeValue.toLowerCase().includes(filterValue.toLowerCase());
    case "Regex" as MatchType:
    case "NotRegex" as MatchType: {
      if (!validateSafeRegex(filterValue).ok) return false;
      try {
        const matched = new RegExp(filterValue, filter.caseInsensitive ? "i" : "").test(
          attributeValue
        );
        return normalizedType === ("NotRegex" as MatchType) ? !matched : matched;
      } catch {
        return false;
      }
    }
    case "GreaterThan" as MatchType: {
      const attrNum = parseFloat(attributeValue);
      const filterNum = parseFloat(filterValue);
      return (
        !Number.isNaN(attrNum) &&
        !Number.isNaN(filterNum) &&
        attrNum > filterNum * numericMultiplier
      );
    }
    case "LessThan" as MatchType: {
      const attrNum = parseFloat(attributeValue);
      const filterNum = parseFloat(filterValue);
      return (
        !Number.isNaN(attrNum) &&
        !Number.isNaN(filterNum) &&
        attrNum < filterNum * numericMultiplier
      );
    }
    default:
      return false;
  }
}

export function extractValueUsingRegex(item: ApiResultItem, pattern: string | null): string | null {
  if (!pattern || !validateSafeRegex(pattern).ok) return null;
  // Support bundled RundfunkArr static coordinate literals (e.g. "S01", "S2024", "E02") when no capture group exists.
  const staticCoordinate = /^[SE](\d{1,4})$/.exec(pattern.trim());
  if (staticCoordinate) {
    return staticCoordinate[1];
  }
  const fieldValue = getFieldValue(item, "title");
  if (!fieldValue) return null;
  try {
    const match = fieldValue.match(pattern);
    return match && match.length > 1 ? match[1] : null;
  } catch {
    return null;
  }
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
  const parts: string[] = [];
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
    }
  }
  return parts.length > 0 ? parts.join("") : null;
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
}

/**
 * Evaluate a ruleset draft against one catalogue item using the exact same pure helpers as
 * `series-rulesets.ts` so dry-run previews and live matching never diverge.
 */
export function evaluateRulesetDraftAgainstItem(
  item: ApiResultItem,
  draft: RulesetTestDraft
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
      const seasonStr = extractValueUsingRegex(item, draft.seasonRegex || null);
      const episodeStr = extractValueUsingRegex(item, draft.episodeRegex || null);
      const season = seasonStr !== null ? Number.parseInt(seasonStr, 10) : Number.NaN;
      const episode = episodeStr !== null ? Number.parseInt(episodeStr, 10) : Number.NaN;
      if (Number.isInteger(season) && Number.isInteger(episode)) {
        return { ...base, matched: true, season, episode, rejectionReason: null };
      }
      return {
        ...base,
        matched: false,
        season: Number.isInteger(season) ? season : null,
        episode: Number.isInteger(episode) ? episode : null,
        rejectionReason: "seasonRegex oder episodeRegex lieferte keine gültige Capture-Gruppe.",
      };
    }
    case "ByAbsoluteEpisodeNumber": {
      const episodeStr = extractValueUsingRegex(item, draft.episodeRegex || null);
      const abs = episodeStr !== null ? Number.parseInt(episodeStr, 10) : Number.NaN;
      if (Number.isInteger(abs) && abs > 0) {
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
      const epoch =
        sourceEpoch(item.contentDates?.broadcastAt) ?? sourceEpoch(item.filmlisteTimestamp);
      if (epoch !== undefined) {
        return {
          ...base,
          matched: true,
          extractedTitle: extracted,
          extractedAirDate: formatBerlinCalendarDate(new Date(epoch * 1000)),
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

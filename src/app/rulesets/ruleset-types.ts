import {
  CANONICAL_MATCHING_STRATEGIES,
  type CanonicalMatchingStrategy,
} from "@/matching/ruleset-eval";
import type { Filter, RulesetExtractField, TitleRegexRule } from "@/types";

export interface RulesetAdvancedState {
  priority: string;
  extractField: RulesetExtractField;
  seasonOffset: string;
  episodeOffset: string;
  staticSeason: string;
  seasonMapJson: string;
}

export interface RulesetRecord {
  id: string;
  topic: string;
  tvdbId: number;
  showName: string;
  germanName: string | null;
  priority?: number;
  matchingStrategy: string;
  filters: string;
  episodeRegex: string;
  seasonRegex: string;
  seasonOffset?: number;
  episodeOffset?: number;
  staticSeason?: number | null;
  seasonMapJson?: string;
  extractField?: RulesetExtractField;
  titleRegexRules: string;
  createdAt: string | null;
  updatedAt: string | null;
  source?: "user" | "bundled";
  readOnly?: boolean;
}

export const STRATEGY_LABELS: Record<CanonicalMatchingStrategy, string> = {
  SeasonAndEpisodeNumber: "Staffel & Episode (S+E)",
  ItemTitleExact: "Episodentitel (exakt)",
  ItemTitleIncludes: "Episodentitel (enthält)",
  ItemTitleEqualsAirdate: "Ausstrahlungsdatum (Airdate)",
  ByAbsoluteEpisodeNumber: "Absolute Episodennummer",
};

export const EXTRACT_FIELD_LABELS: Record<RulesetExtractField, string> = {
  title: "Titel (Standard)",
  description: "Beschreibung",
  topic: "Topic",
  url_website: "Mediathek-URL",
};

export function normalizeStrategy(raw: string | undefined): CanonicalMatchingStrategy {
  if (raw === "ByAirDate") return "ItemTitleEqualsAirdate";
  if ((CANONICAL_MATCHING_STRATEGIES as readonly string[]).includes(raw ?? "")) {
    return raw as CanonicalMatchingStrategy;
  }
  return "SeasonAndEpisodeNumber";
}

export function safeParseFilters(raw: string): Filter[] | null {
  try {
    const parsed: unknown = JSON.parse(raw.trim() || "[]");
    return Array.isArray(parsed) ? (parsed as Filter[]) : null;
  } catch {
    return null;
  }
}

export function safeParseTitleRules(raw: string): TitleRegexRule[] | null {
  try {
    const parsed: unknown = JSON.parse(raw.trim() || "[]");
    return Array.isArray(parsed) ? (parsed as TitleRegexRule[]) : null;
  } catch {
    return null;
  }
}

export function safeParseSeasonMap(raw: string): Record<string, number> | null {
  try {
    const trimmed = raw.trim();
    if (!trimmed) return {};
    const parsed: unknown = JSON.parse(trimmed);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const out: Record<string, number> = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      const n = Number(v);
      if (!Number.isInteger(n) || n < 0 || n > 9999) return null;
      out[k] = n;
    }
    return out;
  } catch {
    return null;
  }
}

/** Serialize one custom/bundled ruleset into a portable single-ruleset JSON export. */
export function buildSingleRulesetExportPayload(rs: RulesetRecord) {
  return {
    schema: "pingufunk_ruleset_v1",
    topic: rs.topic,
    tvdbId: rs.tvdbId,
    showName: rs.showName,
    germanName: rs.germanName,
    priority: rs.priority ?? 0,
    matchingStrategy: normalizeStrategy(rs.matchingStrategy),
    filters: safeParseFilters(rs.filters) ?? [],
    seasonRegex: rs.seasonRegex ?? "",
    episodeRegex: rs.episodeRegex ?? "",
    seasonOffset: rs.seasonOffset ?? 0,
    episodeOffset: rs.episodeOffset ?? 0,
    staticSeason: rs.staticSeason ?? null,
    seasonMap: safeParseSeasonMap(rs.seasonMapJson ?? "{}") ?? {},
    extractField: rs.extractField ?? "title",
    titleRegexRules: safeParseTitleRules(rs.titleRegexRules) ?? [],
  };
}

/** Parse a single-ruleset JSON import into an unsaved RulesetRecord template (`id: ""`). */
export function parseSingleRulesetImport(rawText: string): RulesetRecord | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const obj = parsed as Record<string, unknown>;
  if (typeof obj.topic !== "string" || !obj.topic.trim()) return null;
  const tvdbId = Number(obj.tvdbId);
  if (!Number.isInteger(tvdbId) || tvdbId <= 0) return null;
  const showName =
    typeof obj.showName === "string" && obj.showName.trim()
      ? obj.showName.trim()
      : obj.topic.trim();
  const filtersStr = Array.isArray(obj.filters)
    ? JSON.stringify(obj.filters)
    : typeof obj.filters === "string"
      ? obj.filters
      : "[]";
  const titleRulesStr = Array.isArray(obj.titleRegexRules)
    ? JSON.stringify(obj.titleRegexRules)
    : typeof obj.titleRegexRules === "string"
      ? obj.titleRegexRules
      : "[]";
  const seasonMapStr =
    obj.seasonMap && typeof obj.seasonMap === "object" && !Array.isArray(obj.seasonMap)
      ? JSON.stringify(obj.seasonMap)
      : typeof obj.seasonMapJson === "string"
        ? obj.seasonMapJson
        : "{}";

  return {
    id: "",
    topic: obj.topic.trim(),
    tvdbId,
    showName,
    germanName:
      typeof obj.germanName === "string" && obj.germanName.trim() ? obj.germanName.trim() : null,
    priority: typeof obj.priority === "number" && Number.isInteger(obj.priority) ? obj.priority : 0,
    matchingStrategy: normalizeStrategy(
      typeof obj.matchingStrategy === "string" ? obj.matchingStrategy : undefined
    ),
    filters: filtersStr,
    seasonRegex: typeof obj.seasonRegex === "string" ? obj.seasonRegex : "",
    episodeRegex: typeof obj.episodeRegex === "string" ? obj.episodeRegex : "",
    seasonOffset:
      typeof obj.seasonOffset === "number" && Number.isInteger(obj.seasonOffset)
        ? obj.seasonOffset
        : 0,
    episodeOffset:
      typeof obj.episodeOffset === "number" && Number.isInteger(obj.episodeOffset)
        ? obj.episodeOffset
        : 0,
    staticSeason:
      typeof obj.staticSeason === "number" && Number.isInteger(obj.staticSeason)
        ? obj.staticSeason
        : null,
    seasonMapJson: seasonMapStr,
    extractField:
      obj.extractField === "description" ||
      obj.extractField === "topic" ||
      obj.extractField === "url_website"
        ? obj.extractField
        : "title",
    titleRegexRules: titleRulesStr,
    createdAt: null,
    updatedAt: null,
    source: "user",
    readOnly: false,
  };
}

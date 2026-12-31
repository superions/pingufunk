import { apiFetch } from "@/lib/api-client";
import type { CanonicalMatchingStrategy } from "@/matching/ruleset-eval";
import type { RulesetDraft } from "@/lib/ruleset-draft";
import type { Filter, RulesetExtractField, TitleRegexRule } from "@/types";
import type { DryRunResponse } from "./ruleset-json-help";
import {
  normalizeStrategy,
  safeParseFilters,
  safeParseSeasonMap,
  safeParseTitleRules,
  type RulesetAdvancedState,
  type RulesetRecord,
} from "./ruleset-types";

export interface RulesetEditorFormState {
  topic: string;
  tvdbId: string;
  showName: string;
  germanName: string;
  matchingStrategy: CanonicalMatchingStrategy;
  seasonRegex: string;
  episodeRegex: string;
  filters: string;
  titleRegexRules: string;
  advanced: RulesetAdvancedState;
}

export interface SuggestApiResponse {
  found: boolean;
  message?: string;
  suggestion: {
    topic: string;
    tvdbId: number | null;
    showName: string;
    germanName: string | null;
    priority: number;
    matchingStrategy: CanonicalMatchingStrategy;
    filters: Filter[];
    seasonRegex: string;
    episodeRegex: string;
    seasonOffset: number;
    episodeOffset: number;
    staticSeason: number | null;
    seasonMap: Record<string, number>;
    extractField: RulesetExtractField;
    titleRegexRules: TitleRegexRule[];
  } | null;
  preview: Omit<DryRunResponse, "topic"> | null;
}

export function buildInitialEditorForm(
  initial: RulesetRecord | null,
  draft: RulesetDraft | null,
  template: RulesetRecord | null
): RulesetEditorFormState {
  const rec = initial ?? template;
  const source = rec ?? draft;
  return {
    topic: source?.topic ?? "",
    tvdbId: source && source.tvdbId > 0 ? String(source.tvdbId) : "",
    showName: source?.showName ?? "",
    germanName: rec?.germanName ?? "",
    matchingStrategy: normalizeStrategy(rec?.matchingStrategy),
    seasonRegex: rec ? (rec.seasonRegex ?? "") : (draft?.seasonRegex ?? ""),
    episodeRegex: rec ? (rec.episodeRegex ?? "") : (draft?.episodeRegex ?? ""),
    filters: rec ? rec.filters || "[]" : (draft?.filtersJson ?? "[]"),
    titleRegexRules: rec?.titleRegexRules || "[]",
    advanced: {
      priority: String(rec?.priority ?? 0),
      extractField: rec?.extractField ?? "title",
      seasonOffset: String(rec?.seasonOffset ?? 0),
      episodeOffset: String(rec?.episodeOffset ?? 0),
      staticSeason:
        rec?.staticSeason !== null && rec?.staticSeason !== undefined
          ? String(rec.staticSeason)
          : "",
      seasonMapJson: rec?.seasonMapJson || "{}",
    },
  };
}

function parseOptionalInt(raw: string, fallback: number): number | null {
  const trimmed = raw.trim();
  if (!trimmed) return fallback;
  const n = Number.parseInt(trimmed, 10);
  return Number.isInteger(n) && String(n) === trimmed ? n : null;
}

type ValidatedRulesPayloadResult =
  | {
      ok: true;
      payload: {
        priority: number;
        matchingStrategy: CanonicalMatchingStrategy;
        seasonRegex: string;
        episodeRegex: string;
        seasonOffset: number;
        episodeOffset: number;
        staticSeason: number | null;
        seasonMap: Record<string, number>;
        extractField: RulesetExtractField;
        filters: Filter[];
        titleRegexRules: TitleRegexRule[];
      };
    }
  | { ok: false; error: string };

/** Validate filters, title rules, and advanced numeric/JSON fields before dry-run or save. */
function validateEditorRulesPayload(form: RulesetEditorFormState): ValidatedRulesPayloadResult {
  const parsedFilters = safeParseFilters(form.filters);
  if (!parsedFilters) {
    return { ok: false, error: "Filter enthält ungültiges JSON (JSON-Array erwartet)." };
  }
  const parsedRules = safeParseTitleRules(form.titleRegexRules);
  if (!parsedRules) {
    return {
      ok: false,
      error: "Titel-Regex-Regeln enthält ungültiges JSON (JSON-Array erwartet).",
    };
  }
  const priority = parseOptionalInt(form.advanced.priority, 0);
  const seasonOffset = parseOptionalInt(form.advanced.seasonOffset, 0);
  const episodeOffset = parseOptionalInt(form.advanced.episodeOffset, 0);
  const staticSeason = form.advanced.staticSeason.trim()
    ? parseOptionalInt(form.advanced.staticSeason, -1)
    : null;
  const seasonMap = safeParseSeasonMap(form.advanced.seasonMapJson);

  if (priority === null || seasonOffset === null || episodeOffset === null) {
    return {
      ok: false,
      error: "Priorität, Staffel-Offset und Episoden-Offset müssen ganze Zahlen sein.",
    };
  }
  if (staticSeason !== null && (staticSeason < 0 || staticSeason > 9999)) {
    return { ok: false, error: "Feste Staffel muss zwischen 0 und 9999 liegen." };
  }
  if (!seasonMap) {
    return {
      ok: false,
      error: "seasonMap muss ein gültiges JSON-Objekt mit ganzzahligen Staffelnummern sein.",
    };
  }
  return {
    ok: true,
    payload: {
      priority,
      matchingStrategy: form.matchingStrategy,
      seasonRegex: form.seasonRegex,
      episodeRegex: form.episodeRegex,
      seasonOffset,
      episodeOffset,
      staticSeason,
      seasonMap,
      extractField: form.advanced.extractField,
      filters: parsedFilters,
      titleRegexRules: parsedRules,
    },
  };
}

/** Merge a `/api/rulesets/suggest` result into the current form state without clobbering manual IDs. */
export function applySuggestionToForm(
  prev: RulesetEditorFormState,
  suggestion: NonNullable<SuggestApiResponse["suggestion"]>
): RulesetEditorFormState {
  return {
    ...prev,
    topic: suggestion.topic,
    tvdbId: prev.tvdbId || (suggestion.tvdbId ? String(suggestion.tvdbId) : ""),
    showName: prev.showName || suggestion.showName,
    germanName: prev.germanName || (suggestion.germanName ?? ""),
    matchingStrategy: normalizeStrategy(suggestion.matchingStrategy),
    seasonRegex: suggestion.seasonRegex ?? "",
    episodeRegex: suggestion.episodeRegex ?? "",
    filters: JSON.stringify(suggestion.filters ?? []),
    titleRegexRules: JSON.stringify(suggestion.titleRegexRules ?? []),
    advanced: {
      priority: String(suggestion.priority ?? 0),
      extractField: suggestion.extractField ?? "title",
      seasonOffset: String(suggestion.seasonOffset ?? 0),
      episodeOffset: String(suggestion.episodeOffset ?? 0),
      staticSeason:
        suggestion.staticSeason !== null && suggestion.staticSeason !== undefined
          ? String(suggestion.staticSeason)
          : "",
      seasonMapJson: JSON.stringify(suggestion.seasonMap ?? {}),
    },
  };
}

/** Run `/api/rulesets/test` dry-run with `tvdbId` and all advanced fields. */
export async function executeRulesetDryRun(form: RulesetEditorFormState): Promise<DryRunResponse> {
  if (!form.topic.trim()) throw new Error("Bitte ein Topic für den Katalog-Test eingeben.");
  const validated = validateEditorRulesPayload(form);
  if (!validated.ok) throw new Error(validated.error);
  const parsedTvdbId = Number.parseInt(form.tvdbId.trim(), 10);
  return apiFetch<DryRunResponse>("/api/rulesets/test", {
    method: "POST",
    body: {
      topic: form.topic.trim(),
      ...(Number.isInteger(parsedTvdbId) && parsedTvdbId > 0 ? { tvdbId: parsedTvdbId } : {}),
      ...validated.payload,
    },
  });
}

/** Run zero-write `/api/rulesets/suggest` pattern analysis from current identifiers. */
export async function executeRulesetSuggest(
  form: RulesetEditorFormState
): Promise<SuggestApiResponse> {
  const parsedTvdbId = Number.parseInt(form.tvdbId.trim(), 10);
  const hasTvdb = Number.isInteger(parsedTvdbId) && parsedTvdbId > 0;
  if (!form.topic.trim() && !form.showName.trim() && !hasTvdb) {
    throw new Error("Bitte mindestens Topic, Show-Name oder TVDB-ID für den Vorschlag angeben.");
  }
  return apiFetch<SuggestApiResponse>("/api/rulesets/suggest", {
    method: "POST",
    body: {
      ...(form.topic.trim() ? { topic: form.topic.trim() } : {}),
      ...(hasTvdb ? { tvdbId: parsedTvdbId } : {}),
      ...(form.showName.trim() ? { showName: form.showName.trim() } : {}),
      ...(form.germanName.trim() ? { germanName: form.germanName.trim() } : {}),
    },
  });
}

/** Validate and persist a ruleset via `POST /api/rulesets` (`id` only when updating existing). */
export async function executeRulesetSave(
  form: RulesetEditorFormState,
  existingId: string | null
): Promise<void> {
  const parsedTvdbId = Number.parseInt(form.tvdbId.trim(), 10);
  if (!Number.isInteger(parsedTvdbId) || parsedTvdbId <= 0) {
    throw new Error("Bitte eine gültige positive TVDB-ID eingeben.");
  }
  if (!form.topic.trim() || !form.showName.trim()) {
    throw new Error("Topic und Show-Name sind Pflichtfelder.");
  }
  const validated = validateEditorRulesPayload(form);
  if (!validated.ok) throw new Error(validated.error);

  await apiFetch("/api/rulesets", {
    method: "POST",
    body: {
      ...(existingId ? { id: existingId } : {}),
      topic: form.topic.trim(),
      tvdbId: parsedTvdbId,
      showName: form.showName.trim(),
      germanName: form.germanName.trim() || null,
      ...validated.payload,
    },
  });
}

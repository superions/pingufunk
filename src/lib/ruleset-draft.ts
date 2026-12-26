/**
 * Pure URL contract for the read-only one-click bridge from Match-Diagnose
 * (`/logs?tab=match`) to a create-mode Ruleset draft (`/rulesets`).
 * Only non-secret draft fields are read/written; optional `channel` maps strictly
 * to an `ExactMatch` JSON filter (never `Regex`), and invalid inputs fail closed (`null`).
 */

const MAX_TVDB_ID = 2_147_483_647;
export const RULESET_DRAFT_MAX_TEXT_LENGTH = 200;
export const RULESET_DRAFT_MAX_CHANNEL_LENGTH = 64;
export const RULESET_DRAFT_SE_PRESETS = ["paren_slash", "compact", "staffel_folge"] as const;
export type RulesetDraftSePreset = (typeof RULESET_DRAFT_SE_PRESETS)[number];

/** Closed allowlist of ReDoS-safe S/E capture presets; raw regex URL params are never accepted. */
const SE_PRESET_PATTERNS: Record<
  RulesetDraftSePreset,
  { seasonRegex: string; episodeRegex: string }
> = {
  paren_slash: {
    seasonRegex: String.raw`\(S(\d{1,4})/E\d{1,4}\)`,
    episodeRegex: String.raw`\(S\d{1,4}/E(\d{1,4})\)`,
  },
  compact: {
    seasonRegex: String.raw`[Ss](\d{1,4})[Ee]\d{1,4}`,
    episodeRegex: String.raw`[Ss]\d{1,4}[Ee](\d{1,4})`,
  },
  staffel_folge: {
    seasonRegex: String.raw`Staffel\s+(\d{1,4})`,
    episodeRegex: String.raw`(?:Folge|Episode)\s+(\d{1,4})`,
  },
};

export const RULESET_DRAFT_QUERY_KEYS = [
  "draft",
  "tvdbId",
  "topic",
  "showName",
  "channel",
  "sePreset",
] as const;
const CONTROL_CHAR_PATTERN = /[\u0000-\u001f\u007f-\u009f]/;
const POSITIVE_INT_PATTERN = /^[1-9]\d{0,9}$/;

export interface RulesetDraftInput {
  tvdbId: number;
  topic: string;
  showName: string;
  channel?: string | null;
  sePreset?: RulesetDraftSePreset | null;
}

export interface RulesetDraftFilter {
  attribute: "channel";
  type: "ExactMatch";
  value: string;
}

export interface RulesetDraft {
  tvdbId: number;
  topic: string;
  showName: string;
  channel: string | null;
  filters: RulesetDraftFilter[];
  filtersJson: string;
  sePreset?: RulesetDraftSePreset;
  seasonRegex?: string;
  episodeRegex?: string;
}

/** Derive a closed-allowlist S/E preset key from a Mediathek catalogue title when recognizable. */
export function detectRulesetSePreset(title: string): RulesetDraftSePreset | null {
  if (/\(S\d{1,4}\/E\d{1,4}\)/.test(title)) return "paren_slash";
  if (/\b[Ss]\d{1,4}[Ee]\d{1,4}\b/.test(title)) return "compact";
  if (/\bStaffel\s+\d{1,4}\b/i.test(title) && /\b(?:Folge|Episode)\s+\d{1,4}\b/i.test(title)) {
    return "staffel_folge";
  }
  return null;
}

function parseSePreset(raw: string | null | undefined): RulesetDraftSePreset | null | undefined {
  if (raw === null || raw === undefined || raw === "") return null;
  return (RULESET_DRAFT_SE_PRESETS as readonly string[]).includes(raw)
    ? (raw as RulesetDraftSePreset)
    : undefined;
}

function isValidTvdbId(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 1 && value <= MAX_TVDB_ID;
}

function normalizeText(
  raw: string | null | undefined,
  maxLength: number,
  required: boolean
): string | null | undefined {
  if (raw === null || raw === undefined) return required ? undefined : null;
  if (CONTROL_CHAR_PATTERN.test(raw) || raw.length > maxLength) return undefined;
  const trimmed = raw.trim();
  return trimmed.length === 0 ? (required ? undefined : null) : trimmed;
}

function validateFields(
  tvdbId: number | null,
  rawTopic: string | null | undefined,
  rawShowName: string | null | undefined,
  rawChannel: string | null | undefined
): { tvdbId: number; topic: string; showName: string; channel: string | null } | null {
  if (tvdbId === null || !isValidTvdbId(tvdbId)) return null;
  const topic = normalizeText(rawTopic, RULESET_DRAFT_MAX_TEXT_LENGTH, true);
  const showName = normalizeText(rawShowName, RULESET_DRAFT_MAX_TEXT_LENGTH, true);
  const channel = normalizeText(rawChannel, RULESET_DRAFT_MAX_CHANNEL_LENGTH, false);
  if (!topic || !showName || channel === undefined) return null;
  return { tvdbId, topic, showName, channel };
}

function toSearchParams(input: URLSearchParams | string): URLSearchParams {
  if (input instanceof URLSearchParams) return input;
  const withoutHash = input.split("#", 1)[0];
  if (withoutHash.startsWith("?")) return new URLSearchParams(withoutHash);
  if (withoutHash.startsWith("/") || /^[a-z][a-z0-9+.-]*:\/\//i.test(withoutHash)) {
    const queryIdx = withoutHash.indexOf("?");
    return new URLSearchParams(queryIdx >= 0 ? withoutHash.slice(queryIdx + 1) : "");
  }
  return new URLSearchParams(withoutHash);
}

/** Builds a relative `/rulesets?draft=1&...` href, or `null` if any field violates bounds. */
export function buildRulesetDraftHref(input: RulesetDraftInput): string | null {
  const valid = validateFields(input.tvdbId, input.topic, input.showName, input.channel);
  const sePreset = parseSePreset(input.sePreset);
  if (!valid || sePreset === undefined) return null;
  const params = new URLSearchParams({
    draft: "1",
    tvdbId: String(valid.tvdbId),
    topic: valid.topic,
    showName: valid.showName,
  });
  if (valid.channel) params.set("channel", valid.channel);
  if (sePreset) params.set("sePreset", sePreset);
  return `/rulesets?${params.toString()}`;
}

/** Parses and strictly validates `?draft=1&...` params; returns `null` when absent or invalid. */
export function parseRulesetDraftParams(
  searchParams: URLSearchParams | string
): RulesetDraft | null {
  const params = toSearchParams(searchParams);
  if (RULESET_DRAFT_QUERY_KEYS.some((key) => params.getAll(key).length > 1)) return null;
  if (params.get("draft") !== "1") return null;
  const rawId = params.get("tvdbId");
  const tvdbId = rawId && POSITIVE_INT_PATTERN.test(rawId) ? Number(rawId) : null;
  const valid = validateFields(
    tvdbId,
    params.get("topic"),
    params.get("showName"),
    params.get("channel")
  );
  const sePreset = parseSePreset(params.get("sePreset"));
  if (!valid || sePreset === undefined) return null;
  const filters: RulesetDraftFilter[] = valid.channel
    ? [{ attribute: "channel", type: "ExactMatch", value: valid.channel }]
    : [];
  return {
    tvdbId: valid.tvdbId,
    topic: valid.topic,
    showName: valid.showName,
    channel: valid.channel,
    filters,
    filtersJson: JSON.stringify(filters),
    ...(sePreset ? { sePreset, ...SE_PRESET_PATTERNS[sePreset] } : {}),
  };
}

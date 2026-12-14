import { ACTIVITY_DETAIL_MAX_LENGTH, sanitizeReleaseTitle } from "@/lib/activity-log";
import type { DecisionEvent, DecisionReason } from "@/lib/decision-diagnostics";
import type { TvSearchContext } from "@/types";

export type NewznabBaseParamsResult =
  { ok: true; action: string | null } | { ok: false; error: string };

const SUMMARY_TARGET_KEYS = [
  "tvdbid",
  "tmdbid",
  "imdbid",
  "tvmazeid",
  "rid",
  "q",
  "season",
  "ep",
  "episode",
  "year",
  "genre",
  "cat",
] as const;

/**
 * Validate top-level Newznab control parameters (`t`, optional `o=xml`, optional `extended=0|1`)
 * in protocol order before auth or action dispatch.
 */
export function parseNewznabBaseParams(searchParams: URLSearchParams): NewznabBaseParamsResult {
  if (searchParams.getAll("t").length > 1) {
    return { ok: false, error: "Incorrect parameter" };
  }
  const outputFormat = searchParams.get("o")?.trim().toLowerCase() ?? null;
  if (outputFormat !== null && outputFormat !== "" && outputFormat !== "xml") {
    return { ok: false, error: "Unsupported output format" };
  }
  const extendedParam = searchParams.get("extended")?.trim() ?? null;
  if (
    extendedParam !== null &&
    extendedParam !== "" &&
    extendedParam !== "0" &&
    extendedParam !== "1"
  ) {
    return { ok: false, error: "Invalid extended parameter" };
  }
  return { ok: true, action: searchParams.get("t") };
}

/**
 * Normalize numeric episode tokens (`"02"` -> `"2"`) and daily `MM/DD` tokens (`"09/28"` -> `"9/28"`),
 * preserving arbitrary non-numeric episode values unchanged.
 */
export function normalizeEpisodeParameter(value: string | null): string | null {
  const trimmed = value?.trim() || null;
  if (trimmed === null) return null;
  if (/^\d+$/.test(trimmed)) {
    const numeric = Number(trimmed);
    if (Number.isSafeInteger(numeric)) return String(numeric);
  }
  const daily = trimmed.match(/^(\d{1,2})\/(\d{1,2})$/);
  return daily ? `${Number(daily[1])}/${Number(daily[2])}` : trimmed;
}

/** Strip leading zeros from safe integer season parameters while preserving non-numeric tokens. */
export function normalizeSeasonParameter(value: string | null): string | null {
  const trimmed = value?.trim() || null;
  if (trimmed === null || !/^\d+$/.test(trimmed)) return trimmed;
  const numeric = Number(trimmed);
  return Number.isSafeInteger(numeric) ? String(numeric) : trimmed;
}

/** Parse an optional single positive 32-bit integer parameter, rejecting duplicates and malformed values. */
export function parseOptionalPositiveInt(
  searchParams: URLSearchParams,
  key: string
): { value: number | null; error: string | null } {
  const values = searchParams.getAll(key);
  if (values.length === 0) return { value: null, error: null };
  if (values.length > 1) return { value: null, error: `Duplicate ${key} parameter` };
  const raw = values[0].trim();
  if (!raw) return { value: null, error: null };
  const parsed = Number(raw);
  if (
    !/^\d+$/.test(raw) ||
    !Number.isSafeInteger(parsed) ||
    parsed <= 0 ||
    parsed > 2_147_483_647
  ) {
    return { value: null, error: `Invalid ${key} parameter` };
  }
  return { value: parsed, error: null };
}

/** Parse an optional single `imdbid` parameter (`tt` + 7-10 digits or bare 7-10 digits) into canonical `tt...` form. */
export function parseOptionalImdbId(searchParams: URLSearchParams): {
  value: string | null;
  error: string | null;
} {
  const values = searchParams.getAll("imdbid");
  if (values.length === 0) return { value: null, error: null };
  if (values.length > 1) return { value: null, error: "Duplicate imdbid parameter" };
  const raw = values[0].trim();
  if (!raw) return { value: null, error: null };
  if (!/^(?:tt)?\d{7,10}$/i.test(raw)) {
    return { value: null, error: "Invalid imdbid parameter" };
  }
  const lower = raw.toLowerCase();
  return { value: lower.startsWith("tt") ? lower : `tt${lower}`, error: null };
}

/**
 * Parse and validate Newznab TV search query parameters into a normalized `TvSearchContext`.
 * Fails closed when `ep` and `episode` conflict or any external series identifier is invalid.
 */
export function parseTvSearchContext(searchParams: URLSearchParams): {
  context: TvSearchContext | null;
  error: string | null;
} {
  const shortEpisode = normalizeEpisodeParameter(searchParams.get("ep"));
  const longEpisode = normalizeEpisodeParameter(searchParams.get("episode"));
  if (shortEpisode !== null && longEpisode !== null && shortEpisode !== longEpisode) {
    return { context: null, error: "Conflicting ep and episode parameters" };
  }

  const tvdb = parseOptionalPositiveInt(searchParams, "tvdbid");
  if (tvdb.error) return { context: null, error: tvdb.error };
  const tmdb = parseOptionalPositiveInt(searchParams, "tmdbid");
  if (tmdb.error) return { context: null, error: tmdb.error };
  const tvmaze = parseOptionalPositiveInt(searchParams, "tvmazeid");
  if (tvmaze.error) return { context: null, error: tvmaze.error };
  const rage = parseOptionalPositiveInt(searchParams, "rid");
  if (rage.error) return { context: null, error: rage.error };
  const imdb = parseOptionalImdbId(searchParams);
  if (imdb.error) return { context: null, error: imdb.error };

  return {
    context: {
      query: searchParams.get("q")?.trim() || null,
      tvdbId: tvdb.value,
      imdbId: imdb.value,
      tmdbId: tmdb.value,
      tvMazeId: tvmaze.value,
      tvRageId: rage.value,
      season: normalizeSeasonParameter(searchParams.get("season")),
      episode: shortEpisode ?? longEpisode,
    },
    error: null,
  };
}

/**
 * Parse an optional non-negative integer pagination parameter (`limit` / `offset`) within
 * `[minimum, maximum]`, returning `null` on duplicate keys or out-of-range/non-digit values.
 */
export function parsePaginationParameter(
  params: URLSearchParams,
  key: string,
  fallback: number,
  minimum: number,
  maximum: number
): number | null {
  const values = params.getAll(key);
  if (values.length === 0) return fallback;
  if (values.length !== 1 || !/^\d+$/.test(values[0])) return null;
  const value = Number(values[0]);
  return Number.isSafeInteger(value) && value >= minimum && value <= maximum ? value : null;
}

/** Extract the reported item total from serialized Newznab RSS XML (`total="..."` or `<item>` count). */
export function extractRssTotal(xml: string): number {
  const totalMatch = xml.match(/total="(\d+)"/);
  if (totalMatch) return Number(totalMatch[1]);
  const itemMatches = xml.match(/<item>/g);
  return itemMatches ? itemMatches.length : 0;
}

const DETAIL_SEPARATOR = " · ";
const DETAIL_REASON_PRIORITY: readonly DecisionReason[] = [
  "identity_verified",
  "language_unknown",
  "language_excluded",
  "language_conflict",
  "rendition_unverified",
  "rendition_unavailable",
  "rights_expired",
  "rights_not_yet",
  "rights_conflict",
  "rights_unknown",
  "identity_missing",
  "identity_ambiguous",
  "alias_conflict",
  "coordinate_conflict",
  "year_conflict",
  "runtime_outside_tolerance",
  "minimum_duration",
  "runtime_missing",
  "runtime_invalid",
  "source_failed",
  "source_response_invalid",
  "source_empty",
  "source_endpoint_missing",
  "followup_failed",
  "window_limited",
  "sources_disabled",
  "budget_exhausted",
  "deadline_exceeded",
  "request_invalid",
  "request_failed",
  "source_evidence_mismatch",
  "expectations_invalid",
  "file_unsafe",
  "tool_unavailable",
  "tool_timeout",
  "transfer_failed",
  "language_verified",
  "rendition_verified",
  "runtime_verified",
  "rights_current",
  "cached_response",
];

function decodeXmlEntities(text: string): string {
  return text.replace(/&(#x[0-9a-f]+|#\d+|quot|apos|lt|gt|amp);/gi, (match, token: string) => {
    if (token[0] === "#") {
      const isHex = token[1] === "x" || token[1] === "X";
      const code = Number.parseInt(token.slice(isHex ? 2 : 1), isHex ? 16 : 10);
      if (!Number.isSafeInteger(code) || code <= 0 || code > 0x10ffff) return match;
      if (code >= 0xd800 && code <= 0xdfff) return match;
      if (
        (code < 0x20 && code !== 0x09 && code !== 0x0a && code !== 0x0d) ||
        (code >= 0x7f && code <= 0x9f)
      ) {
        return "";
      }
      return String.fromCodePoint(code);
    }
    switch (token.toLowerCase()) {
      case "quot":
        return '"';
      case "apos":
        return "'";
      case "lt":
        return "<";
      case "gt":
        return ">";
      case "amp":
        return "&";
      default:
        return match;
    }
  });
}

function decodeXmlTitleText(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  if (!trimmed.includes("<![CDATA[")) {
    return decodeXmlEntities(trimmed).trim();
  }
  let out = "";
  let cursor = 0;
  while (cursor < trimmed.length) {
    const cdataStart = trimmed.indexOf("<![CDATA[", cursor);
    if (cdataStart === -1) {
      out += decodeXmlEntities(trimmed.slice(cursor));
      break;
    }
    out += decodeXmlEntities(trimmed.slice(cursor, cdataStart));
    const contentStart = cdataStart + 9;
    const cdataEnd = trimmed.indexOf("]]>", contentStart);
    if (cdataEnd === -1) {
      out += trimmed.slice(contentStart);
      break;
    }
    out += trimmed.slice(contentStart, cdataEnd);
    cursor = cdataEnd + 3;
  }
  return out.trim();
}

function extractItemReleaseTitle(itemBody: string): string | undefined {
  const titleOpen = /<title(?:\s[^>]*)?>/gi;
  const titleClose = /<\/title>/gi;
  let openMatch: RegExpExecArray | null;
  while ((openMatch = titleOpen.exec(itemBody)) !== null) {
    if (openMatch[0].endsWith("/>")) continue;
    const contentStart = openMatch.index + openMatch[0].length;
    titleClose.lastIndex = contentStart;
    const closeMatch = titleClose.exec(itemBody);
    if (!closeMatch) return undefined;
    const sanitized = sanitizeReleaseTitle(
      decodeXmlTitleText(itemBody.slice(contentStart, closeMatch.index))
    );
    if (sanitized) return sanitized;
    titleOpen.lastIndex = closeMatch.index + closeMatch[0].length;
  }
  return undefined;
}

/**
 * Extract up to `limit` sanitized `<item><title>` strings from already-serialized Newznab RSS XML
 * without re-parsing the full document or touching `<channel><title>`, self-closing tags, or
 * synthetic validation items. Entries that sanitize to empty (e.g. URL-only) are skipped so
 * subsequent items can still fill up to `limit`.
 */
export function extractRssReleaseTitles(xml: string, limit = 3): string[] {
  if (!xml || !Number.isFinite(limit) || limit < 1) return [];
  const maxItems = Math.floor(limit);
  const titles: string[] = [];
  const itemOpen = /<item(?:\s[^>]*)?>/gi;
  const itemClose = /<\/item>/gi;
  let openMatch: RegExpExecArray | null;
  while (titles.length < maxItems && (openMatch = itemOpen.exec(xml)) !== null) {
    if (openMatch[0].endsWith("/>")) continue;
    const bodyStart = openMatch.index + openMatch[0].length;
    itemClose.lastIndex = bodyStart;
    const closeMatch = itemClose.exec(xml);
    if (!closeMatch) break;
    const itemBody = xml.slice(bodyStart, closeMatch.index);
    itemOpen.lastIndex = closeMatch.index + closeMatch[0].length;
    // Never surface synthetic validation RSS items as real delivered releases.
    if (
      itemBody.includes("pingufunk-validation-tv") ||
      itemBody.includes("example.invalid/pingufunk-validation")
    ) {
      continue;
    }
    const title = extractItemReleaseTitle(itemBody);
    if (title) titles.push(title);
  }
  return titles;
}

/**
 * Format categorical `DecisionEvent` counters from `snapshotCurrentDecisions()` into a compact,
 * priority-ordered pipeline balance (`<= 240` chars, whole-token truncation) for `/logs`.
 */
export function formatSearchDecisionDetail(events: readonly DecisionEvent[]): string | undefined {
  if (events.length === 0) return undefined;
  const counts = new Map<DecisionReason, number>();
  for (const event of events) {
    if (!Number.isFinite(event.count) || event.count <= 0) continue;
    counts.set(event.reason, (counts.get(event.reason) ?? 0) + Math.round(event.count));
  }
  if (counts.size === 0) return undefined;

  const parts: string[] = [];
  const catalogueCandidates = counts.get("catalogue_candidates");
  const catalogueEmpty = counts.get("catalogue_empty");
  if (catalogueCandidates !== undefined) {
    parts.push(`Katalog: ${catalogueCandidates}`);
  } else if (catalogueEmpty !== undefined) {
    parts.push("Katalog: 0");
  }
  counts.delete("catalogue_candidates");
  counts.delete("catalogue_empty");

  for (const reason of DETAIL_REASON_PRIORITY) {
    const count = counts.get(reason);
    if (count !== undefined) {
      parts.push(`${reason}=${count}`);
      counts.delete(reason);
    }
  }
  for (const reason of [...counts.keys()].sort()) {
    const count = counts.get(reason);
    if (count !== undefined) parts.push(`${reason}=${count}`);
  }

  let result = "";
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i];
    const remainingAfter = parts.length - i - 1;
    const overflowReserve = remainingAfter > 0 ? `${DETAIL_SEPARATOR}+${remainingAfter}` : "";
    const candidate = result ? `${result}${DETAIL_SEPARATOR}${part}` : part;
    if (candidate.length + overflowReserve.length <= ACTIVITY_DETAIL_MAX_LENGTH) {
      result = candidate;
      continue;
    }
    const omitted = parts.length - i;
    const overflowSuffix = result ? `${DETAIL_SEPARATOR}+${omitted}` : `+${omitted}`;
    if (result.length + overflowSuffix.length <= ACTIVITY_DETAIL_MAX_LENGTH) {
      result += overflowSuffix;
    }
    break;
  }
  return result ? result.slice(0, ACTIVITY_DETAIL_MAX_LENGTH) : undefined;
}

/**
 * Summarize allowlisted non-secret Newznab search parameters for the activity ring buffer.
 * Never reads `apikey` or other auth parameters.
 */
export function summarizeSearchTarget(searchParams: URLSearchParams): string {
  const parts: string[] = [];
  for (const key of SUMMARY_TARGET_KEYS) {
    const val = searchParams.get(key)?.trim();
    if (val) parts.push(`${key}=${val}`);
  }
  return parts.length ? parts.join(" ") : "RSS";
}

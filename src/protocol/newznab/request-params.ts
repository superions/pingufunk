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

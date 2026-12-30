import { sourceDay, sourceEpoch } from "./content-dates";

export const GERMAN_MONTHS: Record<string, number> = {
  januar: 0,
  februar: 1,
  märz: 2,
  april: 3,
  mai: 4,
  juni: 5,
  juli: 6,
  august: 7,
  september: 8,
  oktober: 9,
  november: 10,
  dezember: 11,
};

function makeUtcDate(year: number, month: number, day: number): Date | null {
  if (year < 1900 || year > 2100) return null;
  const date = new Date(Date.UTC(year, month, day));
  return date.getUTCFullYear() === year && date.getUTCMonth() === month && date.getUTCDate() === day
    ? date
    : null;
}

/**
 * Parse a German or ISO date string into a timezone-independent UTC midnight `Date`.
 * Strictly Node-free so client components (`ruleset-eval.ts`) can share the exact same parser.
 *
 * Supported formats:
 * - `"d. MMMM yyyy"` / `"dd. MMMM yyyy"` (e.g. `"7. Juni 2024"`)
 * - `"d.M.yyyy"` / `"dd.MM.yyyy"` (e.g. `"7.6.2024"`, `"31.12.2017"`)
 * - `"yyyy-MM-dd"` / `"yyyy-M-d"` (e.g. `"2017-12-01"`)
 * - `"yyyyMMdd"` (e.g. `"20171201"`)
 */
export function parseGermanDate(dateString: string): Date | null {
  const trimmed = dateString.trim();
  if (!trimmed) return null;

  const match1 = trimmed.match(/^(\d{1,2})\.\s*(\p{L}+)\s+(\d{4})$/u);
  if (match1) {
    const day = Number.parseInt(match1[1], 10);
    const month = GERMAN_MONTHS[match1[2].toLocaleLowerCase("de-DE")];
    const year = Number.parseInt(match1[3], 10);
    if (month !== undefined) return makeUtcDate(year, month, day);
  }

  const match2 = trimmed.match(/^(\d{1,2})\.(\d{1,2})\.(\d{4})$/);
  if (match2) {
    return makeUtcDate(
      Number.parseInt(match2[3], 10),
      Number.parseInt(match2[2], 10) - 1,
      Number.parseInt(match2[1], 10)
    );
  }

  const match3 = trimmed.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/);
  if (match3) {
    return makeUtcDate(
      Number.parseInt(match3[1], 10),
      Number.parseInt(match3[2], 10) - 1,
      Number.parseInt(match3[3], 10)
    );
  }

  const match4 = trimmed.match(/^(\d{4})(\d{2})(\d{2})$/);
  if (match4) {
    return makeUtcDate(
      Number.parseInt(match4[1], 10),
      Number.parseInt(match4[2], 10) - 1,
      Number.parseInt(match4[3], 10)
    );
  }

  return null;
}

/** Extract an explicit calendar date embedded in a broadcast title (UTC midnight), or `null`. */
export function extractGermanDateFromText(text: string): Date | null {
  const patterns = [
    /\b(\d{1,2}\.\s*[A-Za-zÄÖÜäöüß]+\s+\d{4})\b/u,
    /\b(\d{1,2}\.\d{1,2}\.\d{4})\b/,
    /\b(\d{4}-\d{2}-\d{2})\b/,
  ];
  for (const pattern of patterns) {
    const match = pattern.exec(text);
    if (!match) continue;
    const parsed = parseGermanDate(match[1]);
    if (parsed) return parsed;
  }
  return null;
}

const berlinDayFormatter = new Intl.DateTimeFormat("en-CA", {
  timeZone: "Europe/Berlin",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});

/** Convert a Unix epoch-second broadcast instant to its `Europe/Berlin` calendar day (`YYYY-MM-DD`). */
function berlinDayFromEpochSeconds(epochSeconds: number): string | null {
  const valid = sourceEpoch(epochSeconds);
  if (valid === undefined) return null;
  const formatted = berlinDayFormatter.format(new Date(valid * 1000));
  return sourceDay(formatted) ?? null;
}

/**
 * Resolve a fallback broadcast date (`UTC midnight Date`) from `contentDates.providerDay`,
 * `contentDates.broadcastAt` (evaluated in `Europe/Berlin`), or optionally `filmlisteTimestamp`.
 */
export function resolveFallbackAirDate(
  item: {
    contentDates?: { providerDay?: string; broadcastAt?: number };
    filmlisteTimestamp?: number;
  },
  allowFilmlisteFallback = false
): Date | null {
  const providerDay = sourceDay(item.contentDates?.providerDay);
  if (providerDay) return parseGermanDate(providerDay);

  const broadcastEpoch = sourceEpoch(item.contentDates?.broadcastAt);
  if (broadcastEpoch !== undefined) {
    const day = berlinDayFromEpochSeconds(broadcastEpoch);
    if (day) return parseGermanDate(day);
  }

  if (allowFilmlisteFallback) {
    const filmlisteEpoch = sourceEpoch(item.filmlisteTimestamp);
    if (filmlisteEpoch !== undefined) {
      const day = berlinDayFromEpochSeconds(filmlisteEpoch);
      if (day) return parseGermanDate(day);
    }
  }
  return null;
}

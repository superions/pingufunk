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

const BERLIN_CALENDAR_FORMATTER = new Intl.DateTimeFormat("en-CA", {
  timeZone: "Europe/Berlin",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});

/** Format a Unix instant as a `YYYY-MM-DD` calendar date in `Europe/Berlin`. */
export function formatBerlinCalendarDate(date: Date): string {
  return BERLIN_CALENDAR_FORMATTER.format(date);
}

/**
 * Parse a German or ISO calendar date into UTC midnight so comparisons against ISO
 * air-date strings (`YYYY-MM-DD`) never drift across host timezones.
 */
export function parseGermanDate(dateString: string): Date | null {
  const trimmed = dateString.normalize("NFC").trim();
  if (!trimmed) return null;

  // Supported date formats:
  // - "d. MMMM yyyy" (e.g., "7. Juni 2024", "7.Juni 2024")
  // - "d.M.yyyy" / "dd.MM.yyyy" (e.g., "7.6.2024", "31.12.2017")
  // - "yyyy-MM-dd" (e.g., "2017-12-01")
  // - "yyyyMMdd" (e.g., "20171201")
  const makeDate = (year: number, month: number, day: number): Date | null => {
    if (month < 0 || month > 11 || day < 1 || day > 31) return null;
    const date = new Date(Date.UTC(year, month, day));
    return date.getUTCFullYear() === year &&
      date.getUTCMonth() === month &&
      date.getUTCDate() === day
      ? date
      : null;
  };

  // Try "d. MMMM yyyy" format
  const match1 = trimmed.match(/^(\d{1,2})\.\s*(\p{L}+)\s+(\d{4})$/u);
  if (match1) {
    const day = parseInt(match1[1], 10);
    const month = GERMAN_MONTHS[match1[2].toLowerCase()];
    const year = parseInt(match1[3], 10);
    if (month !== undefined) {
      return makeDate(year, month, day);
    }
  }

  // Try "d.M.yyyy" / "dd.MM.yyyy" format
  const match2 = trimmed.match(/^(\d{1,2})\.(\d{1,2})\.(\d{4})$/);
  if (match2) {
    return makeDate(parseInt(match2[3], 10), parseInt(match2[2], 10) - 1, parseInt(match2[1], 10));
  }

  // Try "yyyy-MM-dd" format
  const match3 = trimmed.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (match3) {
    return makeDate(parseInt(match3[1], 10), parseInt(match3[2], 10) - 1, parseInt(match3[3], 10));
  }

  // Try "yyyyMMdd" format
  const match4 = trimmed.match(/^(\d{4})(\d{2})(\d{2})$/);
  if (match4) {
    return makeDate(parseInt(match4[1], 10), parseInt(match4[2], 10) - 1, parseInt(match4[3], 10));
  }

  return null;
}

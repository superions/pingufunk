import type { AvailabilityState, ContentDates, SourceAvailability } from "@/types/source-media";

export type { AvailabilityState, ContentDates, SourceAvailability };

/** Epoch seconds from a provider contract; zero is an absent-date sentinel. */
export function sourceEpoch(value: unknown): number | undefined {
  return typeof value === "number" &&
    Number.isFinite(value) &&
    value > 0 &&
    value <= 253402300799 &&
    Number.isFinite(new Date(value * 1000).getTime())
    ? value
    : undefined;
}

/** A real ISO calendar day without inventing a time or timezone. */
export function sourceDay(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const parts = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!parts) return undefined;
  const [, year, month, day] = parts.map(Number);
  return year >= 1000 &&
    month >= 1 &&
    month <= 12 &&
    day >= 1 &&
    day <= new Date(Date.UTC(year, month, 0)).getUTCDate()
    ? value
    : undefined;
}

/** Require a real calendar instant and explicit timezone; Date.parse alone normalizes impossible days. */
export function sourceInstant(value: unknown): number | null {
  if (typeof value !== "string") return null;
  const parts =
    /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,3})?(Z|[+-]\d{2}:\d{2})$/.exec(
      value
    );
  if (!parts) return null;
  const [, year, month, day, hour, minute, second, zone] = parts;
  const y = Number(year),
    m = Number(month),
    d = Number(day);
  if (
    y < 1000 ||
    m < 1 ||
    m > 12 ||
    d < 1 ||
    d > new Date(Date.UTC(y, m, 0)).getUTCDate() ||
    Number(hour) > 23 ||
    Number(minute) > 59 ||
    Number(second) > 59 ||
    (zone !== "Z" && (Number(zone.slice(1, 3)) > 23 || Number(zone.slice(4)) > 59))
  )
    return null;
  const epoch = Date.parse(value);
  return Number.isFinite(epoch) ? epoch / 1000 : null;
}

/** Rights being current is not proof of media reachability, language, geography or identity. */
export function sourceAvailabilityState(
  availability: SourceAvailability | undefined,
  url: string,
  now = Date.now() / 1000
): AvailabilityState {
  if (!availability || availability.state === "unknown") return "unknown";
  if (
    availability.state !== "declared_rights" ||
    !["arte_player", "ard_player", "zdf_player", "srf_il", "orf_on"].includes(
      availability.provenance
    ) ||
    sourceEpoch(availability.checkedAt) === undefined ||
    availability.checkedAt > now ||
    !Array.isArray(availability.urls) ||
    !availability.urls.length ||
    availability.urls.length > 200 ||
    availability.urls.some((value) => typeof value !== "string" || !value) ||
    (availability.beginsAt !== null && sourceEpoch(availability.beginsAt) === undefined) ||
    (availability.endsAt !== null && sourceEpoch(availability.endsAt) === undefined) ||
    (availability.beginsAt === null && availability.endsAt === null) ||
    (availability.beginsAt !== null &&
      availability.endsAt !== null &&
      availability.beginsAt > availability.endsAt)
  )
    return "conflicting";
  if (!availability.urls.includes(url)) return "unknown";
  if (availability.beginsAt !== null && availability.beginsAt > now) return "not_yet";
  if (availability.endsAt !== null && availability.endsAt < now) return "expired";
  return "rights_current";
}

const BERLIN_PARTS_FORMATTER = new Intl.DateTimeFormat("en-US", {
  timeZone: "Europe/Berlin",
  hourCycle: "h23",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
});

function berlinWallParts(epochMs: number): {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
} {
  let year = 0,
    month = 0,
    day = 0,
    hour = 0,
    minute = 0,
    second = 0;
  for (const part of BERLIN_PARTS_FORMATTER.formatToParts(new Date(epochMs))) {
    if (part.type === "year") year = Number(part.value);
    else if (part.type === "month") month = Number(part.value);
    else if (part.type === "day") day = Number(part.value);
    else if (part.type === "hour") hour = Number(part.value) % 24;
    else if (part.type === "minute") minute = Number(part.value);
    else if (part.type === "second") second = Number(part.value);
  }
  return { year, month, day, hour, minute, second };
}

/**
 * Convert a German (`Europe/Berlin`) wall-clock date/time into Unix epoch seconds,
 * accurately accounting for CET (UTC+1) and CEST (UTC+2) daylight-saving offsets.
 */
export function berlinWallTimeToEpoch(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  second = 0
): number | null {
  if (
    !Number.isInteger(year) ||
    !Number.isInteger(month) ||
    !Number.isInteger(day) ||
    !Number.isInteger(hour) ||
    !Number.isInteger(minute) ||
    !Number.isInteger(second) ||
    year < 1970 ||
    year > 2100 ||
    month < 1 ||
    month > 12 ||
    day < 1 ||
    day > new Date(Date.UTC(year, month, 0)).getUTCDate() ||
    hour < 0 ||
    hour > 23 ||
    minute < 0 ||
    minute > 59 ||
    second < 0 ||
    second > 59
  ) {
    return null;
  }
  const targetUtcMs = Date.UTC(year, month - 1, day, hour, minute, second);
  const offsetAt = (ms: number): number => {
    const p = berlinWallParts(ms);
    return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - ms;
  };
  const firstGuess = targetUtcMs - offsetAt(targetUtcMs);
  const refined = targetUtcMs - offsetAt(firstGuess);
  return Number.isFinite(refined) ? Math.floor(refined / 1000) : null;
}

/**
 * True only during German daytime JMStV watershed hours (`06:00` up to `20:00` for FSK 12
 * or `22:00` for FSK 16/18 in `Europe/Berlin`). Outside those hours a provider FSK block
 * is not a temporary daytime watershed wait (e.g. an age-PIN or login gate).
 */
export function isBerlinFskDaytimeWindow(minAge: number | null, nowMs = Date.now()): boolean {
  const openHour = minAge === 12 ? 20 : 22;
  const { hour } = berlinWallParts(nowMs);
  return hour >= 6 && hour < openHour;
}

/** Return the next upcoming Unix epoch second when `Europe/Berlin` reaches `targetHour:00:00`. */
export function nextBerlinHourEpoch(targetHour: number, nowMs = Date.now()): number {
  const nowParts = berlinWallParts(nowMs);
  if (nowParts.hour < targetHour) {
    const today = berlinWallTimeToEpoch(nowParts.year, nowParts.month, nowParts.day, targetHour, 0);
    if (today !== null && today * 1000 > nowMs) return today;
  }
  const tomorrowUtc = new Date(Date.UTC(nowParts.year, nowParts.month - 1, nowParts.day + 1));
  return (
    berlinWallTimeToEpoch(
      tomorrowUtc.getUTCFullYear(),
      tomorrowUtc.getUTCMonth() + 1,
      tomorrowUtc.getUTCDate(),
      targetHour,
      0
    ) ?? Math.floor((nowMs + 3600_000) / 1000)
  );
}

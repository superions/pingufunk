import { catalogueEntryId, type CatalogueEntry } from "./types";

// Signed 32-bit integer ceiling matching PostgreSQL INT4 columns (duration, broadcastAt, catalogueUpdatedAt).
const MAX_PG_INT32 = 2_147_483_647;
// 10 TB in MiB — comfortably below Number.MAX_SAFE_INTEGER bytes and PostgreSQL BIGINT.
const MAX_FILMLISTE_SIZE_MB = 10_000_000;

const EUROPE_BERLIN_FORMATTER = new Intl.DateTimeFormat("en-US", {
  timeZone: "Europe/Berlin",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hourCycle: "h23",
});

export interface FilmlisteParseStats {
  totalRows: number;
  acceptedRows: number;
  skippedShortRows: number;
  skippedMalformedRows: number;
}

export interface FilmlisteParserOptions {
  /** Skip items shorter than this duration in seconds (0 disables duration filter). */
  minDurationSeconds?: number;
  /** Fallback timestamp (epoch seconds) if header lacks a parseable date. */
  fallbackTimestamp?: number;
  /** Optional counters populated as rows stream through. */
  stats?: FilmlisteParseStats;
}

function stripNul(value: string): string {
  return value.includes("\0") ? value.replaceAll("\0", "") : value;
}

export function normalizeEpochInt32(epochSeconds: number): number {
  if (!Number.isSafeInteger(epochSeconds) || epochSeconds <= 0 || epochSeconds > MAX_PG_INT32) {
    return 0;
  }
  return epochSeconds;
}

/**
 * Convert a wall-clock date/time in `Europe/Berlin` (CET UTC+1 / CEST UTC+2) into UTC epoch
 * seconds independently of the host container's `TZ` environment variable.
 */
function berlinWallClockToEpochSeconds(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  second: number
): number {
  const approxUtcMs = Date.UTC(year, month - 1, day, hour, minute, second);
  if (!Number.isFinite(approxUtcMs)) return 0;
  const offsetAt = (ms: number): number => {
    const parts = EUROPE_BERLIN_FORMATTER.formatToParts(new Date(ms));
    const read = (type: string) => Number(parts.find((p) => p.type === type)?.value ?? 0);
    const asUtc = Date.UTC(
      read("year"),
      read("month") - 1,
      read("day"),
      read("hour"),
      read("minute"),
      read("second")
    );
    return asUtc - ms;
  };
  const firstGuess = approxUtcMs - offsetAt(approxUtcMs);
  const refined = approxUtcMs - offsetAt(firstGuess);
  return normalizeEpochInt32(Math.floor(refined / 1000));
}

/** Resolve MediathekView compact URL prefix notation like `12|path-hd.mp4` against base URL. */
export function resolveCompactFilmlisteUrl(baseUrl: string, value: string): string {
  const trimmed = value.trim();
  if (!trimmed) return "";
  if (/^https?:\/\//i.test(trimmed)) return trimmed;
  const match = /^(\d+)\|(.*)$/.exec(trimmed);
  if (!match) return "";
  const prefixLength = Number(match[1]);
  if (!Number.isSafeInteger(prefixLength) || prefixLength < 0 || prefixLength > baseUrl.length) {
    return "";
  }
  const resolved = `${baseUrl.slice(0, prefixLength)}${match[2]}`;
  return /^https?:\/\//i.test(resolved) ? resolved : "";
}

/** Parse MediathekView duration string (`HH:MM:SS`, `MM:SS`, or numeric seconds) to integer seconds. */
export function parseFilmlisteDuration(raw: string): number {
  const trimmed = raw.trim();
  if (!trimmed) return 0;
  let seconds = 0;
  if (/^\d+$/.test(trimmed)) {
    seconds = Number(trimmed);
  } else {
    const parts = trimmed.split(":");
    if (parts.length === 3 && parts.every((p) => /^\d+$/.test(p))) {
      seconds = Number(parts[0]) * 3600 + Number(parts[1]) * 60 + Number(parts[2]);
    } else if (parts.length === 2 && parts.every((p) => /^\d+$/.test(p))) {
      seconds = Number(parts[0]) * 60 + Number(parts[1]);
    } else {
      return 0;
    }
  }
  return Number.isSafeInteger(seconds) && seconds > 0 && seconds <= MAX_PG_INT32 ? seconds : 0;
}

/**
 * Parse Filmliste header timestamp like `05.12.2026, 10:00` to INT4-safe UTC epoch seconds.
 * Defaults to UTC (`Filmliste[1]`), with optional `europe-berlin` mode for `Filmliste[0]` fallback.
 */
export function parseFilmlisteHeaderDate(
  raw: string,
  zone: "utc" | "europe-berlin" = "utc"
): number | null {
  const match = /^(\d{2})\.(\d{2})\.(\d{4}),\s*(\d{2}):(\d{2})$/.exec(raw.trim());
  if (!match) return null;
  const [, day, month, year, hour, minute] = match;
  if (zone === "europe-berlin") {
    const epoch = berlinWallClockToEpochSeconds(
      Number(year),
      Number(month),
      Number(day),
      Number(hour),
      Number(minute),
      0
    );
    return epoch > 0 ? epoch : null;
  }
  const ms = Date.UTC(Number(year), Number(month) - 1, Number(day), Number(hour), Number(minute));
  if (!Number.isFinite(ms)) return null;
  const epoch = normalizeEpochInt32(Math.floor(ms / 1000));
  return epoch > 0 ? epoch : null;
}

/**
 * Parse Filmliste broadcast timestamp: prefers `datumL` (already UTC Unix epoch seconds),
 * falling back to German broadcast wall-clock `DD.MM.YYYY` + `HH:MM:SS` in `Europe/Berlin`.
 */
function parseBroadcastDate(datumL: string, dateStr: string, timeStr: string): number {
  if (/^\d{8,12}$/.test(datumL.trim())) {
    const parsed = normalizeEpochInt32(Number(datumL.trim()));
    if (parsed > 0) return parsed;
  }
  const dateMatch = /^(\d{2})\.(\d{2})\.(\d{4})$/.exec(dateStr.trim());
  if (!dateMatch) return 0;
  const [, day, month, year] = dateMatch;
  const timeMatch = /^(\d{2}):(\d{2})(?::(\d{2}))?$/.exec(timeStr.trim());
  const hour = timeMatch ? Number(timeMatch[1]) : 0;
  const minute = timeMatch ? Number(timeMatch[2]) : 0;
  const second = timeMatch && timeMatch[3] ? Number(timeMatch[3]) : 0;
  return berlinWallClockToEpochSeconds(
    Number(year),
    Number(month),
    Number(day),
    hour,
    minute,
    second
  );
}

/** Parse one MediathekView `"X"` row array into a validated `CatalogueEntry` (including `geo` from col 18). */
export function parseFilmlisteRow(
  fields: string[],
  state: { lastChannel: string; lastTopic: string; catalogueUpdatedAt: number },
  minDurationSeconds: number,
  stats: FilmlisteParseStats
): CatalogueEntry | null {
  stats.totalRows++;
  if (fields.length < 10) {
    stats.skippedMalformedRows++;
    return null;
  }
  const rawChannel = stripNul(fields[0].trim());
  const rawTopic = stripNul(fields[1].trim());
  const channel = rawChannel || state.lastChannel;
  const topic = rawTopic || state.lastTopic;
  if (rawChannel) state.lastChannel = channel;
  if (rawTopic) state.lastTopic = topic;

  const title = stripNul(fields[2].trim());
  const urlVideo = stripNul(fields[8].trim());
  const urlVideoLow = stripNul(resolveCompactFilmlisteUrl(urlVideo, fields[12] ?? ""));
  const urlVideoHd = stripNul(resolveCompactFilmlisteUrl(urlVideo, fields[14] ?? ""));
  if (!channel || !title || (!urlVideo && !urlVideoHd && !urlVideoLow)) {
    stats.skippedMalformedRows++;
    return null;
  }

  const duration = parseFilmlisteDuration(fields[5] ?? "");
  if (minDurationSeconds > 0 && duration < minDurationSeconds) {
    stats.skippedShortRows++;
    return null;
  }

  const sizeMb = /^\d+$/.test((fields[6] ?? "").trim()) ? Number(fields[6].trim()) : 0;
  const size =
    Number.isSafeInteger(sizeMb) && sizeMb > 0 && sizeMb <= MAX_FILMLISTE_SIZE_MB
      ? sizeMb * 1024 * 1024
      : 0;
  const urlWebsite = stripNul((fields[9] ?? "").trim());
  const urlSubtitle = stripNul((fields[10] ?? "").trim());
  const broadcastAt = parseBroadcastDate(fields[16] ?? "", fields[3] ?? "", fields[4] ?? "");
  const geo = stripNul((fields[18] ?? "").trim());
  const isNew = (fields[19] ?? "").trim().toLowerCase() === "true";

  stats.acceptedRows++;
  return {
    id: catalogueEntryId({ channel, topic, title, urlVideo, urlVideoHd, urlVideoLow }),
    channel,
    topic,
    title,
    description: stripNul((fields[7] ?? "").trim()),
    duration,
    size,
    broadcastAt,
    catalogueUpdatedAt: normalizeEpochInt32(state.catalogueUpdatedAt) || broadcastAt,
    urlWebsite,
    urlVideo,
    urlVideoHd,
    urlVideoLow,
    urlSubtitle,
    geo,
    isNew,
  };
}

import type { SourceEnrichmentStatus } from "./types";

const MIN_FSK_COOLDOWN_SECONDS = 60;
const NIGHT_WINDOW_COOLDOWN_SECONDS = 15 * 60; // 15 minutes during 23:00–05:59 Berlin time
const SAFETY_BUFFER_SECONDS = 60;
const MAX_FSK_COOLDOWN_SECONDS = 14 * 60 * 60 + SAFETY_BUFFER_SECONDS; // 06:00 -> 20:00 + 60s

const BERLIN_TIME_FORMATTER = new Intl.DateTimeFormat("en-GB", {
  timeZone: "Europe/Berlin",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hour12: false,
});

function getBerlinSecondsSinceMidnight(now: Date): number {
  const parts = BERLIN_TIME_FORMATTER.formatToParts(now);
  const hourRaw = Number(parts.find((p) => p.type === "hour")?.value ?? 0);
  const minute = Number(parts.find((p) => p.type === "minute")?.value ?? 0);
  const second = Number(parts.find((p) => p.type === "second")?.value ?? 0);
  const hour = hourRaw === 24 ? 0 : hourRaw;
  return hour * 3600 + minute * 60 + second;
}

/**
 * Compute a bounded cache cooldown (in seconds) until the next German JMStV youth-protection
 * evening window in `Europe/Berlin` (20:00 for FSK 12/16, 22:00 for FSK 16, 23:00 for FSK 18).
 *
 * Guarantees `>= 60s` negative-cache protection against API hammer loops while strictly
 * bounding daytime lockouts to the next evening FSK unlock boundary (never a 24h lockout).
 */
export function computeFskCooldownSeconds(now: Date = new Date()): number {
  const secOfDay = getBerlinSecondsSinceMidnight(now);
  const hour20 = 20 * 3600;
  const hour22 = 22 * 3600;
  const hour23 = 23 * 3600;
  const hour06 = 6 * 3600;

  let secondsUntilWindow: number;
  if (secOfDay >= hour06 && secOfDay < hour20) {
    secondsUntilWindow = hour20 - secOfDay + SAFETY_BUFFER_SECONDS;
  } else if (secOfDay >= hour20 && secOfDay < hour22) {
    secondsUntilWindow = hour22 - secOfDay + SAFETY_BUFFER_SECONDS;
  } else if (secOfDay >= hour22 && secOfDay < hour23) {
    secondsUntilWindow = hour23 - secOfDay + SAFETY_BUFFER_SECONDS;
  } else {
    // Inside 23:00–05:59 Berlin time: short retry cooldown in case the broadcast gate just opened
    // or requires an account/age PIN outside the standard time window.
    secondsUntilWindow = NIGHT_WINDOW_COOLDOWN_SECONDS;
  }

  return Math.max(
    MIN_FSK_COOLDOWN_SECONDS,
    Math.min(MAX_FSK_COOLDOWN_SECONDS, Math.ceil(secondsUntilWindow))
  );
}

/** True for both permanent `"unavailable"` and temporary daytime `"fsk_time_gated"` rows. */
export function isUnavailableEnrichmentStatus(
  status: SourceEnrichmentStatus | string | null | undefined
): boolean {
  return status === "unavailable" || status === "fsk_time_gated";
}

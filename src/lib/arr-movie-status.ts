/**
 * Client-safe Radarr v3 release status & minimumAvailability contract.
 * Radarr remains sole source of truth for movie release state; missing/legacy
 * values fail open so pre-sync snapshots are never silently suppressed.
 */

export type ArrMovieReleaseStatus = "tba" | "announced" | "inCinemas" | "released" | "deleted";
export type ArrMovieMinimumAvailability = "tba" | "announced" | "inCinemas" | "released";

const RELEASE_STATUS_MAP: Readonly<Record<string, ArrMovieReleaseStatus>> = {
  tba: "tba",
  announced: "announced",
  incinemas: "inCinemas",
  released: "released",
  deleted: "deleted",
};

const MIN_AVAILABILITY_MAP: Readonly<Record<string, ArrMovieMinimumAvailability>> = {
  tba: "tba",
  announced: "announced",
  incinemas: "inCinemas",
  released: "released",
};

export function normalizeArrMovieStatus(
  raw: string | null | undefined
): ArrMovieReleaseStatus | null {
  if (!raw || typeof raw !== "string") return null;
  return RELEASE_STATUS_MAP[raw.trim().toLowerCase()] ?? null;
}

export function normalizeArrMinimumAvailability(
  raw: string | null | undefined
): ArrMovieMinimumAvailability | null {
  if (!raw || typeof raw !== "string") return null;
  return MIN_AVAILABILITY_MAP[raw.trim().toLowerCase()] ?? null;
}

/**
 * Return `true` when Radarr explicitly marks a movie as unreleased/deleted relative to its
 * `minimumAvailability` so background enrichment warmup avoids wasted API calls.
 * Missing/unknown status fails open (`false`) for legacy rows synced before Migration #14.
 */
export function isArrMovieUnreleased(
  status: string | null | undefined,
  minimumAvailability?: string | null | undefined
): boolean {
  const normalized = normalizeArrMovieStatus(status);
  if (!normalized || normalized === "released") return false;
  if (normalized === "tba" || normalized === "announced" || normalized === "deleted") {
    return true;
  }
  // `inCinemas`: unreleased unless Radarr's minimumAvailability explicitly permits earlier availability.
  const minAvail = normalizeArrMinimumAvailability(minimumAvailability);
  return minAvail === null || minAvail === "released";
}

/**
 * Return `true` for pre-release/removed Radarr titles that cannot exist in public broadcaster
 * Mediatheken yet (`tba`, `announced`, `deleted`), skipping unnecessary catalogue FTS lookups.
 */
export function isArrMoviePreRelease(status: string | null | undefined): boolean {
  const normalized = normalizeArrMovieStatus(status);
  return normalized === "tba" || normalized === "announced" || normalized === "deleted";
}

/** Compact German status badge for `/shows` wanted movies; returns `null` for ordinary released movies. */
export function arrMovieStatusBadge(
  status: string | null | undefined,
  minimumAvailability?: string | null | undefined
): { label: string; unreleased: boolean } | null {
  const normalized = normalizeArrMovieStatus(status);
  switch (normalized) {
    case "tba":
      return { label: "Angekündigt (TBA)", unreleased: true };
    case "announced":
      return { label: "Angekündigt", unreleased: true };
    case "inCinemas":
      return {
        label: "Im Kino",
        unreleased: isArrMovieUnreleased(normalized, minimumAvailability),
      };
    case "deleted":
      return { label: "Entfernt (TMDB)", unreleased: true };
    default:
      return null;
  }
}

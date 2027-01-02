import { describe, expect, it } from "vitest";
import {
  arrMovieStatusBadge,
  isArrMoviePreRelease,
  isArrMovieUnreleased,
  normalizeArrMinimumAvailability,
  normalizeArrMovieStatus,
} from "./arr-movie-status";

describe("Radarr v3 release status & minimumAvailability helpers (W2.2)", () => {
  it("normalizes known Radarr status and minimumAvailability values case-insensitively and returns null for unknown values", () => {
    expect(normalizeArrMovieStatus("released")).toBe("released");
    expect(normalizeArrMovieStatus("InCinemas")).toBe("inCinemas");
    expect(normalizeArrMovieStatus("ANNOUNCED")).toBe("announced");
    expect(normalizeArrMovieStatus("tba")).toBe("tba");
    expect(normalizeArrMovieStatus("deleted")).toBe("deleted");
    expect(normalizeArrMovieStatus("unknownStatus")).toBeNull();
    expect(normalizeArrMovieStatus(null)).toBeNull();

    expect(normalizeArrMinimumAvailability("inCinemas")).toBe("inCinemas");
    expect(normalizeArrMinimumAvailability("RELEASED")).toBe("released");
    expect(normalizeArrMinimumAvailability("preDB")).toBeNull();
    expect(normalizeArrMinimumAvailability(undefined)).toBeNull();
  });

  it("identifies unreleased movies relative to minimumAvailability while failing open on legacy null status", () => {
    expect(isArrMovieUnreleased(null, null)).toBe(false);
    expect(isArrMovieUnreleased("released", "released")).toBe(false);
    expect(isArrMovieUnreleased("tba", "tba")).toBe(true);
    expect(isArrMovieUnreleased("announced", "announced")).toBe(true);
    expect(isArrMovieUnreleased("deleted", "released")).toBe(true);

    // inCinemas depends on operator's Radarr minimumAvailability policy.
    expect(isArrMovieUnreleased("inCinemas", "released")).toBe(true);
    expect(isArrMovieUnreleased("inCinemas", null)).toBe(true);
    expect(isArrMovieUnreleased("inCinemas", "inCinemas")).toBe(false);
    expect(isArrMovieUnreleased("inCinemas", "announced")).toBe(false);

    expect(isArrMoviePreRelease("tba")).toBe(true);
    expect(isArrMoviePreRelease("announced")).toBe(true);
    expect(isArrMoviePreRelease("deleted")).toBe(true);
    expect(isArrMoviePreRelease("inCinemas")).toBe(false);
    expect(isArrMoviePreRelease("released")).toBe(false);
    expect(isArrMoviePreRelease(null)).toBe(false);
  });

  it("maps non-released statuses to concise German UI badges and omits noisy badges for released/null rows", () => {
    expect(arrMovieStatusBadge("released")).toBeNull();
    expect(arrMovieStatusBadge(null)).toBeNull();
    expect(arrMovieStatusBadge("tba")).toEqual({ label: "Angekündigt (TBA)", unreleased: true });
    expect(arrMovieStatusBadge("announced")).toEqual({ label: "Angekündigt", unreleased: true });
    expect(arrMovieStatusBadge("inCinemas", "released")).toEqual({
      label: "Im Kino",
      unreleased: true,
    });
    expect(arrMovieStatusBadge("inCinemas", "inCinemas")).toEqual({
      label: "Im Kino",
      unreleased: false,
    });
    expect(arrMovieStatusBadge("deleted")).toEqual({
      label: "Entfernt (TMDB)",
      unreleased: true,
    });
  });
});

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";

const { apiFetchMock } = vi.hoisted(() => ({
  apiFetchMock: vi.fn(),
}));

vi.mock("@/lib/api-client", () => ({
  apiFetch: apiFetchMock,
}));

vi.mock("next/link", () => ({
  default: ({ href, children, ...props }: { href: string; children: ReactNode }) => (
    <a href={href} {...props}>
      {children}
    </a>
  ),
}));

import ShowsPage from "./page";

function makeInventoryResponse(overrides: Record<string, unknown> = {}) {
  return {
    summary: {
      wantedSeriesCount: 1,
      wantedEpisodeCount: 2,
      wantedMovieCount: 1,
      catalogueItemCount: 5000,
      expiringSoonCount: 1,
    },
    series: [
      {
        tvdbId: 83214,
        title: "Tatort",
        missingEpisodeCount: 2,
        earliestAvailableUntil: null,
        sources: [],
        status: "match_blocked",
        blockReason: "topic_mismatch",
        matchExplainHref: "/logs?tab=explain&tvdbId=83214",
        searchHref: "/search?q=Tatort",
        episodes: [],
      },
    ],
    movies: [
      {
        tmdbId: 550,
        title: "Beispiel-Film",
        year: 2024,
        earliestAvailableUntil: null,
        sources: [],
        status: "match_blocked",
        blockReason: "year_conflict",
        matchExplainHref: "/logs?tab=explain&tmdbId=550",
        searchHref: "/search?q=Beispiel-Film",
      },
    ],
    ...overrides,
  };
}

describe("ShowsPage (/shows)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    window.history.replaceState({}, "", "/shows");
  });

  afterEach(() => {
    cleanup();
  });

  it("reads ?expiring=7 post-mount without hydration drift and displays match_blocked badges for series and movies", async () => {
    window.history.replaceState({}, "", "/shows?expiring=7");

    apiFetchMock.mockImplementation(async (url: string) => {
      if (url === "/api/shows") return [];
      if (url.startsWith("/api/inventory")) return makeInventoryResponse();
      throw new Error(`Unexpected URL: ${url}`);
    });

    render(<ShowsPage />);

    await waitFor(() => {
      expect(screen.getByText("Katalog: Thema nicht zugeordnet")).toBeTruthy();
      expect(screen.getByText("Katalog: Erscheinungsjahr weicht ab")).toBeTruthy();
    });

    const inventoryCalls = apiFetchMock.mock.calls
      .map((call) => String(call[0]))
      .filter((url) => url.startsWith("/api/inventory"));
    expect(inventoryCalls).toContain(
      "/api/inventory?type=all&availability=available&expiringWithinDays=7"
    );
  });

  it("discards stale out-of-order /api/inventory responses when switching availability filter", async () => {
    const user = userEvent.setup();
    let resolveSlowFirst!: (value: unknown) => void;
    const slowFirst = new Promise((resolve) => {
      resolveSlowFirst = resolve;
    });
    const inventorySignals: AbortSignal[] = [];

    apiFetchMock.mockImplementation((url: string, init?: { signal?: AbortSignal }) => {
      if (url === "/api/shows") return Promise.resolve([]);
      if (url.includes("availability=all")) {
        if (init?.signal) inventorySignals.push(init.signal);
        return slowFirst;
      }
      if (url.includes("availability=not_found")) {
        return Promise.resolve(
          makeInventoryResponse({
            series: [
              {
                tvdbId: 999,
                title: "Aktuelle Filter-Serie",
                missingEpisodeCount: 1,
                earliestAvailableUntil: null,
                sources: [],
                status: "not_found",
                matchExplainHref: "/logs",
                searchHref: "/search",
                episodes: [],
              },
            ],
            movies: [],
          })
        );
      }
      return Promise.resolve(makeInventoryResponse());
    });

    render(<ShowsPage />);
    await waitFor(() =>
      expect(apiFetchMock).toHaveBeenCalledWith(
        "/api/inventory?type=all&availability=all",
        expect.any(Object)
      )
    );

    await user.click(screen.getByRole("button", { name: "Nicht gefunden" }));
    await waitFor(() => expect(screen.getByText("Aktuelle Filter-Serie")).toBeTruthy());
    expect(inventorySignals[0]?.aborted).toBe(true);

    // Late resolution of the aborted initial response must NOT overwrite current filtered view
    await act(async () => {
      resolveSlowFirst(
        makeInventoryResponse({
          series: [
            {
              tvdbId: 111,
              title: "Veraltete Antwort",
              missingEpisodeCount: 1,
              earliestAvailableUntil: null,
              sources: [],
              status: "not_found",
              matchExplainHref: "/logs",
              searchHref: "/search",
              episodes: [],
            },
          ],
          movies: [],
        })
      );
      await Promise.resolve();
    });

    expect(screen.getByText("Aktuelle Filter-Serie")).toBeTruthy();
    expect(screen.queryByText("Veraltete Antwort")).toBeNull();

    // Match-blocked filter button is exposed, selectable, and queries availability=match_blocked.
    const blockedButton = screen.getByRole("button", { name: "Match blockiert" });
    await user.click(blockedButton);
    expect(blockedButton.getAttribute("aria-pressed")).toBe("true");
    await waitFor(() =>
      expect(apiFetchMock).toHaveBeenCalledWith(
        "/api/inventory?type=all&availability=match_blocked",
        expect.any(Object)
      )
    );
  });

  it("renders honest Radarr release status badges for unreleased movies without misleading 'nicht gefunden' (W2.2)", async () => {
    apiFetchMock.mockImplementation(async (url: string) => {
      if (url === "/api/shows") return [];
      if (url.startsWith("/api/inventory")) {
        return makeInventoryResponse({
          series: [],
          movies: [
            {
              tmdbId: 901,
              title: "Kommender Kinofilm",
              year: 2028,
              releaseStatus: "announced",
              minimumAvailability: "released",
              earliestAvailableUntil: null,
              sources: [],
              status: "not_found",
              matchExplainHref: "/logs?tab=explain&tmdbId=901",
              searchHref: "/search?type=movies&q=Kommender%20Kinofilm",
            },
            {
              tmdbId: 902,
              title: "Aktueller Kinofilm",
              year: 2027,
              releaseStatus: "inCinemas",
              minimumAvailability: "released",
              earliestAvailableUntil: null,
              sources: [],
              status: "not_found",
              matchExplainHref: "/logs?tab=explain&tmdbId=902",
              searchHref: "/search?type=movies&q=Aktueller%20Kinofilm",
            },
          ],
        });
      }
      throw new Error(`Unexpected URL: ${url}`);
    });

    render(<ShowsPage />);
    await waitFor(() => {
      expect(screen.getByText("Angekündigt")).toBeTruthy();
      expect(screen.getByText("Im Kino")).toBeTruthy();
    });
    expect(screen.queryByText("nicht gefunden")).toBeNull();
  });
});

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";

const { apiFetchMock, enqueueUiNzbMock } = vi.hoisted(() => ({
  apiFetchMock: vi.fn(),
  enqueueUiNzbMock: vi.fn(),
}));

vi.mock("@/lib/api-client", () => ({
  apiFetch: apiFetchMock,
}));

vi.mock("@/lib/ui-enqueue", () => ({
  enqueueUiNzb: enqueueUiNzbMock,
  UiEnqueueError: class UiEnqueueError extends Error {},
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
    writesEnabled: true,
    summary: {
      wantedSeriesCount: 1,
      wantedEpisodeCount: 2,
      wantedMovieCount: 1,
      availableSeriesCount: 0,
      availableMovieCount: 0,
      adOrOvOnlyCount: 0,
      matchBlockedSeriesCount: 1,
      matchBlockedMovieCount: 1,
      matchBlockedCount: 2,
      cutoffUnmetCount: 1,
      catalogueItemCount: 5000,
      expiringSoonCount: 1,
    },
    series: [
      {
        kind: "series",
        tvdbId: 83214,
        title: "Tatort",
        missingEpisodeCount: 2,
        earliestAvailableUntil: null,
        sources: [],
        status: "match_blocked",
        blockReason: "topic_mismatch",
        suggestedTopic: "Tatort ARD",
        suggestedChannel: "ARD",
        matchExplainHref: "/logs?tab=match&kind=series&tvdbId=83214",
        searchHref: "/search?type=series&q=Tatort",
        episodes: [],
      },
    ],
    movies: [
      {
        kind: "movie",
        tmdbId: 550,
        title: "Beispiel-Film",
        year: 2024,
        earliestAvailableUntil: null,
        sources: [],
        status: "match_blocked",
        blockReason: "year_conflict",
        matchExplainHref: "/logs?tab=match&kind=movie&tmdbId=550",
        searchHref: "/search?type=movies&q=Beispiel-Film",
      },
      {
        kind: "movie",
        tmdbId: 551,
        title: "Verfügbarer Film",
        year: 2025,
        cutoffUnmet: true,
        currentQuality: "HDTV-720p",
        earliestAvailableUntil: null,
        sources: [{ source: "ard", label: "ARD", adOrOvOnly: false }],
        status: "available",
        matchExplainHref: "/logs?tab=match&kind=movie&tmdbId=551",
        searchHref: "/search?type=movies&q=Verfügbarer%20Film",
        enqueue: {
          nzb: "<nzb></nzb>",
          fingerprint: "b".repeat(64),
          quality: "hd",
          title: "Verfügbarer Film",
          channel: "ARD",
        },
      },
    ],
    ...overrides,
  };
}

describe("ShowsPage (/shows, R6.3)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    window.history.replaceState({}, "", "/shows");
  });

  afterEach(() => {
    cleanup();
  });

  it("reads ?expiring=7 post-mount, shows match_blocked + Ruleset-Entwurf link, supports match_blocked filter + direct enqueue, and lazy-loads /api/shows only on Tab 2", async () => {
    const user = userEvent.setup();
    window.history.replaceState({}, "", "/shows?expiring=7");
    enqueueUiNzbMock.mockResolvedValueOnce("job-1");

    apiFetchMock.mockImplementation(async (url: string) => {
      if (url === "/api/shows") {
        return [
          {
            id: 83214,
            name: "Tatort",
            germanName: "Tatort",
            slug: "tatort",
            overview: null,
            firstAired: "1970-11-29",
            cachedAt: "2026-01-01",
            expiresAt: "2026-01-02",
            _count: { episodes: 1200 },
          },
        ];
      }
      if (url.startsWith("/api/inventory")) return makeInventoryResponse();
      throw new Error(`Unexpected URL: ${url}`);
    });

    render(<ShowsPage />);

    await waitFor(() => {
      expect(screen.getByText("Katalog: Thema nicht zugeordnet")).toBeTruthy();
      expect(screen.getByText("Katalog: Erscheinungsjahr weicht ab")).toBeTruthy();
      expect(screen.getByText(/2 Match blockiert/)).toBeTruthy();
    });

    // Tab 2 (/api/shows) MUST NOT be fetched while user is on Tab 1
    expect(apiFetchMock).not.toHaveBeenCalledWith("/api/shows", expect.anything());

    // Direct Ruleset-Entwurf link on match_blocked series
    const draftLink = screen.getByRole("link", { name: /Ruleset-Entwurf/i });
    expect(draftLink.getAttribute("href")).toContain("/rulesets?draft=1");
    expect(draftLink.getAttribute("href")).toContain("tvdbId=83214");

    // 1-click Direct-Enqueue on movie
    await user.click(screen.getByRole("button", { name: /Herunterladen/i }));
    await waitFor(() => {
      expect(enqueueUiNzbMock).toHaveBeenCalledWith({
        nzb: "<nzb></nzb>",
        fingerprint: "b".repeat(64),
        category: "radarr",
      });
    });

    // Clicking "Match blockiert" filter sends availability=match_blocked to API
    await user.click(screen.getByRole("button", { name: /Match blockiert/i }));
    await waitFor(() => {
      expect(apiFetchMock).toHaveBeenCalledWith(
        "/api/inventory?type=all&availability=match_blocked",
        expect.any(Object)
      );
    });

    // Opening Tab 2 lazy-loads /api/shows and filters by TVDB ID
    await user.click(screen.getByRole("tab", { name: /Historische Shows/i }));
    await waitFor(() =>
      expect(apiFetchMock).toHaveBeenCalledWith("/api/shows", expect.any(Object))
    );
    const tab2Search = screen.getByPlaceholderText(/TVDB-ID/i);
    await user.type(tab2Search, "83214");
    expect(screen.getByText("1200")).toBeTruthy();
  });

  it("discards stale out-of-order /api/inventory responses when switching availability filter", async () => {
    const user = userEvent.setup();
    let resolveSlowFirst!: (value: unknown) => void;
    const slowFirst = new Promise((resolve) => {
      resolveSlowFirst = resolve;
    });
    const inventorySignals: AbortSignal[] = [];

    apiFetchMock.mockImplementation((url: string, init?: { signal?: AbortSignal }) => {
      if (url.includes("availability=all")) {
        if (init?.signal) inventorySignals.push(init.signal);
        return slowFirst;
      }
      if (url.includes("availability=not_found")) {
        return Promise.resolve(
          makeInventoryResponse({
            series: [
              {
                kind: "series",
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

    await act(async () => {
      resolveSlowFirst(
        makeInventoryResponse({
          series: [
            {
              kind: "series",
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
  });
});

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";

const { apiFetchMock } = vi.hoisted(() => ({
  apiFetchMock: vi.fn(),
}));

vi.mock("@/lib/api-client", () => ({
  apiFetch: apiFetchMock,
}));

vi.mock("@/hooks/use-live-events", () => ({
  useLiveEvents: () => true,
}));

vi.mock("next/link", () => ({
  default: ({
    href,
    children,
    ...props
  }: {
    href: string;
    children: ReactNode;
    className?: string;
  }) => (
    <a href={href} {...props}>
      {children}
    </a>
  ),
}));

import Dashboard from "./page";

function makeSystemPayload(overrides: Record<string, unknown> = {}) {
  return {
    version: {
      app: "1.3.0",
      node: "v26.15.1",
      ffmpeg: "7.1",
      ffprobe: "7.1",
      ytdlp: "2026.01.01",
    },
    capabilities: {
      ffmpeg: { state: "ok", version: "7.1" },
      ffprobe: { state: "ok", version: "7.1" },
      ytdlp: { state: "ok", version: "2026.01.01" },
    },
    database: {
      provider: "postgresql",
      sizeBytes: 2048,
      shows: 1,
      episodes: 2,
      configEntries: 10,
      historicalMetadata: true,
    },
    downloads: { completed: 47, inQueue: 1, failed: 0 },
    runtime: {
      liveness: "alive",
      schema: { ready: true, state: "compatible" },
      writesEnabled: true,
      worker: { state: "idle", configuredConcurrency: 6, exclusiveOwnership: "held" },
    },
    catalogue: {
      itemCount: 12345,
      backend: "postgresql",
      lastFullSyncAt: "2026-12-27T10:00:00.000Z",
      lastDiffSyncAt: null,
      lastError: null,
    },
    inventory: {
      sonarr: { enabled: true, count: 14, missingCount: 3, stale: false },
      radarr: { enabled: true, count: 8, missingCount: 1, stale: false },
    },
    enrichment: {
      running: false,
      demandQueueSize: 2,
      lastWarmRunAt: "2026-12-27T10:05:00.000Z",
      lastWarmCandidateCount: 40,
      lastWarmEnrichedCount: 38,
      lastError: null,
    },
    publicUrl: "https://pingufunk.example.invalid/",
    uptime: 120,
    ...overrides,
  };
}

describe("Dashboard (src/app/page.tsx) ops panel, active download controls & expiring radar (P3.4 + R6.2)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    cleanup();
  });

  it("displays exact history count, OpsHealthPanel (enrichment/providers/publicUrl), history tab link, and active quick actions without 0:00:00 / 0.00 MB bugs", async () => {
    apiFetchMock.mockImplementation(async (url: string, init?: { method?: string }) => {
      if (url === "/api/downloads" && init?.method === "POST") {
        return { status: true };
      }
      if (url.startsWith("/api/downloads")) {
        return {
          writesEnabled: true,
          queue: {
            slots: [
              {
                nzo_id: "q-1",
                filename: "Tatort.Queued.S2026E02.mkv",
                status: "Queued",
                percentage: "0",
                timeleft: "0:00:00",
                mb: "0.00",
                mbleft: "0.00",
                speed: "",
              },
            ],
          },
          history: {
            noofslots: 47,
            slots: [
              {
                nzo_id: "h-1",
                name: "Tatort.S2026E01.mkv",
                status: "Completed",
                completed: 1766840000,
                bytes: 524288000,
              },
            ],
          },
        };
      }
      if (url.startsWith("/api/inventory")) {
        return { series: [], movies: [] };
      }
      if (url === "/api/system") {
        return makeSystemPayload({
          catalogue: {
            itemCount: 12345,
            backend: "postgresql",
            lastFullSyncAt: "2026-12-27T10:00:00.000Z",
            lastDiffSyncAt: null,
            lastError: "Mirror timeout",
          },
          inventory: {
            sonarr: { enabled: true, count: 14, missingCount: 3, stale: true },
            radarr: { enabled: true, count: 8, missingCount: 1, stale: false },
          },
        });
      }
      if (url === "/api/providers") {
        return {
          providers: [],
          sourceModules: [
            {
              id: "ard",
              name: "ARD",
              supportsStreaming: true,
              status: { enabled: true, healthy: true },
            },
            {
              id: "zdf",
              name: "ZDF",
              supportsStreaming: true,
              status: { enabled: true, healthy: true },
            },
          ],
        };
      }
      throw new Error(`Unexpected URL: ${url}`);
    });

    const { container } = render(<Dashboard />);

    await waitFor(() => {
      expect(screen.getByText("1 aktiv, 47 in History")).toBeTruthy();
      expect(screen.getByText("Schreibbetrieb aktiv")).toBeTruthy();
      expect(screen.getByText("DB: PostgreSQL")).toBeTruthy();
      expect(screen.getByText(/Katalog: 12\.345 Einträge/)).toBeTruthy();
      expect(screen.getByText(/Arr: 14 Serien · 8 Filme/)).toBeTruthy();
      expect(screen.getByText(/Katalog-Sync-Fehler: Mirror timeout/)).toBeTruthy();
      expect(screen.getByText(/Bestands-Snapshot veraltet \(Sonarr\)/)).toBeTruthy();
      expect(screen.getByText(/Warmup: 38\/40/)).toBeTruthy();
      expect(screen.getByText("ARD")).toBeTruthy();
      expect(screen.getByText("https://pingufunk.example.invalid/")).toBeTruthy();
    });

    // Queued item with 0:00:00 and 0.00 MB renders honest copy instead of bogus ETA/size
    expect(screen.getByText("Wartet in Queue")).toBeTruthy();
    expect(screen.queryByText(/0:00:00 verbleibend/)).toBeNull();
    expect(screen.queryByText("0.00 MB")).toBeNull();

    // Recent activity link targets /downloads?tab=history
    const allHistoryLink = screen.getByRole("link", { name: /Alle anzeigen/i });
    expect(allHistoryLink.getAttribute("href")).toBe("/downloads?tab=history");

    // Quick-action Pause dispatches POST /api/downloads
    fireEvent.click(screen.getByRole("button", { name: "Pausieren: Tatort.Queued.S2026E02.mkv" }));
    await waitFor(() => {
      expect(apiFetchMock).toHaveBeenCalledWith("/api/downloads", {
        method: "POST",
        body: { action: "pause", ids: ["q-1"] },
      });
    });

    // Semantic link hygiene preserved
    expect(container.querySelectorAll("a button").length).toBe(0);
    expect(screen.getByText("Abgeschlossen")).toBeTruthy();
  });

  it("sorts expiring items ascending (capped at 5), collapses radar when Arr disabled, and isolates /api/system & /api/providers errors", async () => {
    const now = Date.now();
    const days = (d: number) => new Date(now + d * 86_400_000).toISOString();

    apiFetchMock.mockImplementation(async (url: string) => {
      if (url.startsWith("/api/downloads")) {
        return { queue: { slots: [] }, history: { noofslots: 3, slots: [] } };
      }
      if (url.startsWith("/api/inventory")) {
        return {
          series: [
            { tvdbId: 1, title: "Serie Tag 5", earliestAvailableUntil: days(5), searchHref: "/s1" },
            { tvdbId: 2, title: "Serie Tag 1", earliestAvailableUntil: days(1), searchHref: "/s2" },
            { tvdbId: 3, title: "Serie Tag 6", earliestAvailableUntil: days(6), searchHref: "/s3" },
          ],
          movies: [
            { tmdbId: 10, title: "Film Tag 2", earliestAvailableUntil: days(2), searchHref: "/m1" },
            { tmdbId: 11, title: "Film Tag 4", earliestAvailableUntil: days(4), searchHref: "/m2" },
            { tmdbId: 12, title: "Film Tag 3", earliestAvailableUntil: days(3), searchHref: "/m3" },
          ],
        };
      }
      if (url === "/api/system" || url === "/api/providers") {
        throw new Error("Optional endpoint unavailable");
      }
      throw new Error(`Unexpected URL: ${url}`);
    });

    render(<Dashboard />);

    await waitFor(() => {
      expect(screen.getByText("0 aktiv, 3 in History")).toBeTruthy();
      expect(screen.getByText("Serie Tag 1")).toBeTruthy();
    });

    expect(screen.queryByLabelText("Betriebsstatus")).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryByText("Serie Tag 6")).toBeNull();
    const links = screen
      .getAllByRole("link")
      .map((el) => el.getAttribute("href"))
      .filter((href) => href && /^\/[sm]\d$/.test(href));
    expect(links).toEqual(["/s2", "/m1", "/m3", "/m2", "/s1"]);

    // Second render: when both Sonarr and Radarr are disabled, Expiring Radar collapses to Setup CTA
    cleanup();
    apiFetchMock.mockImplementation(async (url: string) => {
      if (url.startsWith("/api/downloads")) {
        return { queue: { slots: [] }, history: { noofslots: 0, slots: [] } };
      }
      if (url.startsWith("/api/inventory")) return { series: [], movies: [] };
      if (url === "/api/providers") return { providers: [], sourceModules: [] };
      if (url === "/api/system") {
        return makeSystemPayload({
          inventory: {
            sonarr: { enabled: false, count: 0, missingCount: 0, stale: false },
            radarr: { enabled: false, count: 0, missingCount: 0, stale: false },
          },
        });
      }
      throw new Error(`Unexpected URL: ${url}`);
    });

    render(<Dashboard />);
    await waitFor(() => {
      expect(screen.getByText(/Ablauf-Radar inaktiv/i)).toBeTruthy();
      expect(screen.getByRole("link", { name: "Im Setup verbinden" }).getAttribute("href")).toBe(
        "/setup"
      );
    });
  });
});

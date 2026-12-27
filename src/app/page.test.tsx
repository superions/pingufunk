import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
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

describe("Dashboard (src/app/page.tsx) exact history count & ops strip (P3.4)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    cleanup();
  });

  it("displays exact history.noofslots, compact /api/system ops strip, and zero nested <a><button> elements", async () => {
    apiFetchMock.mockImplementation(async (url: string) => {
      if (url.startsWith("/api/downloads")) {
        return {
          queue: { slots: [] },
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
        return {
          version: {
            app: "1.0.0",
            node: "v26.10.0",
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
          downloads: { completed: 47, inQueue: 0, failed: 0 },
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
          uptime: 120,
        };
      }
      throw new Error(`Unexpected URL: ${url}`);
    });

    const { container } = render(<Dashboard />);

    await waitFor(() => {
      expect(screen.getByText("0 aktiv, 47 in History")).toBeTruthy();
      expect(screen.getByText("Schreibbetrieb aktiv")).toBeTruthy();
      expect(screen.getByText("DB: PostgreSQL")).toBeTruthy();
      expect(screen.getByText(/Katalog: 12\.345 Einträge/)).toBeTruthy();
      expect(screen.getByText("Arr: 14 Serien · 8 Filme")).toBeTruthy();
    });
    // Also confirms P3.3 semantic link hygiene on Dashboard
    expect(container.querySelectorAll("a button").length).toBe(0);
    expect(screen.getByText("Abgeschlossen")).toBeTruthy();
  });
});

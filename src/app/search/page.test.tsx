import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";

const { apiFetchMock, enqueueUiNzbMock } = vi.hoisted(() => ({
  apiFetchMock: vi.fn(),
  enqueueUiNzbMock: vi.fn(),
}));

vi.mock("@/lib/api-client", async () => {
  const actual = await vi.importActual<typeof import("@/lib/api-client")>("@/lib/api-client");
  return { ...actual, apiFetch: apiFetchMock };
});

vi.mock("@/lib/ui-enqueue", async () => {
  const actual = await vi.importActual<typeof import("@/lib/ui-enqueue")>("@/lib/ui-enqueue");
  return { ...actual, enqueueUiNzb: enqueueUiNzbMock };
});

import { UiEnqueueError } from "@/lib/ui-enqueue";
import SearchPage from "./page";

function makeSearchPayload() {
  return {
    writesEnabled: true,
    offset: 0,
    totalEligible: 2,
    channels: ["ARD", "ZDF"],
    providerCounts: { mediathek: 2, srf: 0, youtube: 0 },
    coverage: {
      complete: true,
      candidateWindowLimited: false,
      resultLimitReached: false,
      eligibleCount: 2,
      returnedCount: 2,
      sources: [{ providerId: "mediathekview", state: "complete", candidateCount: 2 }],
    },
    results: [
      {
        id: "res-1",
        channel: "ARD",
        topic: "Tatort",
        title: "Tatort: Münster (S01/E01)",
        description: "Krimi aus Münster.",
        timestamp: 1735948800,
        duration: 5400,
        size: 1_400_000_000,
        url_video: "https://cdn.ard.de/1-sd.mp4",
        url_video_hd: "https://cdn.ard.de/1-hd.mp4",
        url_website: "https://www.ardmediathek.de/video/tatort-1",
        geo: "DE-AT-CH",
        resolution: "1080p",
        category: "tv",
        renditionDetails: {
          hd: { label: "1080p HD (1920×1080)", width: 1920, height: 1080, resolution: "1080p" },
          sd: { label: "SD (Standard)" },
        },
        nzbDownloads: { hd: "<nzb>1-hd</nzb>", sd: "<nzb>1-sd</nzb>" },
        nzbFingerprints: { hd: "1".repeat(64), sd: "2".repeat(64) },
      },
      {
        id: "res-2",
        channel: "ZDF",
        topic: "Terra X",
        title: "Terra X: Vulkane",
        description: "Doku.",
        timestamp: 1735948800,
        duration: 2700,
        size: 800_000_000,
        url_video: "https://cdn.zdf.de/2-sd.mp4",
        url_video_hd: "https://cdn.zdf.de/2-hd.mp4",
        url_website: "https://www.zdf.de/doku/terra-x-2",
        geo: "DE",
        resolution: "720p",
        category: "tv",
        renditionDetails: {
          hd: { label: "720p HD (1280×720)", width: 1280, height: 720, resolution: "720p" },
        },
        nzbDownloads: { hd: "<nzb>2-hd</nzb>" },
        nzbFingerprints: { hd: "3".repeat(64) },
      },
    ],
  };
}

describe("SearchPage (/search, R6.3)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    window.history.replaceState({}, "", "/search");
  });

  afterEach(() => {
    cleanup();
  });

  it("renders zero-query start state without calling /api/downloads, renders Mediathek link, Geo badge & pixel-dimension labels, skips UncertainEnqueue on deterministic 503, and batch-enqueues with distinct fingerprints", async () => {
    apiFetchMock.mockResolvedValueOnce(makeSearchPayload());
    enqueueUiNzbMock
      .mockRejectedValueOnce(
        new UiEnqueueError("Wartungsmodus aktiv: Schreibvorgänge sind derzeit deaktiviert.", {
          uncertain: false,
        })
      )
      .mockResolvedValueOnce("job-a")
      .mockResolvedValueOnce("job-b");

    render(<SearchPage />);

    // Zero-query start state without any heavy /api/downloads call
    expect(screen.getByText("Suche starten")).toBeTruthy();
    expect(apiFetchMock).not.toHaveBeenCalled();

    // Run search via quick-example button
    fireEvent.click(screen.getByRole("button", { name: "Tatort" }));

    await waitFor(() => {
      expect(screen.getByText("Tatort: Münster (S01/E01)")).toBeTruthy();
      expect(screen.getByText("DE-AT-CH")).toBeTruthy();
      expect(screen.getByText("1080p HD (1920×1080)")).toBeTruthy();
    });

    // External Mediathek preview link has safe target/rel
    const preview = screen.getByRole("link", {
      name: "In Mediathek öffnen: Tatort: Münster (S01/E01)",
    });
    expect(preview.getAttribute("href")).toBe("https://www.ardmediathek.de/video/tatort-1");
    expect(preview.getAttribute("rel")).toBe("noopener noreferrer");

    // Deterministic 503 error does NOT show UncertainEnqueue dialog
    const dlButtons = screen.getAllByRole("button", { name: /Herunterladen/i });
    fireEvent.click(dlButtons[0]);
    await waitFor(() => {
      expect(screen.getByRole("alert").textContent).toMatch(/Wartungsmodus aktiv/);
    });
    expect(screen.queryByText(/Mit demselben Schlüssel wiederholen/i)).toBeNull();

    // Batch-select both results and enqueue with distinct per-item fingerprints
    fireEvent.click(screen.getByLabelText("Für Batch auswählen: Tatort: Münster (S01/E01)"));
    fireEvent.click(screen.getByLabelText("Für Batch auswählen: Terra X: Vulkane"));
    fireEvent.click(screen.getByRole("button", { name: /2 einreihen/i }));

    await waitFor(() => {
      expect(enqueueUiNzbMock).toHaveBeenCalledTimes(3);
    });
    const batchCalls = enqueueUiNzbMock.mock.calls.slice(1).map((call) => call[0]);
    expect(batchCalls).toEqual([
      { nzb: "<nzb>1-hd</nzb>", fingerprint: "1".repeat(64), category: "default" },
      { nzb: "<nzb>2-hd</nzb>", fingerprint: "3".repeat(64), category: "default" },
    ]);
  });
});

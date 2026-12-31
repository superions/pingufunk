import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";

const { apiFetchMock, liveEventsState } = vi.hoisted(() => ({
  apiFetchMock: vi.fn(),
  liveEventsState: {
    onQueueUpdated: undefined as (() => void) | undefined,
  },
}));

vi.mock("@/lib/api-client", () => ({
  apiFetch: apiFetchMock,
}));

vi.mock("@/hooks/use-live-events", () => ({
  useLiveEvents: (opts: { onQueueUpdated?: () => void }) => {
    liveEventsState.onQueueUpdated = opts.onQueueUpdated;
    return true;
  },
}));

import { useDownloads } from "./use-downloads";

function makeDownloadsPayload(slots: Array<{ nzo_id: string; filename: string }>) {
  return {
    queue: {
      status: slots.length > 0 ? "Downloading" : "Idle",
      paused: false,
      speed: "1.2 MB/s",
      mb: "100.00",
      mbleft: "50.00",
      diskspace1: "40.00",
      diskspacetotal1: "80.00",
      diskspace2: "100.00",
      diskspacetotal2: "200.00",
      noofslots: slots.length,
      noofslots_total: slots.length,
      start: 0,
      limit: 50,
      slots: slots.map((slot) => ({
        nzo_id: slot.nzo_id,
        filename: slot.filename,
        cat: "sonarr",
        status: "Downloading",
        percentage: "50",
        timeleft: "00:01:00",
        mb: "100.00",
        mbleft: "50.00",
        speed: "1.2 MB/s",
        size: "100 MB",
        sizeleft: "50 MB",
        priority: "Normal",
      })),
    },
    history: { noofslots: 0, noofslots_total: 0, start: 0, limit: 50, slots: [] },
    historyCounts: { completed: 0, failed: 0 },
    categories: ["sonarr", "radarr"],
    lanes: {
      mp4: { active: 2, limit: 4 },
      hls: { active: 1, limit: 1 },
      youtube: { active: 0, limit: 1 },
    },
    speedlimit: "2048",
    writesEnabled: true,
  };
}

describe("useDownloads hook (P3.5 + R6.2)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    liveEventsState.onQueueUpdated = undefined;
    window.history.replaceState(null, "", "/downloads");
  });

  afterEach(() => {
    cleanup();
  });

  it("aborts in-flight reads when filters change, discards stale responses, and populates lanes/speedlimit/lastRefresh", async () => {
    const signals: AbortSignal[] = [];
    let resolveFirst!: (value: unknown) => void;
    const firstPromise = new Promise((resolve) => {
      resolveFirst = resolve;
    });

    apiFetchMock
      .mockImplementationOnce((_url: string, init?: { signal?: AbortSignal }) => {
        if (init?.signal) signals.push(init.signal);
        return firstPromise;
      })
      .mockImplementationOnce((_url: string, init?: { signal?: AbortSignal }) => {
        if (init?.signal) signals.push(init.signal);
        return Promise.resolve(
          makeDownloadsPayload([{ nzo_id: "new-1", filename: "Tatort.S01E01.mkv" }])
        );
      });

    const { result } = renderHook(() => useDownloads());
    // SSR-safe null initial timestamp before first load completes
    expect(result.current.lastRefresh).toBeNull();
    await waitFor(() => expect(apiFetchMock).toHaveBeenCalledTimes(1));

    act(() => {
      result.current.setDraft({ search: "Tatort", category: "", status: "" });
    });
    act(() => {
      result.current.applyFilter();
    });

    await waitFor(() => expect(result.current.queue).toHaveLength(1));
    expect(signals[0]?.aborted).toBe(true);
    expect(result.current.queue[0]?.nzo_id).toBe("new-1");
    expect(result.current.lanes).toEqual({
      mp4: { active: 2, limit: 4 },
      hls: { active: 1, limit: 1 },
      youtube: { active: 0, limit: 1 },
    });
    expect(result.current.speedlimit).toBe("2048");
    expect(result.current.lastRefresh).toBeInstanceOf(Date);

    // Resolving the stale first request must NOT overwrite newer filtered results
    await act(async () => {
      resolveFirst(makeDownloadsPayload([{ nzo_id: "stale-99", filename: "Stale.Show.mkv" }]));
      await Promise.resolve();
    });
    expect(result.current.queue[0]?.nzo_id).toBe("new-1");
  });

  it("refreshes on SSE queue update, syncs ?tab=history in URL, and isolates mutation errors", async () => {
    window.history.replaceState(null, "", "/downloads?tab=history");
    apiFetchMock
      .mockResolvedValueOnce(
        makeDownloadsPayload([{ nzo_id: "job-1", filename: "Initial.Show.mkv" }])
      )
      .mockResolvedValueOnce(
        makeDownloadsPayload([{ nzo_id: "job-2", filename: "Updated.By.SSE.mkv" }])
      )
      .mockRejectedValueOnce(new Error("Maintenance: writes disabled"));

    const { result } = renderHook(() => useDownloads());
    await waitFor(() => expect(result.current.queue[0]?.nzo_id).toBe("job-1"));
    expect(result.current.activeTab).toBe("history");
    expect(result.current.sseConnected).toBe(true);

    act(() => {
      result.current.setActiveTab("queue");
    });
    expect(result.current.activeTab).toBe("queue");
    expect(window.location.search).toContain("tab=queue");

    await act(async () => {
      liveEventsState.onQueueUpdated?.();
    });
    await waitFor(() => expect(result.current.queue[0]?.nzo_id).toBe("job-2"));

    await act(async () => {
      await result.current.runAction(
        { action: "pause", ids: ["job-2"] },
        "job-2",
        "Pausieren fehlgeschlagen."
      );
    });
    expect(result.current.actionError).toBe("Maintenance: writes disabled");
    expect(result.current.pendingIds.has("job-2")).toBe(false);
    expect(result.current.queue[0]?.nzo_id).toBe("job-2");
  });
});

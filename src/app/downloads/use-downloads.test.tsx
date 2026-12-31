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
      diskspace1: "100.00",
      diskspacetotal1: "200.00",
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
    writesEnabled: true,
  };
}

describe("useDownloads hook", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    liveEventsState.onQueueUpdated = undefined;
  });

  afterEach(() => {
    cleanup();
  });

  it("aborts in-flight reads when filters change and discards stale out-of-order responses", async () => {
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

    // Resolving the stale first request must NOT overwrite newer filtered results
    await act(async () => {
      resolveFirst(makeDownloadsPayload([{ nzo_id: "stale-99", filename: "Stale.Show.mkv" }]));
      await Promise.resolve();
    });
    expect(result.current.queue[0]?.nzo_id).toBe("new-1");
  });

  it("refreshes when SSE emits queue update and isolates mutation errors without losing queue", async () => {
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
    expect(result.current.sseConnected).toBe(true);

    // Trigger SSE refresh
    await act(async () => {
      liveEventsState.onQueueUpdated?.();
    });
    await waitFor(() => expect(result.current.queue[0]?.nzo_id).toBe("job-2"));

    // Failed mutation sets actionError, clears pendingIds, and keeps queue intact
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

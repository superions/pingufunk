import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { generateFakeNzb } from "@/protocol/nzb-release";
import { ENQUEUE_KEY_HEADER } from "@/lib/enqueue-request";

const { prismaMock, downloadMocks, recordActivityMock } = vi.hoisted(() => ({
  prismaMock: {
    download: {
      count: vi.fn(),
      findMany: vi.fn(),
    },
  },
  downloadMocks: {
    addToQueue: vi.fn(),
    changeQueueCategory: vi.fn(),
    deleteHistoryItemsDetailed: vi.fn(),
    deleteQueueItems: vi.fn(),
    getAvailableCategories: vi.fn(),
    getHistory: vi.fn(),
    getQueue: vi.fn(),
    pauseQueueItems: vi.fn(),
    reorderQueueItem: vi.fn(),
    resumeQueueItems: vi.fn(),
    retryDownload: vi.fn(),
    retryFailedDownloads: vi.fn(),
    setDownloadSpeedLimit: vi.fn(),
    setQueuePriority: vi.fn(),
  },
  recordActivityMock: vi.fn(),
}));

vi.mock("@/lib/db", () => ({
  prisma: prismaMock,
}));

vi.mock("@/downloads/download", () => downloadMocks);

vi.mock("@/lib/activity-log", () => ({
  recordActivity: recordActivityMock,
}));

import { GET, POST } from "./route";

function postDownloads(body: unknown, headers: Record<string, string> = {}) {
  return POST(
    new NextRequest("http://localhost:3000/api/downloads", {
      method: "POST",
      headers: {
        Host: "localhost:3000",
        Origin: "http://localhost:3000",
        "Content-Type": "application/json",
        ...headers,
      },
      body: JSON.stringify(body),
    })
  );
}

describe("/api/downloads route contract (P3.5)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.unstubAllEnvs();
    vi.stubEnv("PINGUFUNK_WRITES_ENABLED", "1");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("GET returns queue enriched with priorityValue, lanes, speedlimit, history, historyCounts, categories and writesEnabled (P3.5 + R3.4)", async () => {
    downloadMocks.getQueue.mockResolvedValueOnce({
      slots: [{ nzo_id: "q-1", filename: "Tatort.S2026E01.mkv", status: "Queued" }],
      noofslots: 1,
      speedlimit: "2048",
      speedlimit_abs: String(2048 * 1024),
    });
    downloadMocks.getHistory.mockResolvedValueOnce({
      slots: [{ nzo_id: "h-1", name: "Film.2025.mkv", status: "Completed" }],
      noofslots: 12,
    });
    downloadMocks.getAvailableCategories.mockResolvedValueOnce(["sonarr", "radarr"]);
    prismaMock.download.count.mockResolvedValueOnce(10).mockResolvedValueOnce(2);
    prismaMock.download.findMany.mockResolvedValueOnce([
      {
        id: "q-1",
        priority: 2,
        status: "downloading",
        url: "https://cdn.example.invalid/stream.m3u8",
        mediaExpectations: null,
      },
    ]);

    const res = await GET(
      new NextRequest("http://localhost:3000/api/downloads?queueLimit=10&historyLimit=5")
    );
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const json = await res.json();
    expect(json.queue.slots).toEqual([
      { nzo_id: "q-1", filename: "Tatort.S2026E01.mkv", status: "Queued", priorityValue: 2 },
    ]);
    expect(json.lanes).toEqual({
      mp4: { active: 0, limit: 4 },
      hls: { active: 1, limit: 1 },
      youtube: { active: 0, limit: 1 },
    });
    expect(json.speedlimit).toBe("2048");
    expect(json.speedlimit_abs).toBe(String(2048 * 1024));
    expect(json.history.noofslots).toBe(12);
    expect(json.historyCounts).toEqual({ completed: 10, failed: 2 });
    expect(json.categories).toEqual(["sonarr", "radarr"]);
    expect(json.writesEnabled).toBe(true);
  });

  it("POST enqueue validates NZB, forwards X-Pingufunk-Enqueue-Key idempotency key, and rejects malformed NZB with 400", async () => {
    const validNzb = generateFakeNzb({
      title: "Tatort.S2026E01.720p.WEB.h264-MED",
      url: "https://media.example.invalid/tatort.mp4",
    });
    const idempotencyKey = `11111111-1111-4111-8111-111111111111:${Date.now()}`;
    downloadMocks.addToQueue.mockResolvedValueOnce({ id: "job-100" });

    const okRes = await postDownloads(
      { action: "enqueue", category: "sonarr", nzb: validNzb },
      { [ENQUEUE_KEY_HEADER]: idempotencyKey }
    );
    expect(okRes.status).toBe(200);
    expect(await okRes.json()).toEqual({ status: true, nzo_ids: ["job-100"] });
    expect(downloadMocks.addToQueue).toHaveBeenCalledWith(
      "https://media.example.invalid/tatort.mp4",
      "Tatort.S2026E01.720p.WEB.h264-MED",
      "sonarr",
      undefined,
      idempotencyKey
    );

    const badKeyRes = await postDownloads(
      { action: "enqueue", category: "sonarr", nzb: validNzb },
      { [ENQUEUE_KEY_HEADER]: "malformed-key" }
    );
    expect(badKeyRes.status).toBe(400);

    const invalidRes = await postDownloads({
      action: "enqueue",
      category: "sonarr",
      nzb: "<nzb><broken></nzb>",
    });
    expect(invalidRes.status).toBe(400);
    expect(await invalidRes.json()).toEqual({ status: false, error: "Ungültiger NZB-Inhalt" });
  });

  it("POST retry and delete (queue/history with delFiles false vs true) enforce exact flags and 404 on missing IDs", async () => {
    downloadMocks.retryDownload
      .mockResolvedValueOnce({ id: "retried-1" })
      .mockResolvedValueOnce(null);
    const retryOk = await postDownloads({ action: "retry", id: "hist-1" });
    expect(retryOk.status).toBe(200);
    expect(await retryOk.json()).toEqual({ status: true, nzo_ids: ["retried-1"] });

    const retryMissing = await postDownloads({ action: "retry", id: "unknown-id" });
    expect(retryMissing.status).toBe(404);
    expect(await retryMissing.json()).toEqual({
      status: false,
      error: "Eintrag nicht in der History gefunden",
    });

    // Queue delete defaults delFiles=false and returns 404 when deleted===0
    downloadMocks.deleteQueueItems.mockResolvedValueOnce(1).mockResolvedValueOnce(0);
    const delQueueOk = await postDownloads({ action: "delete", target: "queue", ids: ["q-1"] });
    expect(delQueueOk.status).toBe(200);
    expect(downloadMocks.deleteQueueItems).toHaveBeenLastCalledWith(["q-1"], false);

    const delQueueMissing = await postDownloads({
      action: "delete",
      target: "queue",
      ids: ["q-missing"],
      delFiles: true,
    });
    expect(delQueueMissing.status).toBe(404);
    expect(downloadMocks.deleteQueueItems).toHaveBeenLastCalledWith(["q-missing"], true);

    // History delete propagates delFiles: false vs true and allows bulk filter with 0 matches
    downloadMocks.deleteHistoryItemsDetailed
      .mockResolvedValueOnce({ deleted: 1, skipped: 0 })
      .mockResolvedValueOnce({ deleted: 1, skipped: 0 })
      .mockResolvedValueOnce({ deleted: 0, skipped: 0 })
      .mockResolvedValueOnce({ deleted: 0, skipped: 0 });

    const delHistKeep = await postDownloads({
      action: "delete",
      target: "history",
      ids: ["h-1"],
      delFiles: false,
    });
    expect(delHistKeep.status).toBe(200);
    expect(downloadMocks.deleteHistoryItemsDetailed).toHaveBeenNthCalledWith(1, ["h-1"], false);

    const delHistFiles = await postDownloads({
      action: "delete",
      target: "history",
      ids: ["h-2"],
      delFiles: true,
    });
    expect(delHistFiles.status).toBe(200);
    expect(downloadMocks.deleteHistoryItemsDetailed).toHaveBeenNthCalledWith(2, ["h-2"], true);

    const delHistMissing = await postDownloads({
      action: "delete",
      target: "history",
      ids: ["h-missing"],
    });
    expect(delHistMissing.status).toBe(404);

    const delHistBulkEmpty = await postDownloads({
      action: "delete",
      target: "history",
      ids: "completed",
    });
    expect(delHistBulkEmpty.status).toBe(200);
    expect(await delHistBulkEmpty.json()).toEqual({ status: true, deleted: 0, skipped: 0 });
  });

  it("POST rejects cross-origin CSRF with 403 and blocks writes in maintenance mode with 503", async () => {
    const csrfRes = await postDownloads(
      { action: "pause", ids: "all" },
      { Origin: "https://evil.example" }
    );
    expect(csrfRes.status).toBe(403);
    expect(downloadMocks.pauseQueueItems).not.toHaveBeenCalled();

    vi.stubEnv("PINGUFUNK_WRITES_ENABLED", "0");
    const maintRes = await postDownloads({ action: "pause", ids: "all" });
    expect(maintRes.status).toBe(503);
    expect(await maintRes.json()).toMatchObject({ status: false });
    expect(downloadMocks.pauseQueueItems).not.toHaveBeenCalled();
  });

  it("POST supports reorder, speedlimit, and sizeBytes forwarding on enqueue (R3.4)", async () => {
    downloadMocks.reorderQueueItem.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    const reorderOk = await postDownloads({ action: "reorder", id: "q-2", targetIndex: 0 });
    expect(reorderOk.status).toBe(200);
    expect(downloadMocks.reorderQueueItem).toHaveBeenNthCalledWith(1, "q-2", 0);

    const reorderMissing = await postDownloads({ action: "reorder", id: "q-x", targetId: "q-1" });
    expect(reorderMissing.status).toBe(404);
    expect(downloadMocks.reorderQueueItem).toHaveBeenNthCalledWith(2, "q-x", "q-1");

    downloadMocks.setDownloadSpeedLimit
      .mockResolvedValueOnce({ kbps: 2048, bytesPerSec: 2048 * 1024 })
      .mockResolvedValueOnce(null);
    const speedOk = await postDownloads({ action: "speedlimit", value: "2M" });
    expect(speedOk.status).toBe(200);
    expect(await speedOk.json()).toEqual({
      status: true,
      speedlimit: "2048",
      speedlimit_abs: String(2048 * 1024),
    });

    const speedBad = await postDownloads({ action: "speedlimit", value: "0%" });
    expect(speedBad.status).toBe(400);

    const sizedNzb = generateFakeNzb({
      title: "Tatort.S2026E02.1080p.WEB.h264-MED",
      url: "https://media.example.invalid/tatort-2.mp4",
      sizeBytes: 2_000_000_000,
    });
    downloadMocks.addToQueue.mockResolvedValueOnce({ id: "job-sized" });
    const sizedRes = await postDownloads({ action: "enqueue", category: "sonarr", nzb: sizedNzb });
    expect(sizedRes.status).toBe(200);
    expect(downloadMocks.addToQueue).toHaveBeenLastCalledWith(
      "https://media.example.invalid/tatort-2.mp4",
      "Tatort.S2026E02.1080p.WEB.h264-MED",
      "sonarr",
      undefined,
      undefined,
      { sizeBytes: 2_000_000_000 }
    );
  });
});

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { settingsFlags, sentMap } = vi.hoisted(() => ({
  settingsFlags: new Map<string, boolean>(),
  sentMap: {} as Record<string, number>,
}));

vi.mock("./settings", () => ({
  getBooleanSetting: vi.fn(async (key: string) => settingsFlags.get(key) === true),
  getEnumSetting: vi.fn(async () => "generic"),
  getSetting: vi.fn(async () => null),
}));

vi.mock("./notification-dedup", () => ({
  loadSentNotificationMap: vi.fn(async () => ({ ...sentMap })),
  mergeSentNotificationKeys: vi.fn(async (additions: Record<string, number>) => {
    Object.assign(sentMap, additions);
  }),
}));

import {
  notifyAuthLockout,
  notifyDiskLowSpace,
  notifyDownloadCompleted,
  notifyWorkerAlert,
} from "./notifications";

describe("Operational alert dispatchers opt-in & deduplication (R7.2)", () => {
  beforeEach(() => {
    settingsFlags.clear();
    for (const k of Object.keys(sentMap)) delete sentMap[k];
    process.env.PINGUFUNK_WEBHOOK_URL = "http://192.168.1.50:8080/hook";
    process.env.PINGUFUNK_WEBHOOK_TOKEN = "dispatch-secret-token";
  });

  afterEach(() => {
    delete process.env.PINGUFUNK_WEBHOOK_URL;
    delete process.env.PINGUFUNK_WEBHOOK_TOKEN;
  });

  it("stays silent when opt-in toggles are disabled and delivers once with DB deduplication when enabled", async () => {
    const sentBodies: string[] = [];
    const mockFetch = vi.fn<typeof fetch>(async (_input, init) => {
      sentBodies.push(String(init?.body ?? ""));
      return new Response("ok", { status: 200 });
    });

    const opts = {
      fetchImpl: mockFetch,
      retryDelaysMs: [0, 0, 0] as const,
      nowMs: Date.UTC(2026, 11, 31, 12, 0, 0),
    };

    // Opt-in disabled -> zero deliveries
    expect(
      await notifyDownloadCompleted(
        { title: "Tatort", category: "sonarr", sizeMb: 900, durationSec: 45 },
        opts
      )
    ).toBe(false);
    expect(
      await notifyWorkerAlert(
        { kind: "lease_lost", source: "download-worker", error: "lost" },
        opts
      )
    ).toBe(false);
    expect(
      await notifyDiskLowSpace(
        { mount: "download", freeBytes: 512 * 1024 * 1024, totalBytes: 10e9, thresholdMiB: 2048 },
        opts
      )
    ).toBe(false);
    expect(await notifyAuthLockout({ clientKey: "10.0.0.9", retryAfterSeconds: 60 }, opts)).toBe(
      false
    );
    expect(mockFetch).not.toHaveBeenCalled();

    // Enable all opt-in toggles -> each event delivers cleanly without leaking secrets
    settingsFlags.set("notifications.onDownloadCompleted", true);
    settingsFlags.set("notifications.onWorkerAlert", true);
    settingsFlags.set("notifications.onDiskLow", true);
    settingsFlags.set("notifications.onAuthLockout", true);

    expect(
      await notifyDownloadCompleted(
        { title: "Tatort", category: "sonarr", sizeMb: 900, durationSec: 45 },
        opts
      )
    ).toBe(true);
    expect(
      await notifyWorkerAlert(
        {
          kind: "youtube_refresh_failed",
          source: "youtube",
          error: "HTTP 503 on https://secret:pass@yt.local/feed",
        },
        opts
      )
    ).toBe(true);
    // Duplicate same-day worker alert is deduplicated!
    expect(
      await notifyWorkerAlert(
        { kind: "youtube_refresh_failed", source: "youtube", error: "again" },
        opts
      )
    ).toBe(false);

    expect(
      await notifyDiskLowSpace(
        { mount: "download", freeBytes: 512 * 1024 * 1024, totalBytes: 10e9, thresholdMiB: 2048 },
        opts
      )
    ).toBe(true);
    // Duplicate same-day disk alert is deduplicated!
    expect(
      await notifyDiskLowSpace(
        { mount: "download", freeBytes: 400 * 1024 * 1024, totalBytes: 10e9, thresholdMiB: 2048 },
        opts
      )
    ).toBe(false);

    expect(await notifyAuthLockout({ clientKey: "10.0.0.9", retryAfterSeconds: 60 }, opts)).toBe(
      true
    );
    // Duplicate same-hour auth lockout alert is deduplicated!
    expect(await notifyAuthLockout({ clientKey: "10.0.0.9", retryAfterSeconds: 60 }, opts)).toBe(
      false
    );

    expect(mockFetch).toHaveBeenCalledTimes(4);
    for (const body of sentBodies) {
      expect(body).not.toContain("dispatch-secret-token");
      expect(body).not.toContain("secret:pass");
    }
    const events = sentBodies.map((b) => (JSON.parse(b) as { event: string }).event);
    expect(events).toEqual([
      "download.completed",
      "youtube.refreshFailed",
      "disk.lowSpace",
      "auth.lockout",
    ]);
  });
});

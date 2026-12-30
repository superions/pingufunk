import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { InvalidDownloadInputError } from "@/lib/download-paths";
import { ENQUEUE_KEY_HEADER } from "@/lib/enqueue-key";
import { encodeReleaseToken, generateFakeNzb, parseNzbContent } from "@/protocol/nzb-release";
import { createUiNzbDownloads } from "@/protocol/ui-nzb";
import {
  isMutatingSabGet,
  parseSabHistoryIdList,
  parseSabIdList,
  resolveInternalAddUrl,
} from "./sab-request-parsers";

const {
  addToQueueMock,
  pauseQueueForMinutesMock,
  reorderQueueItemMock,
  deleteHistoryItemsMock,
  setDownloadSpeedLimitMock,
} = vi.hoisted(() => ({
  addToQueueMock: vi.fn(async () => ({ id: "sab-job-1" })),
  pauseQueueForMinutesMock: vi.fn(async () => undefined),
  reorderQueueItemMock: vi.fn(async () => true),
  deleteHistoryItemsMock: vi.fn(async () => 1),
  setDownloadSpeedLimitMock: vi.fn(async () => ({ kbps: 5120, bytesPerSec: 5120 * 1024 })),
}));

vi.mock("@/lib/settings", () => ({
  getSetting: vi.fn(async () => null),
  getCredentialSetting: vi.fn(async () => null),
}));

vi.mock("@/downloads/download", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/downloads/download")>();
  return {
    ...actual,
    addToQueue: addToQueueMock,
    pauseQueueForMinutes: pauseQueueForMinutesMock,
    reorderQueueItem: reorderQueueItemMock,
    deleteHistoryItems: deleteHistoryItemsMock,
    setDownloadSpeedLimit: setDownloadSpeedLimitMock,
  };
});

import { GET, POST } from "./sab-api";

describe("protocol/sab-request-parsers & sab-api contracts", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv("PINGUFUNK_WRITES_ENABLED", "1");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("resolveInternalAddUrl enforces same-origin / PINGUFUNK_PUBLIC_URL subpath and rejects SSRF, userinfo, unsigned/tampered tokens, and foreign paths", () => {
    const signingKey = Buffer.alloc(32, 0x33);
    const otherKey = Buffer.alloc(32, 0x44);
    const token = encodeReleaseToken(
      {
        title: "Tatort.S01E01.1080p.WEB.h264-MED",
        url: "https://cdn.ardmediathek.de/video/tatort.mp4",
      },
      signingKey
    );
    const wrongKeyToken = encodeReleaseToken(
      {
        title: "Tatort.S01E01.1080p.WEB.h264-MED",
        url: "https://cdn.ardmediathek.de/video/tatort.mp4",
      },
      otherKey
    );
    const req = new NextRequest("http://localhost:3000/api?mode=addurl");

    // Accepts same-origin /api/newznab, /api/newznab/api, and signed fake_nzb_download
    const resolved = resolveInternalAddUrl(
      `http://localhost:3000/api/newznab?t=get&id=${token}&apikey=ignored`,
      req,
      signingKey
    );
    expect(resolved.title).toBe("Tatort.S01E01.1080p.WEB.h264-MED");
    expect(resolved.url).toBe("https://cdn.ardmediathek.de/video/tatort.mp4");

    const resolvedAlias = resolveInternalAddUrl(
      `http://localhost:3000/api/newznab/api?t=get&id=${token}`,
      req,
      signingKey
    );
    expect(resolvedAlias.title).toBe(resolved.title);

    const resolvedLegacy = resolveInternalAddUrl(
      `http://localhost:3000/api/newznab/fake_nzb_download?id=${token}`,
      req,
      signingKey
    );
    expect(resolvedLegacy.title).toBe(resolved.title);

    // Accepts PINGUFUNK_PUBLIC_URL with subpath, rejects outside that subpath
    vi.stubEnv("PINGUFUNK_PUBLIC_URL", "https://media.example.org/pingufunk");
    const resolvedPublic = resolveInternalAddUrl(
      `https://media.example.org/pingufunk/api/newznab?t=get&id=${token}`,
      req,
      signingKey
    );
    expect(resolvedPublic.title).toBe(resolved.title);
    expect(() =>
      resolveInternalAddUrl(
        `https://media.example.org/other/api/newznab?t=get&id=${token}`,
        req,
        signingKey
      )
    ).toThrow(InvalidDownloadInputError);

    // Accepts internal container origins on same request port or Pingufunk listen port (6767),
    // while still rejecting mismatched local ports (e.g. Sonarr :8989) and external hosts.
    const resolvedContainerService = resolveInternalAddUrl(
      `http://pingufunk:6767/api/newznab?t=get&id=${token}`,
      req,
      signingKey
    );
    expect(resolvedContainerService.title).toBe(resolved.title);

    const resolvedPrivateBridge = resolveInternalAddUrl(
      `http://172.18.0.5:6767/api/newznab?t=get&id=${token}`,
      req,
      signingKey
    );
    expect(resolvedPrivateBridge.title).toBe(resolved.title);

    expect(() =>
      resolveInternalAddUrl(`http://127.0.0.1:8989/api/newznab?t=get&id=${token}`, req, signingKey)
    ).toThrow(InvalidDownloadInputError);
    expect(() =>
      resolveInternalAddUrl(
        `http://169.254.169.254:6767/api/newznab?t=get&id=${token}`,
        req,
        signingKey
      )
    ).toThrow(InvalidDownloadInputError);

    // Rejects SSRF external host, userinfo, non-HTTP schemes, non-get paths, wrong-key/tampered tokens, and unsigned legacy params
    const legacyUnsignedUrl =
      "http://localhost:3000/api/newznab/fake_nzb_download?" +
      new URLSearchParams({
        encodedUrl: Buffer.from("https://cdn.ardmediathek.de/video/tatort.mp4").toString("base64"),
        encodedTitle: Buffer.from("Tatort.S01E01").toString("base64"),
      }).toString();
    const rejectedUrls = [
      `https://attacker.example/api/newznab?t=get&id=${token}`,
      `http://user:pass@localhost:3000/api/newznab?t=get&id=${token}`,
      `file:///etc/passwd`,
      `http://localhost:3000/api/settings?t=get&id=${token}`,
      `http://localhost:3000/api/newznab?t=tvsearch&id=${token}`,
      `http://localhost:3000/api/newznab?t=get&id=${wrongKeyToken}`,
      `http://localhost:3000/api/newznab?t=get&id=!!!bad!!!`,
      legacyUnsignedUrl,
      "not a url",
    ];
    for (const url of rejectedUrls) {
      expect(() => resolveInternalAddUrl(url, req, signingKey)).toThrow(InvalidDownloadInputError);
    }
  });

  it("parseSabIdList and parseSabHistoryIdList support keywords and reject malformed lists (R3.4)", () => {
    expect(parseSabIdList(null)).toBeNull();
    expect(parseSabIdList("   ")).toBeNull();
    expect(parseSabIdList("all")).toBe("all");
    expect(parseSabIdList("id-1, id-2, id-1, id_3")).toEqual(["id-1", "id-2", "id_3"]);
    expect(parseSabHistoryIdList("all")).toBe("all");
    expect(parseSabHistoryIdList("completed")).toBe("completed");
    expect(parseSabHistoryIdList("failed")).toBe("failed");
    expect(parseSabHistoryIdList("h-1,h-2")).toEqual(["h-1", "h-2"]);

    const overLimit = Array.from({ length: 101 }, (_, idx) => `id_${idx}`).join(",");
    expect(() => parseSabIdList(overLimit)).toThrow(InvalidDownloadInputError);
    expect(() => parseSabIdList("valid,../escape")).toThrow(InvalidDownloadInputError);
    expect(() => parseSabIdList("valid,bad/id")).toThrow(InvalidDownloadInputError);
  });

  it("classifies mutating SAB GET modes accurately", () => {
    expect(isMutatingSabGet("pause", null)).toBe(true);
    expect(isMutatingSabGet("resume", null)).toBe(true);
    expect(isMutatingSabGet("addurl", "https://example")).toBe(true);
    expect(isMutatingSabGet("config", "set_speedlimit")).toBe(true);
    expect(isMutatingSabGet("switch", null)).toBe(true);
    expect(isMutatingSabGet("warnings", "clear")).toBe(true);
    expect(isMutatingSabGet("queue", "delete")).toBe(true);
    expect(isMutatingSabGet("history", "retry")).toBe(true);

    expect(isMutatingSabGet("version", null)).toBe(false);
    expect(isMutatingSabGet("get_config", null)).toBe(false);
    expect(isMutatingSabGet("warnings", null)).toBe(false);
    expect(isMutatingSabGet("queue", null)).toBe(false);
    expect(isMutatingSabGet("history", null)).toBe(false);
  });

  it("serves mode=version publicly with no-store, blocks cross-origin CSRF (403), and enforces maintenance mode (503)", async () => {
    const versionRes = await GET(new NextRequest("http://localhost:3000/api?mode=version"));
    expect(versionRes.status).toBe(200);
    expect(versionRes.headers.get("cache-control")).toBe("no-store");
    expect(await versionRes.json()).toEqual({ version: "4.3.3" });

    const csrfGetRes = await GET(
      new NextRequest("http://localhost:3000/api?mode=pause", {
        headers: { origin: "https://evil.example", host: "localhost:3000" },
      })
    );
    expect(csrfGetRes.status).toBe(403);

    const csrfPostRes = await POST(
      new NextRequest("http://localhost:3000/api?mode=addfile", {
        method: "POST",
        headers: { origin: "https://evil.example", host: "localhost:3000" },
      })
    );
    expect(csrfPostRes.status).toBe(403);

    vi.stubEnv("PINGUFUNK_WRITES_ENABLED", "0");
    const maintPostRes = await POST(
      new NextRequest("http://localhost:3000/api?mode=addfile", { method: "POST" })
    );
    expect(maintPostRes.status).toBe(503);
  });

  it("forwards priority, paused, sizeBytes, deduplicateSab, enqueue key and mediaExpectations cleanly to addToQueue (P4.2 + R3.4)", async () => {
    const expectations = {
      schema: "job_spec_v1" as const,
      transport: "mp4" as const,
      audioLanguage: "de" as const,
    };
    const nzb = generateFakeNzb({
      title: "Tatort.S2026E01.1080p.WEB.h264-MED",
      url: "https://cdn.ardmediathek.de/video/tatort.mp4",
      mediaExpectations: expectations,
      sizeBytes: 1_500_000_000,
    });
    expect(nzb).toContain('<meta type="pingufunk-size">1500000000</meta>');
    expect(nzb).toContain('<segment bytes="1500000000"');
    expect(parseNzbContent(nzb)?.sizeBytes).toBe(1_500_000_000);

    // UI NZB builder also embeds realistic estimated sizeBytes into generated NZBs
    const uiDownloads = createUiNzbDownloads({
      channel: "ARD",
      topic: "Tatort",
      title: "Folge 1",
      description: "",
      filmlisteTimestamp: 1_700_000_000,
      duration: 5400,
      size: 900_000_000,
      url_website: "https://example.invalid/tatort",
      url_video: "https://cdn.ardmediathek.de/video/tatort-720.mp4",
      url_video_hd: "https://cdn.ardmediathek.de/video/tatort-1080.mp4",
      url_video_low: "",
      sourceVideoDimensions: [
        { url: "https://cdn.ardmediathek.de/video/tatort-1080.mp4", width: 1920, height: 1080 },
      ],
    });
    expect(parseNzbContent(uiDownloads.hd!)?.sizeBytes).toBe(Math.floor(900_000_000 * 1.6));

    const enqueueKey = `22222222-2222-4222-8222-222222222222:${Date.now()}`;

    const highPriRes = await POST(
      new NextRequest("http://localhost:3000/api?mode=addfile&cat=sonarr&priority=1", {
        method: "POST",
        headers: {
          Host: "localhost:3000",
          Origin: "http://localhost:3000",
          [ENQUEUE_KEY_HEADER]: enqueueKey,
        },
        body: nzb,
      })
    );
    expect(highPriRes.status).toBe(200);
    expect(addToQueueMock).toHaveBeenLastCalledWith(
      "https://cdn.ardmediathek.de/video/tatort.mp4",
      "Tatort.S2026E01.1080p.WEB.h264-MED",
      "sonarr",
      expectations,
      enqueueKey,
      { priority: 1, paused: false, sizeBytes: 1_500_000_000, deduplicateSab: true }
    );

    const pausedRes = await POST(
      new NextRequest("http://localhost:3000/api?mode=addfile&cat=sonarr&priority=-2", {
        method: "POST",
        headers: { Host: "localhost:3000", Origin: "http://localhost:3000" },
        body: nzb,
      })
    );
    expect(pausedRes.status).toBe(200);
    expect(addToQueueMock).toHaveBeenLastCalledWith(
      "https://cdn.ardmediathek.de/video/tatort.mp4",
      "Tatort.S2026E01.1080p.WEB.h264-MED",
      "sonarr",
      expectations,
      undefined,
      { priority: 0, paused: true, sizeBytes: 1_500_000_000, deduplicateSab: true }
    );
  });

  it("supports mode=switch, mode=config&name=set_pause, mode=warnings, and POST history/queue mutations (R3.4)", async () => {
    const switchRes = await POST(
      new NextRequest("http://localhost:3000/api", {
        method: "POST",
        headers: {
          Host: "localhost:3000",
          Origin: "http://localhost:3000",
          "Content-Type": "application/x-www-form-urlencoded",
        },
        body: new URLSearchParams({ mode: "switch", value: "job-a", value2: "0" }).toString(),
      })
    );
    expect(switchRes.status).toBe(200);
    expect(reorderQueueItemMock).toHaveBeenCalledWith("job-a", "0");

    const setPauseOk = await GET(
      new NextRequest("http://localhost:3000/api?mode=config&name=set_pause&value=15")
    );
    expect(setPauseOk.status).toBe(200);
    expect(pauseQueueForMinutesMock).toHaveBeenCalledWith(15);

    const setPauseBad = await GET(
      new NextRequest("http://localhost:3000/api?mode=config&name=set_pause&value=9999")
    );
    expect(setPauseBad.status).toBe(400);

    const postHistDel = await POST(
      new NextRequest("http://localhost:3000/api", {
        method: "POST",
        headers: {
          Host: "localhost:3000",
          Origin: "http://localhost:3000",
          "Content-Type": "application/x-www-form-urlencoded",
        },
        body: new URLSearchParams({
          mode: "history",
          name: "delete",
          value: "failed",
          del_files: "1",
        }).toString(),
      })
    );
    expect(postHistDel.status).toBe(200);
    expect(deleteHistoryItemsMock).toHaveBeenCalledWith("failed", true);

    const warningsRes = await GET(new NextRequest("http://localhost:3000/api?mode=warnings"));
    expect(warningsRes.status).toBe(200);
    expect(await warningsRes.json()).toEqual({ warnings: expect.any(Array) });
  });
});

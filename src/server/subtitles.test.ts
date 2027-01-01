import * as fs from "node:fs/promises";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { getStoredEnrichmentMock, findSubtitleUrlMock, resolveStreamingProxyUrlMock } = vi.hoisted(
  () => ({
    getStoredEnrichmentMock: vi.fn(),
    findSubtitleUrlMock: vi.fn(),
    resolveStreamingProxyUrlMock: vi.fn(async (): Promise<string | null> => null),
  })
);

vi.mock("@/sources/enrichment-store", () => ({
  getStoredEnrichment: getStoredEnrichmentMock,
}));

vi.mock("@/catalogue/store", () => ({
  getCatalogueStore: () => ({
    findSubtitleUrlByVideoUrl: findSubtitleUrlMock,
  }),
}));

vi.mock("@/lib/proxy-routing", () => ({
  inferProxyScopeForUrl: () => "default",
  proxyScopeForSourceModule: () => undefined,
  resolveStreamingProxyUrl: resolveStreamingProxyUrlMock,
}));

import { stageSubtitlesForDownload } from "./subtitles";

const cleanupDirs: string[] = [];
const cleanupServers: http.Server[] = [];

async function startServer(handler: http.RequestListener): Promise<string> {
  const server = http.createServer(handler);
  cleanupServers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("Failed to bind server");
  return `http://127.0.0.1:${addr.port}`;
}

beforeEach(() => {
  vi.clearAllMocks();
  getStoredEnrichmentMock.mockResolvedValue(null);
  findSubtitleUrlMock.mockResolvedValue(null);
  resolveStreamingProxyUrlMock.mockResolvedValue(null);
});

afterEach(async () => {
  await Promise.all(
    cleanupServers.splice(0).map(
      (server) =>
        new Promise<void>((resolve) => {
          server.closeAllConnections();
          server.close(() => resolve());
        })
    )
  );
  await Promise.all(
    cleanupDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true }))
  );
});

describe("stageSubtitlesForDownload HLS .m3u8 & fresh directTracks", () => {
  it("downloads and merges multi-segment HLS WebVTT playlists (.m3u8) into a clean SRT file", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "pf-sub-hls-"));
    cleanupDirs.push(dir);
    const baseUrl = await startServer((req, res) => {
      if (req.url === "/sub-fr.m3u8") {
        res.writeHead(200, { "Content-Type": "application/vnd.apple.mpegurl" });
        res.end(
          [
            "#EXTM3U",
            "#EXT-X-TARGETDURATION:6",
            "#EXTINF:6,",
            "seg0.vtt",
            "#EXTINF:6,",
            "seg1.vtt",
            "#EXT-X-ENDLIST",
          ].join("\n")
        );
        return;
      }
      if (req.url === "/seg0.vtt") {
        res.writeHead(200, { "Content-Type": "text/vtt" });
        res.end(
          "WEBVTT\n\n00:00:01.000 --> 00:00:04.000\nBonjour\n\n00:00:04.000 --> 00:00:07.000\nOverlap\n"
        );
        return;
      }
      if (req.url === "/seg1.vtt") {
        res.writeHead(200, { "Content-Type": "text/vtt" });
        res.end(
          "WEBVTT\n\n00:00:04.000 --> 00:00:07.000\nOverlap\n\n00:00:07.500 --> 00:00:09.000\nAu revoir\n"
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });

    getStoredEnrichmentMock.mockResolvedValue({
      extraJson: JSON.stringify({
        subtitleTracks: [
          {
            url: `${baseUrl}/sub-fr.m3u8`,
            language: "fra",
            format: "hls",
            label: "Français",
          },
        ],
      }),
    });

    const staged = await stageSubtitlesForDownload(
      "https://cdn.arte.tv/master.m3u8",
      dir,
      "Arte.Film"
    );

    expect(staged).toHaveLength(1);
    expect(staged[0]).toMatchObject({ language: "fra", label: "Français" });
    const srt = await fs.readFile(staged[0].path, "utf8");
    expect(srt).toBe(
      [
        "1",
        "00:00:01,000 --> 00:00:04,000",
        "Bonjour",
        "",
        "2",
        "00:00:04,000 --> 00:00:07,000",
        "Overlap",
        "",
        "3",
        "00:00:07,500 --> 00:00:09,000",
        "Au revoir",
        "",
      ].join("\n")
    );
  });

  it("rejects encrypted/master HLS playlists, deduplicates fresh directTracks against live DB tracks, and fails closed on invalid proxy", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "pf-sub-direct-"));
    cleanupDirs.push(dir);
    let staleDbHits = 0;
    const baseUrl = await startServer((req, res) => {
      if (req.url === "/encrypted.m3u8") {
        res.writeHead(200);
        res.end(
          '#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI="https://example.invalid/k"\n#EXTINF:6,\nseg0.vtt\n'
        );
        return;
      }
      if (req.url === "/master.m3u8") {
        res.writeHead(200);
        res.end("#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1000\nchild.m3u8\n");
        return;
      }
      if (req.url === "/fresh-yt.vtt") {
        res.writeHead(200, { "Content-Type": "text/vtt" });
        res.end("WEBVTT\n\n00:00:02.000 --> 00:00:05.000\nFrischer YouTube-Untertitel\n");
        return;
      }
      if (req.url === "/stale-db.vtt") {
        staleDbHits++;
        // Even if the stale DB track still returns 200, semantic dedupe must prevent duplicate tracks!
        res.writeHead(200, { "Content-Type": "text/vtt" });
        res.end("WEBVTT\n\n00:00:02.000 --> 00:00:05.000\nAlter Duplikat-Untertitel\n");
        return;
      }
      res.writeHead(404);
      res.end();
    });

    getStoredEnrichmentMock.mockResolvedValue({
      extraJson: JSON.stringify({
        subtitleTracks: [
          { url: `${baseUrl}/encrypted.m3u8`, language: "fra", format: "hls" },
          { url: `${baseUrl}/master.m3u8`, language: "eng", format: "hls" },
          { url: `${baseUrl}/stale-db.vtt`, language: "deu", format: "vtt" },
        ],
      }),
    });

    const staged = await stageSubtitlesForDownload(
      "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
      dir,
      "Yt.Video",
      undefined,
      undefined,
      [
        {
          url: `${baseUrl}/fresh-yt.vtt`,
          language: "deu",
          format: "vtt",
          label: "Deutsch",
        },
      ]
    );

    expect(staged).toHaveLength(1);
    expect(staleDbHits).toBe(0);
    expect(staged[0]).toMatchObject({ language: "deu", label: "Deutsch" });
    expect(await fs.readFile(staged[0].path, "utf8")).toContain("Frischer YouTube-Untertitel");

    // Misconfigured proxy fails closed (returns [] without direct unproxied fetches).
    resolveStreamingProxyUrlMock.mockRejectedValueOnce(
      new Error("Unsupported proxy configuration")
    );
    const skipped = await stageSubtitlesForDownload(
      "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
      dir,
      "Yt.BrokenProxy",
      undefined,
      undefined,
      [{ url: `${baseUrl}/fresh-yt.vtt`, language: "deu", format: "vtt" }]
    );
    expect(skipped).toEqual([]);
  });
});

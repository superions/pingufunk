import * as fs from "node:fs/promises";
import * as http from "node:http";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  fetchHlsWebVttAsSrt,
  mergeStitchedSubtitleCues,
  parseXTimestampMapOffsetMs,
} from "./hls-subtitles";

const { getStoredEnrichmentMock } = vi.hoisted(() => ({
  getStoredEnrichmentMock: vi.fn(async () => null),
}));

vi.mock("@/sources/enrichment-store", () => ({
  getStoredEnrichment: getStoredEnrichmentMock,
}));

vi.mock("@/catalogue/store", () => ({
  getCatalogueStore: () => ({
    findSubtitleUrlByVideoUrl: async () => null,
  }),
}));

import { stageSubtitlesForDownload } from "./subtitles";

const servers: http.Server[] = [];
const dirs: string[] = [];

async function startServer(handler: http.RequestListener): Promise<string> {
  const server = http.createServer(handler);
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address() as { port: number };
  return `http://127.0.0.1:${address.port}`;
}

afterEach(async () => {
  vi.unstubAllEnvs();
  await Promise.all(
    servers.splice(0).map(
      (server) =>
        new Promise<void>((resolve) => {
          server.closeAllConnections();
          server.close(() => resolve());
        })
    )
  );
  await Promise.all(dirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

describe("HLS .m3u8 WebVTT subtitle stitcher & fresh subtitle staging (R4.4b)", () => {
  it("parses RFC-8216 X-TIMESTAMP-MAP offsets and merges overlapping boundary cues", () => {
    expect(
      parseXTimestampMapOffsetMs("WEBVTT\nX-TIMESTAMP-MAP=LOCAL:00:00:00.000,MPEGTS:540000\n")
    ).toBe(6000);
    expect(
      parseXTimestampMapOffsetMs("WEBVTT\nX-TIMESTAMP-MAP=MPEGTS:900000,LOCAL:00:00:10.000\n")
    ).toBe(0);
    const merged = mergeStitchedSubtitleCues([
      { startMs: 4000, endMs: 6000, text: "Grenzzeile" },
      { startMs: 6000, endMs: 8500, text: "Grenzzeile" },
      { startMs: 9000, endMs: 11000, text: "Nächste Zeile" },
    ]);
    expect(merged).toEqual([
      { startMs: 4000, endMs: 8500, text: "Grenzzeile" },
      { startMs: 9000, endMs: 11000, text: "Nächste Zeile" },
    ]);
  });

  it("stitches segmented .m3u8 WebVTT playlists with X-TIMESTAMP-MAP, redirect, and 1 transient retry", async () => {
    let seg2Attempts = 0;
    const base = await startServer((req, res) => {
      if (req.url === "/subs-redirect.m3u8") {
        res.writeHead(302, { Location: "/subs/de.m3u8" });
        res.end();
        return;
      }
      if (req.url === "/subs/de.m3u8") {
        res.writeHead(200, { "Content-Type": "application/vnd.apple.mpegurl" });
        res.end(
          [
            "#EXTM3U",
            "#EXT-X-TARGETDURATION:6",
            "#EXTINF:6.0,",
            "seg1.vtt",
            "#EXTINF:6.0,",
            "seg2.vtt",
            "#EXT-X-ENDLIST",
          ].join("\n")
        );
        return;
      }
      if (req.url === "/subs/seg1.vtt") {
        res.writeHead(200, { "Content-Type": "text/vtt" });
        res.end(
          [
            "WEBVTT",
            "X-TIMESTAMP-MAP=LOCAL:00:00:00.000,MPEGTS:0",
            "",
            "00:00:01.000 --> 00:00:03.000",
            "<i>Bonjour</i>",
            "",
            "00:00:05.000 --> 00:00:06.000",
            "Überlappende Zeile",
            "",
          ].join("\n")
        );
        return;
      }
      if (req.url === "/subs/seg2.vtt") {
        seg2Attempts++;
        if (seg2Attempts === 1) {
          res.writeHead(503);
          res.end("Transient error");
          return;
        }
        res.writeHead(200, { "Content-Type": "text/vtt" });
        res.end(
          [
            "WEBVTT",
            "X-TIMESTAMP-MAP=MPEGTS:540000,LOCAL:00:00:00.000",
            "",
            "00:00:00.000 --> 00:00:02.000",
            "Überlappende Zeile",
            "",
            "00:00:02.500 --> 00:00:04.500",
            "Ende",
            "",
          ].join("\n")
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });

    const srt = await fetchHlsWebVttAsSrt(`${base}/subs-redirect.m3u8`);
    expect(seg2Attempts).toBe(2);
    expect(srt).toBe(
      [
        "1",
        "00:00:01,000 --> 00:00:03,000",
        "<i>Bonjour</i>",
        "",
        "2",
        "00:00:05,000 --> 00:00:08,000",
        "Überlappende Zeile",
        "",
        "3",
        "00:00:08,500 --> 00:00:10,500",
        "Ende",
        "",
      ].join("\n")
    );
  });

  it("blocks SSRF private/file:// segment URIs inside HLS subtitle playlists fail-closed", async () => {
    const base = await startServer((_req, res) => {
      res.writeHead(200, { "Content-Type": "application/vnd.apple.mpegurl" });
      res.end("#EXTM3U\n#EXTINF:6.0,\nfile:///etc/passwd\n#EXT-X-ENDLIST\n");
    });
    await expect(fetchHlsWebVttAsSrt(`${base}/evil.m3u8`)).rejects.toThrow(/Unsafe HLS/);
  });

  it("uses fresh TransferResult.subtitleTracks (e.g. YouTube/HLS) even when stored enrichment cache is empty", async () => {
    const dir = await fs.mkdtemp(path.join(tmpdir(), "pingufunk-fresh-subs-"));
    dirs.push(dir);
    const base = await startServer((req, res) => {
      if (req.url === "/fresh-yt.vtt") {
        res.writeHead(200, { "Content-Type": "text/vtt" });
        res.end("WEBVTT\n\n00:00:01.000 --> 00:00:03.000\nFrischer YouTube Untertitel\n");
        return;
      }
      res.writeHead(404);
      res.end();
    });

    getStoredEnrichmentMock.mockResolvedValueOnce(null);
    const staged = await stageSubtitlesForDownload(
      "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
      dir,
      "Show.S01E01",
      undefined,
      null,
      [{ url: `${base}/fresh-yt.vtt`, language: "de", format: "vtt", label: "Deutsch" }]
    );
    expect(staged).toHaveLength(1);
    expect(staged[0]?.language).toBe("deu");
    const content = await fs.readFile(staged[0]!.path, "utf8");
    expect(content).toContain("Frischer YouTube Untertitel");
  });
});

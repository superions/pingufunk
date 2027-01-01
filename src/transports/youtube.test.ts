import { afterEach, describe, expect, it, vi } from "vitest";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { SourceDownloadError } from "@/lib/download-failure";
import type { YoutubeSourceReference } from "@/lib/youtube-source";
import {
  releaseDiskSpace,
  reserveDiskSpace,
  setStatfsImplementationForTests,
} from "@/server/disk-space";

const { resolveYoutubeMediaMock, mergeVideoAudioMock, resolveStreamingProxyUrlMock } = vi.hoisted(
  () => ({
    resolveYoutubeMediaMock: vi.fn(),
    mergeVideoAudioMock: vi.fn(),
    resolveStreamingProxyUrlMock: vi.fn(async (): Promise<string | null> => null),
  })
);

vi.mock("@/sources/registry", () => ({
  resolveYoutubeMedia: resolveYoutubeMediaMock,
}));

vi.mock("@/lib/proxy-routing", () => ({
  resolveStreamingProxyUrl: resolveStreamingProxyUrlMock,
}));

vi.mock("./ffmpeg", () => ({
  getFfmpegPath: () => process.execPath,
  mergeVideoAudio: mergeVideoAudioMock,
}));

import { youtubeDownloadAdapter } from "./youtube";

const cleanupDirs: string[] = [];
const cleanupServers: Array<() => Promise<void>> = [];

const VALID_YOUTUBE_SOURCE: YoutubeSourceReference = {
  version: 1,
  family: "youtube",
  videoId: "dQw4w9WgXcQ",
  channelId: "UC1234567890123456789012",
  mappingRevision: "a".repeat(64),
  programme: { kind: "movie", targetId: 1 },
  originalTitle: "YouTube Test Film",
  selection: {
    videoFormat: "137",
    audioFormat: "140",
    audioTrack: "de",
    language: "de",
    width: 1920,
    height: 1080,
    duration: 3600,
    vcodec: "h264",
    acodec: "aac",
  },
};

function serveRangePayload(req: IncomingMessage, res: ServerResponse, payload: Buffer): void {
  const match = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range ?? "");
  const start = match ? Number(match[1]) : 0;
  const end =
    match && match[2] ? Math.min(Number(match[2]), payload.length - 1) : payload.length - 1;
  const slice = payload.subarray(start, end + 1);
  res.writeHead(206, {
    "Content-Range": `bytes ${start}-${end}/${payload.length}`,
    "Content-Length": String(slice.length),
  });
  res.end(slice);
}

async function startServer(
  handler: (req: IncomingMessage, res: ServerResponse) => void
): Promise<string> {
  const server = createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("Failed to bind test HTTP server");
  cleanupServers.push(
    () =>
      new Promise<void>((resolve, reject) => {
        server.closeAllConnections();
        server.close((err) => (err ? reject(err) : resolve()));
      })
  );
  return `http://127.0.0.1:${addr.port}`;
}

afterEach(async () => {
  vi.clearAllMocks();
  setStatfsImplementationForTests(null);
  while (cleanupServers.length > 0) {
    await cleanupServers.pop()!();
  }
  await Promise.all(
    cleanupDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true }))
  );
});

describe("youtubeDownloadAdapter dual-stream disk-space reservation math", () => {
  it("reserves only remaining audio bytes on Stream 2 (no double-counting of written video) and still fails closed when free space runs out", async () => {
    const dir = await fs.mkdtemp(path.join(tmpdir(), "pingufunk-yt-disk-"));
    cleanupDirs.push(dir);
    const MiB = 1024 * 1024;
    const videoPayload = Buffer.alloc(64 * 1024, 0x11);
    const audioPayload = Buffer.alloc(16 * 1024, 0x22);

    // Simulate realistic free space: starts at 3000 MiB, drops by 2000 MiB after Stream 0 writes.
    let freeMiB = 3000;
    const observedReservations: number[] = [];
    setStatfsImplementationForTests(async () => ({ bavail: freeMiB, bsize: MiB }));

    const baseUrl = await startServer((req, res) => {
      if (req.url === "/video") {
        serveRangePayload(req, res, videoPayload);
        return;
      }
      if (req.url === "/audio") {
        // Stream 0 has finished writing 2000 MiB to disk before Stream 1 starts.
        freeMiB = 1000;
        serveRangePayload(req, res, audioPayload);
        return;
      }
      res.writeHead(404);
      res.end();
    });

    resolveYoutubeMediaMock.mockResolvedValue({
      videoUrl: `${baseUrl}/video`,
      audioUrl: `${baseUrl}/audio`,
      size: 0,
      selection: VALID_YOUTUBE_SOURCE.selection,
    });
    mergeVideoAudioMock.mockImplementation(async (_v: string, _a: string, out: string) => {
      await fs.writeFile(out, "muxed");
      return { success: true, outputPath: out };
    });

    const scaleBytes = (bytes: number) =>
      bytes === videoPayload.length
        ? 2000 * MiB
        : bytes === audioPayload.length
          ? 100 * MiB
          : bytes;

    const jobId = "yt-job-1";
    let result: Awaited<ReturnType<typeof youtubeDownloadAdapter.transfer>>;
    try {
      result = await youtubeDownloadAdapter.transfer(VALID_YOUTUBE_SOURCE, {
        stagingDirectory: dir,
        filename: "YouTube.Test",
        getContainer: async () => "mkv",
        expectations: null,
        signal: new AbortController().signal,
        onProgress: vi.fn(async () => undefined),
        reserveDiskSpace: async (bytes) => {
          const scaled = scaleBytes(bytes);
          observedReservations.push(scaled / MiB);
          await reserveDiskSpace(jobId, [dir], scaled);
        },
      });
    } finally {
      releaseDiskSpace(jobId);
    }

    // Stream 0 reserved 2000 MiB (needed 2400 + 512 = 2912 <= 3000);
    // Stream 1 reserved ONLY 100 MiB (needed 120 + 512 = 632 <= 1000) instead of 2100 MiB (3032 > 1000)!
    expect(result.extension).toBe(".mkv");
    expect(observedReservations).toEqual([2000, 100]);

    // Drop remaining free space after Stream 0 to 600 MiB (< 120 + 512 = 632 MiB): Stream 1 must fail closed!
    freeMiB = 3000;
    const tightDir = await fs.mkdtemp(path.join(tmpdir(), "pingufunk-yt-tight-"));
    cleanupDirs.push(tightDir);
    const tightUrl = await startServer((req, res) => {
      if (req.url === "/video") {
        serveRangePayload(req, res, videoPayload);
        return;
      }
      freeMiB = 600;
      serveRangePayload(req, res, audioPayload);
    });
    resolveYoutubeMediaMock.mockResolvedValueOnce({
      videoUrl: `${tightUrl}/video`,
      audioUrl: `${tightUrl}/audio`,
      size: 0,
      selection: VALID_YOUTUBE_SOURCE.selection,
    });
    const tightJobId = "yt-job-2";
    try {
      await expect(
        youtubeDownloadAdapter.transfer(VALID_YOUTUBE_SOURCE, {
          stagingDirectory: tightDir,
          filename: "YouTube.Tight",
          getContainer: async () => "mkv",
          expectations: null,
          signal: new AbortController().signal,
          onProgress: vi.fn(async () => undefined),
          reserveDiskSpace: async (bytes) => {
            await reserveDiskSpace(tightJobId, [tightDir], scaleBytes(bytes));
          },
        })
      ).rejects.toThrow(new SourceDownloadError("Insufficient disk space"));
    } finally {
      releaseDiskSpace(tightJobId);
    }
  });
});

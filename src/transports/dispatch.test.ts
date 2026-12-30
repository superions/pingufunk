import * as fs from "node:fs/promises";
import http from "node:http";
import type { AddressInfo } from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SourceDownloadError } from "@/lib/download-failure";
import { downloadFile } from "./download-transfer";
import type { YoutubeSourceReference } from "@/lib/youtube-source";
import type { SourceDownloadContext } from "@/types/provider";
import {
  TRANSPORT_REGISTRY,
  downloadSource,
  downloadWorkerFamily,
  transferSource,
} from "./dispatch";

const SAMPLE_YOUTUBE_REF: YoutubeSourceReference = {
  version: 1,
  family: "youtube",
  videoId: "dQw4w9WgXcQ",
  channelId: "UC1234567890123456789012",
  mappingRevision: "a".repeat(64),
  programme: { kind: "movie", targetId: 42 },
  originalTitle: "Synthetic Movie",
  selection: {
    videoFormat: "137",
    audioFormat: "140",
    audioTrack: "de-main",
    language: "de",
    width: 1920,
    height: 1080,
    duration: 5400,
    vcodec: "h264",
    acodec: "aac",
  },
};

function makeContext(
  stagingDirectory: string,
  filename: string,
  signal: AbortSignal = new AbortController().signal
): SourceDownloadContext {
  return {
    stagingDirectory,
    filename,
    getContainer: async () => "mkv",
    expectations: null,
    signal,
    onProgress: async () => {},
  };
}

describe("transports/dispatch", () => {
  afterEach(() => {
    delete process.env.PINGUFUNK_PROXY_YOUTUBE_URL;
    delete process.env.PINGUFUNK_STREAMING_PROXY_URL;
    vi.restoreAllMocks();
  });

  it("routes MP4, HLS, and typed YouTube sources and rejects untyped or mismatched YouTube URLs", () => {
    expect(downloadSource("https://cdn.example/video.mp4", null)).toEqual({
      family: "mp4",
      url: "https://cdn.example/video.mp4",
    });
    expect(downloadSource("https://cdn.example/master.m3u8", null)).toEqual({
      family: "hls",
      url: "https://cdn.example/master.m3u8",
    });
    expect(
      downloadSource("https://cdn.example/stream", {
        schema: "job_spec_v1",
        transport: "hls",
      })
    ).toEqual({ family: "hls", url: "https://cdn.example/stream" });

    expect(() => downloadSource("https://www.youtube.com/watch?v=dQw4w9WgXcQ", null)).toThrow();
    expect(
      downloadSource("https://www.youtube.com/watch?v=dQw4w9WgXcQ", {
        schema: "job_spec_v1",
        transport: "youtube",
        youtubeRef: SAMPLE_YOUTUBE_REF,
      })
    ).toEqual(SAMPLE_YOUTUBE_REF);
    expect(() =>
      downloadSource("https://www.youtube.com/watch?v=otherVideo1", {
        schema: "job_spec_v1",
        transport: "youtube",
        youtubeRef: SAMPLE_YOUTUBE_REF,
      })
    ).toThrow(SourceDownloadError);
    expect(downloadWorkerFamily("https://cdn.example/master.m3u8", null)).toBe("hls");
    expect(downloadWorkerFamily("https://cdn.example/video.mp4", "corrupt-json")).toBe("mp4");
  });

  it("rejects unsafe staging filenames before invoking any adapter", async () => {
    const spy = vi.spyOn(TRANSPORT_REGISTRY.mp4.adapter, "transfer");
    const stagingDir = await fs.mkdtemp(path.join(os.tmpdir(), "pf-dispatch-"));
    try {
      for (const badName of ["", ".", "..", "../escape", "sub/file", "sub\\file", "bad\x00name"]) {
        await expect(
          transferSource(
            { family: "mp4", url: "https://cdn.example/video.mp4" },
            makeContext(stagingDir, badName)
          )
        ).rejects.toThrow("Invalid staging filename");
      }
      expect(spy).not.toHaveBeenCalled();
    } finally {
      await fs.rm(stagingDir, { recursive: true, force: true });
    }
  });

  it("rejects staged artifacts outside stagingDirectory, symlinks, and 0-byte files, while accepting valid files", async () => {
    const stagingDir = await fs.mkdtemp(path.join(os.tmpdir(), "pf-dispatch-"));
    const outsideDir = await fs.mkdtemp(path.join(os.tmpdir(), "pf-dispatch-outside-"));
    try {
      const outsideFile = path.join(outsideDir, "escaped.mp4");
      await fs.writeFile(outsideFile, Buffer.from("escaped-bytes"));
      const emptyFile = path.join(stagingDir, "empty.mp4");
      await fs.writeFile(emptyFile, Buffer.alloc(0));
      const symlinkFile = path.join(stagingDir, "link.mp4");
      await fs.symlink(outsideFile, symlinkFile);
      const validFile = path.join(stagingDir, "valid.mp4");
      await fs.writeFile(validFile, Buffer.from("valid-video-payload"));

      const spy = vi.spyOn(TRANSPORT_REGISTRY.mp4.adapter, "transfer");

      spy.mockResolvedValueOnce({ path: outsideFile, extension: ".mp4" });
      await expect(
        transferSource(
          { family: "mp4", url: "https://cdn.example/video.mp4" },
          makeContext(stagingDir, "episode")
        )
      ).rejects.toThrow("Invalid staged media file");

      spy.mockResolvedValueOnce({ path: symlinkFile, extension: ".mp4" });
      await expect(
        transferSource(
          { family: "mp4", url: "https://cdn.example/video.mp4" },
          makeContext(stagingDir, "episode")
        )
      ).rejects.toThrow("Invalid staged media file");

      spy.mockResolvedValueOnce({ path: emptyFile, extension: ".mp4" });
      await expect(
        transferSource(
          { family: "mp4", url: "https://cdn.example/video.mp4" },
          makeContext(stagingDir, "episode")
        )
      ).rejects.toThrow("Invalid staged media file");

      spy.mockResolvedValueOnce({ path: validFile, extension: ".mp4" });
      const artifact = await transferSource(
        { family: "mp4", url: "https://cdn.example/video.mp4" },
        makeContext(stagingDir, "episode")
      );
      expect(artifact).toEqual({ path: validFile, extension: ".mp4" });
    } finally {
      await fs.rm(stagingDir, { recursive: true, force: true });
      await fs.rm(outsideDir, { recursive: true, force: true });
    }
  });

  it("routes YouTube googlevideo downloadFile transfers through PINGUFUNK_PROXY_YOUTUBE_URL with auth header (R1.2)", async () => {
    const proxiedRequests: Array<{ url: string; auth?: string }> = [];
    const payload = Buffer.from("synthetic-googlevideo-stream-bytes");
    const proxyServer = http.createServer((req, res) => {
      proxiedRequests.push({
        url: String(req.url ?? ""),
        auth:
          typeof req.headers["proxy-authorization"] === "string"
            ? req.headers["proxy-authorization"]
            : undefined,
      });
      res.writeHead(206, {
        "Content-Type": "video/mp4",
        "Content-Length": String(payload.length),
        "Content-Range": `bytes 0-${payload.length - 1}/${payload.length}`,
        Connection: "close",
      });
      res.end(payload);
    });
    await new Promise<void>((resolve) => proxyServer.listen(0, "127.0.0.1", resolve));
    const { port } = proxyServer.address() as AddressInfo;

    const stagingDir = await fs.mkdtemp(path.join(os.tmpdir(), "pf-yt-proxy-"));
    try {
      process.env.PINGUFUNK_PROXY_YOUTUBE_URL = `http://ytuser:ytPass99@127.0.0.1:${port}`;
      const destFile = path.join(stagingDir, "stream.video");
      const failure = await downloadFile(
        "http://rr1---sn.googlevideo.com/videoplayback?id=test123",
        destFile,
        undefined,
        new AbortController().signal,
        { chunkSize: 1024 * 1024, proxyScope: "youtube" }
      );
      expect(failure).toBeNull();
      expect(await fs.readFile(destFile)).toEqual(payload);
      const expectedAuth = `Basic ${Buffer.from("ytuser:ytPass99", "utf8").toString("base64")}`;
      expect(proxiedRequests).toEqual([
        {
          url: "http://rr1---sn.googlevideo.com/videoplayback?id=test123",
          auth: expectedAuth,
        },
      ]);
    } finally {
      await new Promise<void>((resolve) => proxyServer.close(() => resolve()));
      await fs.rm(stagingDir, { recursive: true, force: true });
    }
  });
});

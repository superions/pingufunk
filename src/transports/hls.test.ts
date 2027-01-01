import { beforeEach, describe, expect, it, vi } from "vitest";
import { SourceDownloadError } from "@/lib/download-failure";

const {
  assertNewOutputPathMock,
  assertSafePublicDownloadTargetMock,
  assertSafeHlsPlaylistTreeMock,
  getYtdlpProxyUrlMock,
  isOriginalAudioEnabledMock,
  getHlsSlotLimitKbpsMock,
  resolveSourceStreamMock,
  downloadHlsStreamMock,
} = vi.hoisted(() => ({
  assertNewOutputPathMock: vi.fn(async () => undefined),
  assertSafePublicDownloadTargetMock: vi.fn(async (url: string) => {
    const parsed = new URL(url);
    if (
      parsed.hostname === "127.0.0.1" ||
      parsed.hostname === "169.254.169.254" ||
      parsed.hostname === "10.0.0.5"
    ) {
      throw new Error("Blocked private target");
    }
  }),
  assertSafeHlsPlaylistTreeMock: vi.fn(async () => undefined),
  getYtdlpProxyUrlMock: vi.fn(async (): Promise<string | null> => null),
  isOriginalAudioEnabledMock: vi.fn(async () => true),
  getHlsSlotLimitKbpsMock: vi.fn(async () => 0),
  resolveSourceStreamMock: vi.fn(),
  downloadHlsStreamMock: vi.fn(),
}));

vi.mock("@/lib/download-paths", () => ({
  assertNewOutputPath: assertNewOutputPathMock,
}));

vi.mock("@/lib/ip-safety", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/ip-safety")>();
  return {
    ...actual,
    assertSafePublicDownloadTarget: assertSafePublicDownloadTargetMock,
  };
});

vi.mock("@/lib/settings", () => ({
  isOriginalAudioEnabled: isOriginalAudioEnabledMock,
}));

vi.mock("@/lib/bandwidth-pacer", () => ({
  getHlsSlotLimitKbps: getHlsSlotLimitKbpsMock,
}));

vi.mock("@/lib/ytdlp-binary", () => ({
  getYtdlpProxyUrl: getYtdlpProxyUrlMock,
}));

vi.mock("./hls-playlist-guard", () => ({
  assertSafeHlsPlaylistTree: assertSafeHlsPlaylistTreeMock,
}));

vi.mock("@/sources/registry", () => ({
  resolveSourceStream: resolveSourceStreamMock,
}));

vi.mock("./hls-downloader", () => ({
  downloadHlsStream: downloadHlsStreamMock,
}));

import { hlsDownloadAdapter } from "./hls";

function makeContext(container: "mkv" | "mp4" = "mkv") {
  return {
    stagingDirectory: "/tmp/stage",
    filename: "Tatort.S2026E01",
    getContainer: async () => container,
    expectations: null,
    signal: new AbortController().signal,
    onProgress: vi.fn(),
  };
}

describe("hlsDownloadAdapter SSRF guards and failure sanitization", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getYtdlpProxyUrlMock.mockResolvedValue(null);
    assertSafeHlsPlaylistTreeMock.mockResolvedValue(undefined);
    isOriginalAudioEnabledMock.mockResolvedValue(true);
    resolveSourceStreamMock.mockResolvedValue(null);
    downloadHlsStreamMock.mockResolvedValue({
      success: true,
      outputPath: "/tmp/stage/Tatort.S2026E01.mkv",
    });
  });

  it("rejects non-HLS source families and blocks Phase 1 private HTTP targets before resolution", async () => {
    await expect(
      hlsDownloadAdapter.transfer(
        { family: "mp4", url: "https://cdn.example.org/video.mp4" },
        makeContext()
      )
    ).rejects.toThrow("Wrong download source");

    await expect(
      hlsDownloadAdapter.transfer(
        { family: "hls", url: "https://127.0.0.1/internal.m3u8" },
        makeContext()
      )
    ).rejects.toThrow("Blocked download target");
    expect(resolveSourceStreamMock).not.toHaveBeenCalled();
  });

  it("defers synthetic srgssr URN checks to Phase 2 and fails closed if unresolved or resolving to private hosts", async () => {
    const srfUrn = "srgssr:urn:srf:video:12345678-1234-1234-1234-123456789abc";

    // Unresolved synthetic URN fails closed in Phase 2
    resolveSourceStreamMock.mockResolvedValueOnce(null);
    await expect(
      hlsDownloadAdapter.transfer({ family: "hls", url: srfUrn }, makeContext())
    ).rejects.toThrow("Blocked download target");
    expect(downloadHlsStreamMock).not.toHaveBeenCalled();

    // Resolved audioUrl targeting cloud metadata IP is blocked in Phase 2
    resolveSourceStreamMock.mockResolvedValueOnce({
      videoUrl: "https://cdn.srf.ch/video.m3u8",
      audioUrl: "https://169.254.169.254/latest/meta-data",
      language: "de",
    });
    await expect(
      hlsDownloadAdapter.transfer({ family: "hls", url: srfUrn }, makeContext())
    ).rejects.toThrow("Blocked download target");
    expect(downloadHlsStreamMock).not.toHaveBeenCalled();

    // Resolved secondaryAudio.url targeting RFC1918 IP is blocked in Phase 2 when MKV dual-audio is active
    resolveSourceStreamMock.mockResolvedValueOnce({
      videoUrl: "https://cdn.srf.ch/video.m3u8",
      audioUrl: "https://cdn.srf.ch/audio-de.m3u8",
      language: "de",
      secondaryAudio: { url: "https://10.0.0.5/ov.m3u8", language: "eng" },
    });
    await expect(
      hlsDownloadAdapter.transfer({ family: "hls", url: srfUrn }, makeContext("mkv"))
    ).rejects.toThrow("Blocked download target");
    expect(downloadHlsStreamMock).not.toHaveBeenCalled();
  });

  it("forwards safe resolved primary + secondary tracks and sanitizes arbitrary yt-dlp/ffmpeg failure text", async () => {
    resolveSourceStreamMock.mockResolvedValueOnce({
      videoUrl: "https://cdn.arte.tv/master.m3u8",
      audioUrl: "https://cdn.arte.tv/de.m3u8",
      language: "de",
      secondaryAudio: { url: "https://cdn.arte.tv/fr.m3u8", language: "fra", title: "Français" },
    });

    const artifact = await hlsDownloadAdapter.transfer(
      { family: "hls", url: "https://cdn.arte.tv/entry.m3u8#rundfunkarr-height=720" },
      makeContext("mkv")
    );
    expect(artifact).toEqual({ path: "/tmp/stage/Tatort.S2026E01.mkv", extension: ".mkv" });
    expect(downloadHlsStreamMock).toHaveBeenCalledWith(
      "https://cdn.arte.tv/master.m3u8",
      "/tmp/stage/Tatort.S2026E01.mkv",
      expect.any(Function),
      "mkv",
      720,
      expect.any(AbortSignal),
      { url: "https://cdn.arte.tv/de.m3u8", language: "de" },
      { url: "https://cdn.arte.tv/fr.m3u8", language: "fra", title: "Français" },
      undefined,
      0,
      undefined,
      null
    );

    // Known safe failure passes through (including 4-hour wall-clock timeout)
    downloadHlsStreamMock.mockResolvedValueOnce({
      success: false,
      error: "yt-dlp exited with code 1",
    });
    await expect(
      hlsDownloadAdapter.transfer(
        { family: "hls", url: "https://cdn.arte.tv/entry.m3u8" },
        makeContext()
      )
    ).rejects.toThrow(new SourceDownloadError("yt-dlp exited with code 1"));

    downloadHlsStreamMock.mockResolvedValueOnce({
      success: false,
      error: "yt-dlp exceeded maximum 4-hour transfer duration",
    });
    await expect(
      hlsDownloadAdapter.transfer(
        { family: "hls", url: "https://cdn.arte.tv/entry.m3u8" },
        makeContext()
      )
    ).rejects.toThrow(new SourceDownloadError("yt-dlp exceeded maximum 4-hour transfer duration"));

    // Arbitrary internal error text is sanitized to "HLS download failed"
    downloadHlsStreamMock.mockResolvedValueOnce({
      success: false,
      error: "ERROR: Proxy socks5://user:secret@10.0.0.1 refused",
    });
    await expect(
      hlsDownloadAdapter.transfer(
        { family: "hls", url: "https://cdn.arte.tv/entry.m3u8" },
        makeContext()
      )
    ).rejects.toThrow(new SourceDownloadError("HLS download failed"));
  });

  it("enforces fail-closed playlist tree validation on both direct and proxied HLS streams", async () => {
    assertSafeHlsPlaylistTreeMock.mockRejectedValueOnce(
      new SourceDownloadError("Blocked download target")
    );
    await expect(
      hlsDownloadAdapter.transfer(
        { family: "hls", url: "https://cdn.arte.tv/malicious.m3u8" },
        makeContext()
      )
    ).rejects.toThrow(new SourceDownloadError("Blocked download target"));
    expect(downloadHlsStreamMock).not.toHaveBeenCalled();

    // When a streaming proxy is configured, playlist inspection still runs fail-closed via the proxy
    // AND Phase 1/2 skip local DNS resolution while still blocking private IP literals syntactically.
    assertSafeHlsPlaylistTreeMock.mockClear();
    assertSafePublicDownloadTargetMock.mockClear();
    getYtdlpProxyUrlMock.mockResolvedValueOnce("socks5h://proxy.internal:1080");
    const proxied = await hlsDownloadAdapter.transfer(
      { family: "hls", url: "https://cdn.srf.ch/geo.m3u8" },
      makeContext()
    );
    expect(proxied.extension).toBe(".mkv");
    expect(assertSafePublicDownloadTargetMock).not.toHaveBeenCalled();
    expect(assertSafeHlsPlaylistTreeMock).toHaveBeenCalledWith(
      "https://cdn.srf.ch/geo.m3u8",
      expect.any(AbortSignal),
      { proxyUrl: "socks5h://proxy.internal:1080" }
    );
    expect(downloadHlsStreamMock).toHaveBeenLastCalledWith(
      "https://cdn.srf.ch/geo.m3u8",
      "/tmp/stage/Tatort.S2026E01.mkv",
      expect.any(Function),
      "mkv",
      undefined,
      expect.any(AbortSignal),
      undefined,
      undefined,
      undefined,
      0,
      undefined,
      "socks5h://proxy.internal:1080"
    );

    // Private IP literal is still blocked even when a streaming proxy is configured.
    getYtdlpProxyUrlMock.mockResolvedValueOnce("socks5h://proxy.internal:1080");
    await expect(
      hlsDownloadAdapter.transfer(
        { family: "hls", url: "https://10.0.0.5/private.m3u8" },
        makeContext()
      )
    ).rejects.toThrow("Blocked download target");
  });

  it("forwards context.reserveDiskSpace to downloadHlsStream and preserves disk-space failure messages", async () => {
    const reserveDiskSpace = vi.fn(async () => undefined);
    await hlsDownloadAdapter.transfer(
      { family: "hls", url: "https://cdn.arte.tv/entry.m3u8" },
      { ...makeContext(), reserveDiskSpace }
    );
    expect(downloadHlsStreamMock).toHaveBeenLastCalledWith(
      "https://cdn.arte.tv/entry.m3u8",
      "/tmp/stage/Tatort.S2026E01.mkv",
      expect.any(Function),
      "mkv",
      undefined,
      expect.any(AbortSignal),
      undefined,
      undefined,
      undefined,
      0,
      reserveDiskSpace,
      null
    );

    downloadHlsStreamMock.mockResolvedValueOnce({
      success: false,
      error: "Insufficient disk space",
    });
    await expect(
      hlsDownloadAdapter.transfer(
        { family: "hls", url: "https://cdn.arte.tv/entry.m3u8" },
        { ...makeContext(), reserveDiskSpace }
      )
    ).rejects.toThrow(new SourceDownloadError("Insufficient disk space"));
  });

  it("forwards ResolvedStream.subtitleTracks and re-resolves per-broadcaster proxy via ResolvedStream.sourceModule (Holistic Audit)", async () => {
    getYtdlpProxyUrlMock.mockReset();
    getYtdlpProxyUrlMock
      .mockResolvedValueOnce(null) // initial default scope for generic CDN URL
      .mockResolvedValueOnce("socks5h://ch-proxy.internal:1080"); // re-resolved "srf" scope

    resolveSourceStreamMock.mockResolvedValueOnce({
      videoUrl: "https://edge-cdn.example/stream/master.m3u8",
      sourceModule: "srf",
      subtitleTracks: [
        {
          url: "https://edge-cdn.example/stream/subs-deu.m3u8",
          language: "deu",
          format: "hls",
        },
      ],
    });

    const artifact = await hlsDownloadAdapter.transfer(
      { family: "hls", url: "https://edge-cdn.example/initial.m3u8" },
      makeContext()
    );

    expect(getYtdlpProxyUrlMock).toHaveBeenNthCalledWith(
      2,
      "srf",
      "https://edge-cdn.example/stream/master.m3u8"
    );
    expect(assertSafeHlsPlaylistTreeMock).toHaveBeenLastCalledWith(
      "https://edge-cdn.example/stream/master.m3u8",
      expect.any(AbortSignal),
      { proxyUrl: "socks5h://ch-proxy.internal:1080" }
    );
    expect(artifact.subtitleTracks).toEqual([
      {
        url: "https://edge-cdn.example/stream/subs-deu.m3u8",
        language: "deu",
        format: "hls",
      },
    ]);
  });
});

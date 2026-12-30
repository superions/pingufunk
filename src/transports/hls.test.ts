import { beforeEach, describe, expect, it, vi } from "vitest";
import { SourceDownloadError } from "@/lib/download-failure";

const {
  assertNewOutputPathMock,
  assertSafePublicDownloadTargetMock,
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
  isOriginalAudioEnabledMock: vi.fn(async () => true),
  getHlsSlotLimitKbpsMock: vi.fn(async () => 0),
  resolveSourceStreamMock: vi.fn(),
  downloadHlsStreamMock: vi.fn(),
}));

vi.mock("@/lib/download-paths", () => ({
  assertNewOutputPath: assertNewOutputPathMock,
}));

vi.mock("@/lib/ip-safety", () => ({
  assertSafePublicDownloadTarget: assertSafePublicDownloadTargetMock,
}));

vi.mock("@/lib/settings", () => ({
  isOriginalAudioEnabled: isOriginalAudioEnabledMock,
}));

vi.mock("@/lib/bandwidth-pacer", () => ({
  getHlsSlotLimitKbps: getHlsSlotLimitKbpsMock,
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
      0
    );

    // Known safe failure passes through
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

    // Sender-specific ORF and SRF HLS streams forward their scoped proxy identifier.
    resolveSourceStreamMock.mockResolvedValueOnce({
      videoUrl: "https://apasf.apa.at/cms-worldwide_episodes/master.m3u8",
      language: "de",
    });
    await hlsDownloadAdapter.transfer(
      { family: "hls", url: "https://apasf.apa.at/cms-worldwide_episodes/entry.m3u8" },
      makeContext("mkv")
    );
    expect(downloadHlsStreamMock.mock.calls.at(-1)?.[10]).toBe("orf");

    resolveSourceStreamMock.mockResolvedValueOnce({
      videoUrl: "https://srf-vod.akamaized.net/master.m3u8",
      language: "de",
    });
    await hlsDownloadAdapter.transfer(
      { family: "hls", url: "srgssr:urn:srf:video:12345678-1234-1234-1234-123456789abc" },
      makeContext("mkv")
    );
    expect(downloadHlsStreamMock.mock.calls.at(-1)?.[10]).toBe("srf");
  });
});

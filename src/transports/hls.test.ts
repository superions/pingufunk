import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SourceDownloadError } from "@/lib/download-failure";
import { setHostLookupImplementationForTests } from "@/lib/ip-safety";

const {
  assertNewOutputPathMock,
  assertSafePublicDownloadTargetMock,
  isOriginalAudioEnabledMock,
  getSettingMock,
  getHlsSlotLimitKbpsMock,
  registerActiveTransferSlotMock,
  resolveSourceStreamMock,
  downloadHlsStreamMock,
} = vi.hoisted(() => ({
  assertNewOutputPathMock: vi.fn(async () => undefined),
  assertSafePublicDownloadTargetMock: vi.fn(async (url: string) => {
    const parsed = new URL(url);
    if (
      parsed.hostname === "127.0.0.1" ||
      parsed.hostname === "169.254.169.254" ||
      parsed.hostname === "10.0.0.5" ||
      parsed.hostname === "rebind-private.example"
    ) {
      throw new Error("Blocked private target");
    }
  }),
  isOriginalAudioEnabledMock: vi.fn(async () => true),
  getSettingMock: vi.fn<(_key: string) => Promise<string | null>>(async () => null),
  getHlsSlotLimitKbpsMock: vi.fn(async () => 0),
  registerActiveTransferSlotMock: vi.fn(() => ({
    setReservedBytesPerSec: vi.fn(),
    release: vi.fn(),
  })),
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
  getSetting: getSettingMock,
}));

vi.mock("@/lib/bandwidth-pacer", () => ({
  getHlsSlotLimitKbps: getHlsSlotLimitKbpsMock,
  registerActiveTransferSlot: registerActiveTransferSlotMock,
}));

vi.mock("@/sources/registry", () => ({
  resolveSourceStream: resolveSourceStreamMock,
}));

vi.mock("./hls-downloader", () => ({
  downloadHlsStream: downloadHlsStreamMock,
}));

import { hlsDownloadAdapter, validateHlsPlaylistTargets } from "./hls";

const SAFE_MEDIA_PLAYLIST = `#EXTM3U
#EXT-X-VERSION:3
#EXT-X-TARGETDURATION:6
#EXTINF:6.0,
seg-001.ts
#EXT-X-ENDLIST
`;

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
    setHostLookupImplementationForTests(async () => [{ address: "93.184.216.34", family: 4 }]);
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(SAFE_MEDIA_PLAYLIST, { status: 200 }))
    );
    isOriginalAudioEnabledMock.mockResolvedValue(true);
    resolveSourceStreamMock.mockResolvedValue(null);
    downloadHlsStreamMock.mockResolvedValue({
      success: true,
      outputPath: "/tmp/stage/Tatort.S2026E01.mkv",
    });
  });

  afterEach(() => {
    setHostLookupImplementationForTests(null);
    vi.unstubAllGlobals();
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
      expect.objectContaining({
        muxedSingleStream: false,
        resolveLimitRateKbps: expect.any(Function),
      })
    );

    // Known safe failure (including 4-hour wall-clock timeout from R4.3) passes through verbatim.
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

  it("inspects master and child HLS playlists pre-flight and blocks file://, private, metadata, and redirect-SSRF URIs before spawning yt-dlp (R1.3)", async () => {
    // 1. file:// URI inside #EXT-X-KEY fails closed before downloadHlsStream spawns.
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(
            `#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI="file:///etc/passwd"\n#EXTINF:6.0,\nseg0.ts\n`,
            { status: 200 }
          )
      )
    );
    await expect(
      hlsDownloadAdapter.transfer(
        { family: "hls", url: "https://cdn.example.org/poison-file-key.m3u8" },
        makeContext()
      )
    ).rejects.toThrow("Blocked download target");
    expect(downloadHlsStreamMock).not.toHaveBeenCalled();

    // 2. Cloud metadata URI inside #EXT-X-KEY fails closed.
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(
            `#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI="http://169.254.169.254/latest/meta-data/iam"\n#EXTINF:6.0,\nseg0.ts\n`,
            { status: 200 }
          )
      )
    );
    await expect(
      hlsDownloadAdapter.transfer(
        { family: "hls", url: "https://cdn.example.org/poison-metadata-key.m3u8" },
        makeContext()
      )
    ).rejects.toThrow("Blocked download target");
    expect(downloadHlsStreamMock).not.toHaveBeenCalled();

    // 3. Private RFC-1918 segment URI fails closed.
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(`#EXTM3U\n#EXTINF:6.0,\nhttps://10.0.0.5/internal-seg.ts\n`, { status: 200 })
      )
    );
    await expect(
      hlsDownloadAdapter.transfer(
        { family: "hls", url: "https://cdn.example.org/poison-private-seg.m3u8" },
        makeContext()
      )
    ).rejects.toThrow("Blocked download target");
    expect(downloadHlsStreamMock).not.toHaveBeenCalled();

    // 4. Master playlist pointing to a child media playlist with a DNS-rebinding or metadata #EXT-X-MAP URI fails closed.
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.endsWith("master.m3u8")) {
          return new Response(
            `#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=2500000,RESOLUTION=1280x720\nhttps://cdn.example.org/child-720.m3u8\n`,
            { status: 200 }
          );
        }
        return new Response(
          `#EXTM3U\n#EXT-X-MAP:URI="https://rebind-private.example/init.mp4"\n#EXTINF:6.0,\nseg0.m4s\n`,
          { status: 200 }
        );
      })
    );
    await expect(
      validateHlsPlaylistTargets(["https://cdn.example.org/master.m3u8"])
    ).rejects.toThrow("Blocked download target");

    // 5. Redirect hop targeting cloud metadata fails closed.
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(null, {
            status: 302,
            headers: { location: "http://169.254.169.254/latest/meta-data" },
          })
      )
    );
    await expect(
      validateHlsPlaylistTargets(["https://cdn.example.org/redirect.m3u8"])
    ).rejects.toThrow("Blocked download target");
  });

  it("detects muxed single-stream HLS playlists and applies LanguagePolicy when selecting fallback master audio (R4.3)", async () => {
    // 1. Muxed master playlist (no separate AUDIO URIs, e.g. SRF) sets muxedSingleStream: true.
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(
            `#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=2500000,RESOLUTION=1280x720\nhttps://srf-vod.akamaized.net/muxed-720.m3u8\n`,
            { status: 200 }
          )
      )
    );
    resolveSourceStreamMock.mockResolvedValueOnce({
      videoUrl: "https://srf-vod.akamaized.net/master.m3u8",
      language: "de",
    });
    await hlsDownloadAdapter.transfer(
      { family: "hls", url: "srgssr:urn:srf:video:12345678-1234-1234-1234-123456789abc" },
      makeContext("mkv")
    );
    expect(downloadHlsStreamMock.mock.calls.at(-1)?.[6]).toBeUndefined();
    expect(downloadHlsStreamMock.mock.calls.at(-1)?.[11]).toMatchObject({
      muxedSingleStream: true,
    });

    // 2. Master playlist with AD default track + standard German track selects German non-AD under default policy.
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(
            [
              "#EXTM3U",
              '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a1",NAME="Audiodeskription",LANGUAGE="de",DEFAULT=YES,CHARACTERISTICS="public.accessibility.describes-video",URI="https://cdn.example.org/ad.m3u8"',
              '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a1",NAME="Deutsch",LANGUAGE="de",DEFAULT=NO,AUTOSELECT=YES,URI="https://cdn.example.org/de.m3u8"',
              '#EXT-X-STREAM-INF:BANDWIDTH=2500000,RESOLUTION=1280x720,AUDIO="a1"',
              "https://cdn.example.org/video.m3u8",
            ].join("\n"),
            { status: 200 }
          )
      )
    );
    resolveSourceStreamMock.mockResolvedValueOnce(null);
    await hlsDownloadAdapter.transfer(
      { family: "hls", url: "https://cdn.example.org/master.m3u8" },
      makeContext("mkv")
    );
    expect(downloadHlsStreamMock.mock.calls.at(-1)?.[6]).toEqual({
      url: "https://cdn.example.org/de.m3u8",
      language: "de",
    });
    expect(downloadHlsStreamMock.mock.calls.at(-1)?.[11]).toMatchObject({
      muxedSingleStream: false,
    });

    // 3. R4.4a: preferSurroundAudio prefers CHANNELS="6" and includeAdditionalAudioTracks forwards AD with kind.
    getSettingMock.mockImplementation(async (key: string) => {
      if (key === "download.preferSurroundAudio") return "true";
      if (key === "download.includeAdditionalAudioTracks") return "true";
      return null;
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(
            [
              "#EXTM3U",
              '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a1",NAME="Deutsch Stereo",LANGUAGE="de",CHANNELS="2",DEFAULT=YES,URI="https://cdn.example.org/de-20.m3u8"',
              '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a1",NAME="Deutsch 5.1",LANGUAGE="de",CHANNELS="6",DEFAULT=NO,URI="https://cdn.example.org/de-51.m3u8"',
              '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a1",NAME="Audiodeskription",LANGUAGE="de",CHARACTERISTICS="public.accessibility.describes-video",URI="https://cdn.example.org/ad.m3u8"',
              '#EXT-X-STREAM-INF:BANDWIDTH=6000000,RESOLUTION=1920x1080,AUDIO="a1"',
              "https://cdn.example.org/video.m3u8",
            ].join("\n"),
            { status: 200 }
          )
      )
    );
    resolveSourceStreamMock.mockResolvedValueOnce(null);
    await hlsDownloadAdapter.transfer(
      { family: "hls", url: "https://cdn.example.org/surround-master.m3u8" },
      makeContext("mkv")
    );
    expect(downloadHlsStreamMock.mock.calls.at(-1)?.[6]).toEqual({
      url: "https://cdn.example.org/de-51.m3u8",
      language: "de",
    });
    expect(downloadHlsStreamMock.mock.calls.at(-1)?.[11]).toMatchObject({
      additionalAudioTracks: [
        expect.objectContaining({
          url: "https://cdn.example.org/ad.m3u8",
          kind: "audio-description",
        }),
      ],
    });
  });
});

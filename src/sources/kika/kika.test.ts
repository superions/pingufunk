import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setHostLookupImplementationForTests } from "@/lib/ip-safety";
import type { ApiResultItem } from "@/types";
import { kikaSource, kikaVideoId } from "./index";

const KIKA_VIDEO_ID = "video123456";
const KIKA_PAGE = `https://www.kika.de/sesamstrasse/videos/${KIKA_VIDEO_ID}`;
const KIKA_API = `https://www.kika.de/_next-api/proxy/v1/videos/${KIKA_VIDEO_ID}`;
const KIKA_ASSETS_API = `${KIKA_API}/assets`;
const KIKA_MP4 = "https://pmdonlinekika-a.akamaihd.net/mp4dyn/sesamstrasse-1080.mp4";
const KIKA_SUB_VTT = "https://www.kika.de/subtitles/video123456.vtt";
const KIKA_FILMLISTE_SUB = "https://www.kika.de/subtitles/filmliste-123456.ttml";

function makeKikaItem(overrides: Partial<ApiResultItem> = {}): ApiResultItem {
  return {
    channel: "KiKA",
    topic: "Sesamstraße",
    title: "Folge 1: Hallo Welt",
    description: "Kindersendung",
    filmlisteTimestamp: 1_750_000_000,
    duration: 1500,
    size: 0,
    url_website: KIKA_PAGE,
    url_video_hd: KIKA_MP4,
    url_video: "",
    url_video_low: "",
    url_subtitle: KIKA_FILMLISTE_SUB,
    ...overrides,
  };
}

describe("KiKA isolated source module (R5.3a)", () => {
  beforeEach(() => {
    setHostLookupImplementationForTests(async () => [{ address: "93.184.216.34", family: 4 }]);
  });

  afterEach(() => {
    setHostLookupImplementationForTests(null);
    vi.unstubAllGlobals();
  });

  it("extracts canonical KiKA video IDs and rejects non-KiKA or credentialed URLs", () => {
    expect(kikaVideoId(KIKA_PAGE)).toBe(KIKA_VIDEO_ID);
    expect(kikaVideoId("https://kika.de/sendungen/videos/logo-folge-99")).toBe("logo-folge-99");
    expect(kikaVideoId("https://www.kika.de/erwachsene/video987654.html")).toBe("video987654");
    expect(kikaVideoId("https://evil.example/videos/video123456")).toBeNull();
    expect(kikaVideoId("https://user:pass@www.kika.de/videos/video123456")).toBeNull();
    expect(kikaVideoId("http://www.kika.de/videos/video123456")).toBeNull();
  });

  it("enriches KiKA video via public JSON API + /assets with rights expiry, HD dimensions, subtitles, and AD/DGS detection", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input) => {
        const url = String(input);
        if (url === KIKA_API) {
          return new Response(
            JSON.stringify({
              id: KIKA_VIDEO_ID,
              appearDate: "2026-01-01T00:00:00Z",
              expirationDate: "2099-06-01T00:00:00Z",
              audioDescription: false,
              signLanguage: false,
              webvttUrl: KIKA_SUB_VTT,
            }),
            { status: 200, headers: { "content-type": "application/json" } }
          );
        }
        if (url === KIKA_ASSETS_API) {
          return new Response(
            JSON.stringify({
              assets: [
                { url: KIKA_MP4, frameWidth: 1920, frameHeight: 1080 },
                {
                  url: "https://pmdonlinekika-a.akamaihd.net/mp4dyn/sd.mp4",
                  hres: 1280,
                  vres: 720,
                },
              ],
            }),
            { status: 200, headers: { "content-type": "application/json" } }
          );
        }
        return new Response("Not found", { status: 404 });
      })
    );

    const facts = await kikaSource.enrich(makeKikaItem(), {});
    expect(facts).toMatchObject({
      sourceModule: "kika",
      audioLanguage: "de",
      width: 1920,
      height: 1080,
      originalVersion: false,
      audioDescription: false,
      signLanguage: false,
      status: "ok",
      verifiedProviderItemId: { sourceModule: "kika", id: KIKA_VIDEO_ID },
    });
    expect(facts?.availableUntil?.toISOString()).toBe("2099-06-01T00:00:00.000Z");
    expect(facts?.sourceAvailability).toMatchObject({
      state: "declared_rights",
      provenance: "kika_api",
    });
    expect(facts?.subtitleTracks).toEqual([
      { url: KIKA_SUB_VTT, language: "deu", format: "vtt" },
      { url: KIKA_FILMLISTE_SUB, language: "deu", format: "ttml" },
    ]);

    // AD/DGS flag propagation from API & title markers.
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(
            JSON.stringify({
              id: KIKA_VIDEO_ID,
              expirationDate: "2099-06-01T00:00:00Z",
              signLanguage: true,
              assets: [{ url: KIKA_MP4, frameWidth: 1280, frameHeight: 720 }],
            }),
            { status: 200, headers: { "content-type": "application/json" } }
          )
      )
    );
    const dgsFacts = await kikaSource.enrich(
      makeKikaItem({ title: "Nachrichten (Gebärdensprache)" }),
      {}
    );
    expect(dgsFacts?.signLanguage).toBe(true);
    expect(dgsFacts?.width).toBe(1280);
  });

  it("reports unavailable on HTTP 404/410 and expired rights fail-closed", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("Not found", { status: 404 }))
    );
    const gone = await kikaSource.enrich(makeKikaItem(), {});
    expect(gone).toMatchObject({
      sourceModule: "kika",
      status: "unavailable",
      audioLanguage: null,
    });

    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(
            JSON.stringify({
              id: KIKA_VIDEO_ID,
              expirationDate: "2020-01-01T00:00:00Z",
              assets: [{ url: KIKA_MP4, frameWidth: 1920, frameHeight: 1080 }],
            }),
            { status: 200, headers: { "content-type": "application/json" } }
          )
      )
    );
    const expired = await kikaSource.enrich(makeKikaItem(), {});
    expect(expired).toMatchObject({
      sourceModule: "kika",
      status: "unavailable",
      audioLanguage: null,
    });
  });
});

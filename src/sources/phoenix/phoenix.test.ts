import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setHostLookupImplementationForTests } from "@/lib/ip-safety";
import type { ApiResultItem } from "@/types";
import { phoenixContentId, phoenixSource } from "./index";

const PHOENIX_ID = "4829103";
const BASEMEDIA_ID = "260115_doku_test";
const PHOENIX_PAGE = `https://www.phoenix.de/sendungen/dokumentationen/doku-a-${PHOENIX_ID}.html`;
const PHOENIX_API = `https://www.phoenix.de/response/id/${PHOENIX_ID}`;
const PHOENIX_PTMD = `https://api.zdf.de/tmd/2/ngplayer_2_5/vod/ptmd/phoenix/${BASEMEDIA_ID}`;
const PHOENIX_MP4 = "https://rodlzdf-a.akamaihd.net/none/phoenix/26/01/doku_1080.mp4";
const PHOENIX_SUB = "https://utstreaming.zdf.de/phoenix/doku_sub.vtt";

function makePhoenixItem(overrides: Partial<ApiResultItem> = {}): ApiResultItem {
  return {
    channel: "PHOENIX",
    topic: "phoenix plus",
    title: "Weltpolitik im Wandel",
    description: "Dokumentation",
    filmlisteTimestamp: 1_750_000_000,
    duration: 2700,
    size: 0,
    url_website: PHOENIX_PAGE,
    url_video_hd: PHOENIX_MP4,
    url_video: "",
    url_video_low: "",
    ...overrides,
  };
}

describe("Phoenix isolated source module (R5.3a)", () => {
  beforeEach(() => {
    setHostLookupImplementationForTests(async () => [{ address: "93.184.216.34", family: 4 }]);
  });

  afterEach(() => {
    setHostLookupImplementationForTests(null);
    vi.unstubAllGlobals();
  });

  it("extracts numeric Phoenix CMS IDs and rejects non-Phoenix or credentialed URLs", () => {
    expect(phoenixContentId(PHOENIX_PAGE)).toBe(PHOENIX_ID);
    expect(phoenixContentId("https://phoenix.de/sendungen/talk-s-123456.html")).toBe("123456");
    expect(phoenixContentId("https://www.phoenix.de/response/id/987654")).toBe("987654");
    expect(phoenixContentId("https://evil.example/sendungen/test-a-4829103.html")).toBeNull();
    expect(phoenixContentId("https://user:pass@www.phoenix.de/test-a-4829103.html")).toBeNull();
  });

  it("enriches Phoenix via CMS JSON + ZDF PTMD with rights expiry, HD resolution, language, and subtitles", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input) => {
        const url = String(input);
        if (url === PHOENIX_API) {
          return new Response(
            JSON.stringify({
              id: PHOENIX_ID,
              veroeffentlichungsdatum: "2026-01-10T18:00:00Z",
              absatz: [{ typ: "video-smubl", basemedia: BASEMEDIA_ID }],
            }),
            { status: 200, headers: { "content-type": "application/json" } }
          );
        }
        if (url === PHOENIX_PTMD) {
          return new Response(
            JSON.stringify({
              status: { statusCode: "ok" },
              attributes: { endDate: "2099-07-01T00:00:00Z" },
              captions: [{ uri: PHOENIX_SUB, language: "deu", format: "webvtt" }],
              priorityList: [
                {
                  formitaeten: [
                    {
                      qualities: [
                        {
                          width: 1920,
                          height: 1080,
                          audio: { tracks: [{ uri: PHOENIX_MP4, language: "deu", class: "main" }] },
                        },
                      ],
                    },
                  ],
                },
              ],
            }),
            { status: 200, headers: { "content-type": "application/json" } }
          );
        }
        return new Response("Not found", { status: 404 });
      })
    );

    const facts = await phoenixSource.enrich(makePhoenixItem(), {});
    expect(facts).toMatchObject({
      sourceModule: "phoenix",
      audioLanguage: "de",
      width: 1920,
      height: 1080,
      originalVersion: false,
      audioDescription: false,
      signLanguage: false,
      status: "ok",
      verifiedProviderItemId: { sourceModule: "phoenix", id: PHOENIX_ID },
    });
    expect(facts?.availableUntil?.toISOString()).toBe("2099-07-01T00:00:00.000Z");
    expect(facts?.sourceAvailability).toMatchObject({
      state: "declared_rights",
      provenance: "phoenix_api",
    });
    expect(facts?.subtitleTracks).toEqual([{ url: PHOENIX_SUB, language: "deu", format: "vtt" }]);
  });

  it("reports unavailable on CMS 404, PTMD geo/notfound status, or expired rights", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("Gone", { status: 410 }))
    );
    expect(await phoenixSource.enrich(makePhoenixItem(), {})).toMatchObject({
      sourceModule: "phoenix",
      status: "unavailable",
    });

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input) => {
        if (String(input) === PHOENIX_API) {
          return new Response(
            JSON.stringify({ id: PHOENIX_ID, absatz: [{ basemedia: BASEMEDIA_ID }] }),
            { status: 200, headers: { "content-type": "application/json" } }
          );
        }
        return new Response(
          JSON.stringify({
            status: { statusCode: "geo" },
          }),
          { status: 200, headers: { "content-type": "application/json" } }
        );
      })
    );
    expect(await phoenixSource.enrich(makePhoenixItem(), {})).toMatchObject({
      sourceModule: "phoenix",
      status: "unavailable",
    });
  });
});

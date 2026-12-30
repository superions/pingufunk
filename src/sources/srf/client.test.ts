import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearMetadataCaches } from "@/lib/cache";
import { HttpRequestBudget } from "@/lib/fetch-retry";

let srfKey: string | null = "consumer-key-1";
let srfSecret: string | null = "consumer-secret-1";

vi.mock("@/lib/settings", () => ({
  getSetting: async () => null,
  getCredentialSetting: async (key: string) => {
    if (key === "api.srgssr.consumerKey") return srfKey;
    if (key === "api.srgssr.consumerSecret") return srfSecret;
    return null;
  },
}));

import {
  checkApiStatus,
  getBestStreamUrl,
  getLatestVideos,
  getMediaComposition,
  searchVideos,
  type SrgssrMediaComposition,
} from "./client";

beforeEach(() => {
  srfKey = "consumer-key-1";
  srfSecret = "consumer-secret-1";
  clearMetadataCaches();
});

afterEach(() => {
  clearMetadataCaches();
  vi.unstubAllGlobals();
});

describe("SRG-SSR API client (P3.6)", () => {
  it("caches OAuth2 tokens across requests and invalidates automatically when credentials change", async () => {
    let tokenCalls = 0;
    const seenAuthHeaders: string[] = [];

    vi.stubGlobal(
      "fetch",
      vi.fn<typeof globalThis.fetch>(async (input, init) => {
        const url = String(input);
        const auth = (init?.headers as Record<string, string>)?.Authorization ?? "";
        if (url.includes("/oauth/v1/accesstoken")) {
          tokenCalls++;
          return Response.json({ access_token: `tok-${tokenCalls}`, expires_in: 3600 });
        }
        seenAuthHeaders.push(auth);
        if (url.includes("/mediaComposition")) {
          return Response.json({
            chapterUrn: "urn:srf:video:abc123",
            chapterList: [],
          });
        }
        return Response.json({
          searchResultListMedia: [
            {
              id: "1",
              mediaType: "VIDEO",
              vendor: "SRF",
              urn: "urn:srf:video:abc123",
              title: "Einstein",
              date: "2026-12-20T20:00:00Z",
              duration: 1800_000,
              playableAbroad: true,
              type: "EPISODE",
            },
          ],
        });
      })
    );

    const items = await searchVideos("Einstein");
    expect(items).toHaveLength(1);
    const comp = await getMediaComposition("urn:srf:video:abc123");
    expect(comp?.chapterUrn).toBe("urn:srf:video:abc123");
    expect(tokenCalls).toBe(1);
    expect(seenAuthHeaders).toEqual(["Bearer tok-1", "Bearer tok-1"]);

    // Rotating consumerSecret changes credentialHash -> forces fresh token fetch
    srfSecret = "consumer-secret-2";
    await getMediaComposition("urn:srf:video:abc123");
    expect(tokenCalls).toBe(2);
    expect(seenAuthHeaders[2]).toBe("Bearer tok-2");
  });

  it("rejects invalid URNs, aborts immediately on aborted signal or exhausted budget, and validates responses", async () => {
    const fetchSpy = vi.fn<typeof globalThis.fetch>();
    vi.stubGlobal("fetch", fetchSpy);

    expect(await getMediaComposition("not-a-urn")).toBeNull();

    const aborted = new AbortController();
    aborted.abort(new Error("cancelled"));
    expect(
      await getMediaComposition("urn:srf:video:abc123", { signal: aborted.signal })
    ).toBeNull();

    const exhaustedBudget = new HttpRequestBudget(1, 5_000);
    exhaustedBudget.takeAttempt();
    expect(
      await getMediaComposition("urn:srf:video:abc123", { requestBudget: exhaustedBudget })
    ).toBeNull();
    expect(fetchSpy).not.toHaveBeenCalled();

    // Malformed search payload fails closed
    fetchSpy
      .mockResolvedValueOnce(Response.json({ access_token: "tok-valid", expires_in: 3600 }))
      .mockResolvedValueOnce(
        Response.json({
          searchResultListMedia: [{ mediaType: "VIDEO", urn: "bad-urn", title: "Broken" }],
        })
      );
    await expect(searchVideos("Broken")).rejects.toThrow(/Invalid SRF search response/);

    // HTTP 500 on latest_episodes fails cleanly
    fetchSpy.mockResolvedValueOnce(new Response("Error", { status: 500 }));
    await expect(getLatestVideos("SRF", 5)).rejects.toThrow(/SRF latest episodes failed/);
  });

  it("selects HLS stream by preferredQuality in getBestStreamUrl and reports checkApiStatus accurately", async () => {
    const composition: SrgssrMediaComposition = {
      chapterUrn: "urn:srf:video:main",
      chapterList: [
        {
          id: "main",
          mediaType: "VIDEO",
          vendor: "SRF",
          urn: "urn:srf:video:main",
          title: "Test",
          duration: 600_000,
          resourceList: [
            {
              url: "https://cdn.srf.ch/mp4.mp4",
              quality: "HD",
              protocol: "HTTPS",
              encoding: "H264",
            },
            { url: "https://cdn.srf.ch/sd.m3u8", quality: "SD", protocol: "HLS", encoding: "H264" },
            { url: "https://cdn.srf.ch/hq.m3u8", quality: "HQ", protocol: "HLS", encoding: "H264" },
            { url: "https://cdn.srf.ch/hd.m3u8", quality: "HD", protocol: "HLS", encoding: "H264" },
          ],
        },
      ],
    };

    expect(getBestStreamUrl(composition, "high")).toBe("https://cdn.srf.ch/hd.m3u8");
    expect(getBestStreamUrl(composition, "standard")).toBe("https://cdn.srf.ch/hq.m3u8");
    expect(getBestStreamUrl(composition, "low")).toBe("https://cdn.srf.ch/sd.m3u8");
    expect(getBestStreamUrl({ chapterUrn: "", chapterList: [] })).toBeNull();

    // Unconfigured credentials -> configured: false
    srfKey = null;
    expect(await checkApiStatus()).toEqual({
      configured: false,
      working: false,
      error: "API credentials not configured",
    });

    // Configured credentials with working token + latest_episodes
    srfKey = "consumer-key-ok";
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof globalThis.fetch>(async (input) => {
        if (String(input).includes("/oauth/v1/accesstoken")) {
          return Response.json({ access_token: "tok-status", expires_in: 3600 });
        }
        return Response.json({
          mediaList: [
            {
              id: "ep1",
              mediaType: "VIDEO",
              vendor: "SRF",
              urn: "urn:srf:video:ep1",
              title: "Tagesschau",
              date: "2026-12-27T19:30:00Z",
              duration: 1500_000,
              playableAbroad: true,
              type: "EPISODE",
            },
          ],
        });
      })
    );
    expect(await checkApiStatus()).toEqual({ configured: true, working: true });

    // Cached getStatus / checkApiStatus makes zero repeat live OAuth/API calls until cache clears (R5.1b)
    const statusFetchSpy = vi.fn<typeof globalThis.fetch>(async () => {
      throw new Error("cached status must not hit network");
    });
    vi.stubGlobal("fetch", statusFetchSpy);
    expect(await checkApiStatus()).toEqual({ configured: true, working: true });
    expect(statusFetchSpy).not.toHaveBeenCalled();

    // Paginated searchVideos follows `next` cursor up to requested pageSize
    clearMetadataCaches();
    let searchCalls = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof globalThis.fetch>(async (input) => {
        const href = String(input);
        if (href.includes("/oauth/v1/accesstoken")) {
          return Response.json({ access_token: "tok-page", expires_in: 3600 });
        }
        searchCalls++;
        if (searchCalls === 1) {
          return Response.json({
            searchResultListMedia: [
              {
                id: "p1",
                mediaType: "VIDEO",
                vendor: "SRF",
                urn: "urn:srf:video:page1",
                title: "Page 1",
                date: "2026-12-20T20:00:00Z",
                duration: 1800_000,
                playableAbroad: true,
                type: "EPISODE",
              },
            ],
            next: "https://api.srgssr.ch/videometadata/v2/search?bu=srf&q=Page&next=cursor2",
          });
        }
        return Response.json({
          searchResultListMedia: [
            {
              id: "p2",
              mediaType: "VIDEO",
              vendor: "SRF",
              urn: "urn:srf:video:page2",
              title: "Page 2",
              date: "2026-12-21T20:00:00Z",
              duration: 1800_000,
              playableAbroad: true,
              type: "EPISODE",
            },
          ],
        });
      })
    );
    const paged = await searchVideos("Page", "SRF", 2);
    expect(paged.map((i) => i.urn)).toEqual(["urn:srf:video:page1", "urn:srf:video:page2"]);
  });
});

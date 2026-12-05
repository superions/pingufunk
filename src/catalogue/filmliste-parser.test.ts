import { spawnSync } from "node:child_process";
import { Readable } from "node:stream";
import { describe, expect, it, vi } from "vitest";
import {
  parseFilmlisteDuration,
  parseFilmlisteXzStream,
  resolveCompactFilmlisteUrl,
  type FilmlisteParseStats,
} from "./filmliste-parser";
import { fetchWithSafeRedirects } from "./sync";

function compressXz(text: string): Buffer {
  const res = spawnSync("xz", ["-c", "-0"], { input: Buffer.from(text, "utf8") });
  if (res.status !== 0) throw new Error(`xz failed: ${res.stderr?.toString()}`);
  return res.stdout;
}

describe("Filmliste streaming parser & SSRF-safe redirects (A4.2)", () => {
  it("streams real xz data with inherited channel/topic, compact URLs, 120s filter and row isolation", async () => {
    const json = [
      "{",
      '  "Filmliste": ["05.12.2026, 12:00", "05.12.2026, 10:00", "3", "MSearch", "id"],',
      '  "Filmliste": ["Sender","Thema","Titel","Datum","Zeit","Dauer","Größe [MB]","Beschreibung","Url","Website","Url Untertitel","Url RTMP","Url Klein","Url RTMP Klein","Url HD","Url RTMP HD","DatumL","Url History","Geo","neu"],',
      '  "X": ["ARD","Tatort","Grauroter Morgen","01.12.2026","20:15:00","01:28:30","1400","Krimi aus Münster","https://cdn.ard.example/tatort/morgen-720.mp4","https://www.ardmediathek.de/video/tatort/1","https://cdn.ard.example/sub.ttml","","31|morgen-480.mp4","","31|morgen-1080.mp4","","1796152500","","DE","true"],',
      '  "X": ["","","Schmale-Schultern","02.12.2026","20:15:00","01:29:00","1500","Fortsetzung","https://cdn.ard.example/tatort/schultern-720.mp4","https://www.ardmediathek.de/video/tatort/2","","","31|schultern-480.mp4","","31|schultern-1080.mp4","","1796238900","","DE","false"],',
      '  "X": ["ARD","Tagesschau","Kurzmeldung","02.12.2026","20:00:00","00:00:45","12","Kurz","https://cdn.ard.example/news-45s.mp4","https://www.ardmediathek.de/video/news/1","","","","","","","1796238000","","DE","false"],',
      '  "X": ["BROKEN_ROW_TOO_SHORT"],',
      '  "X": ["ARD","Tagesschau","OhneVideoUrl","02.12.2026","20:05:00","00:10:00","50","Kaputte Compact-URL","","https://www.ardmediathek.de/video/news/2","","","","","31|broken-hd.mp4","","1796238100","","DE","false"],',
      '  "X": ["ZDF","Wilsberg","Münster-Blues","03.12.2026","20:15:00","01:30:00","1600","Krimi","https://cdn.zdf.example/wilsberg.mp4","https://www.zdf.de/wilsberg","","","https://cdn.zdf.example/wilsberg-low.mp4","","https://cdn.zdf.example/wilsberg-hd.mp4","","1796325300","","DE","true"]',
      "}",
    ].join("\n");

    const compressed = compressXz(json);
    const stats: FilmlisteParseStats = {
      totalRows: 0,
      acceptedRows: 0,
      skippedShortRows: 0,
      skippedMalformedRows: 0,
    };
    const entries = [];
    // Feed in tiny 19-byte chunks to prove streaming chunk-boundary safety.
    async function* smallChunks() {
      for (let i = 0; i < compressed.length; i += 19) {
        yield compressed.subarray(i, i + 19);
      }
    }
    for await (const entry of parseFilmlisteXzStream(Readable.from(smallChunks()), {
      minDurationSeconds: 120,
      stats,
    })) {
      entries.push(entry);
    }

    expect(stats).toEqual({
      totalRows: 6,
      acceptedRows: 3,
      skippedShortRows: 1,
      skippedMalformedRows: 2,
    });
    expect(entries).toHaveLength(3);
    expect(entries[0]).toMatchObject({
      channel: "ARD",
      topic: "Tatort",
      title: "Grauroter Morgen",
      duration: 5310,
      urlVideoHd: "https://cdn.ard.example/tatort/morgen-1080.mp4",
      urlVideoLow: "https://cdn.ard.example/tatort/morgen-480.mp4",
      urlSubtitle: "https://cdn.ard.example/sub.ttml",
      isNew: true,
    });
    // Row 2 inherited channel="ARD" and topic="Tatort" from Row 1.
    expect(entries[1]).toMatchObject({
      channel: "ARD",
      topic: "Tatort",
      title: "Schmale-Schultern",
      urlVideoHd: "https://cdn.ard.example/tatort/schultern-1080.mp4",
    });
    expect(entries[2]).toMatchObject({
      channel: "ZDF",
      topic: "Wilsberg",
      title: "Münster-Blues",
    });
    expect(resolveCompactFilmlisteUrl("https://cdn.example/a/b.mp4", "22|hd.mp4")).toBe(
      "https://cdn.example/a/hd.mp4"
    );
    expect(parseFilmlisteDuration("00:02:00")).toBe(120);
  });

  it("follows <=3 public HTTPS 302 redirects and blocks HTTP downgrades, loopback and private IPs", async () => {
    const publicLookup = vi.fn(async (host: string) => {
      if (host === "private.example") return [{ address: "10.0.0.5", family: 4 }];
      if (host === "loop.example") return [{ address: "127.0.0.1", family: 4 }];
      return [{ address: "93.184.216.34", family: 4 }];
    });

    const hops: string[] = [];
    const okFetch = vi.fn<typeof globalThis.fetch>(async (input) => {
      const url = String(input);
      hops.push(url);
      if (hops.length === 1) {
        return new Response(null, {
          status: 302,
          headers: { location: "https://mirror1.mediathekview.de/Filmliste-akt.xz" },
        });
      }
      if (hops.length === 2) {
        return new Response(null, {
          status: 302,
          headers: { location: "https://mirror2.mediathekview.de/Filmliste-akt.xz" },
        });
      }
      return new Response("ok", { status: 200 });
    });

    const res = await fetchWithSafeRedirects(
      "https://verteiler.mediathekview.de/Filmliste-akt.xz",
      {},
      { fetchImpl: okFetch, lookupHost: publicLookup }
    );
    expect(res.status).toBe(200);
    expect(hops).toHaveLength(3);

    // Block HTTP downgrade on redirect
    const downgradeFetch = vi.fn<typeof globalThis.fetch>(
      async () =>
        new Response(null, {
          status: 302,
          headers: { location: "http://mirror.mediathekview.de/Filmliste-akt.xz" },
        })
    );
    await expect(
      fetchWithSafeRedirects(
        "https://verteiler.mediathekview.de/Filmliste-akt.xz",
        {},
        { fetchImpl: downgradeFetch, lookupHost: publicLookup }
      )
    ).rejects.toThrow("Blocked non-HTTPS");

    // Block private RFC1918 redirect target
    const privateFetch = vi.fn<typeof globalThis.fetch>(
      async () =>
        new Response(null, {
          status: 302,
          headers: { location: "https://private.example/Filmliste-akt.xz" },
        })
    );
    await expect(
      fetchWithSafeRedirects(
        "https://verteiler.mediathekview.de/Filmliste-akt.xz",
        {},
        { fetchImpl: privateFetch, lookupHost: publicLookup }
      )
    ).rejects.toThrow("Blocked private/loopback");

    // Block loopback host
    await expect(
      fetchWithSafeRedirects(
        "https://localhost/Filmliste-akt.xz",
        {},
        { fetchImpl: okFetch, lookupHost: publicLookup }
      )
    ).rejects.toThrow("Blocked loopback");

    // Block hex-encoded IPv4-mapped IPv6, NAT64, site-local, ULA, link-local and reserved IPv4
    const blockedIps = [
      { address: "::ffff:7f00:1", family: 6 },
      { address: "0:0:0:0:0:ffff:127.0.0.1", family: 6 },
      { address: "0000::1", family: 6 },
      { address: "64:ff9b::10.0.0.1", family: 6 },
      { address: "fec0::1", family: 6 },
      { address: "fc00::1", family: 6 },
      { address: "fe80::1", family: 6 },
      { address: "198.18.0.1", family: 4 },
    ];
    for (const addr of blockedIps) {
      await expect(
        fetchWithSafeRedirects(
          "https://verteiler.mediathekview.de/Filmliste-akt.xz",
          {},
          {
            fetchImpl: vi.fn<typeof globalThis.fetch>(async () => new Response("ok")),
            lookupHost: async () => [addr],
          }
        )
      ).rejects.toThrow("Blocked private/loopback");
    }

    // Allow public IPv6 target
    const ipv6Ok = await fetchWithSafeRedirects(
      "https://verteiler.mediathekview.de/Filmliste-akt.xz",
      {},
      {
        fetchImpl: vi.fn<typeof globalThis.fetch>(async () => new Response("ok", { status: 200 })),
        lookupHost: async () => [{ address: "2606:2800:220:1:248:1893:25c8:1946", family: 6 }],
      }
    );
    expect(ipv6Ok.status).toBe(200);
  });
});

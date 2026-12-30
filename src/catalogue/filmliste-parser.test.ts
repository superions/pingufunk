import { spawnSync } from "node:child_process";
import { Readable } from "node:stream";
import { describe, expect, it, vi } from "vitest";
import {
  parseFilmlisteDuration,
  parseFilmlisteHeaderDate,
  parseFilmlisteJsonStream,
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
      catalogueUpdatedAt: Math.floor(Date.UTC(2026, 11, 5, 10, 0, 0) / 1000),
      urlVideoHd: "https://cdn.ard.example/tatort/morgen-1080.mp4",
      urlVideoLow: "https://cdn.ard.example/tatort/morgen-480.mp4",
      urlSubtitle: "https://cdn.ard.example/sub.ttml",
      geo: "DE",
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
      "https://liste.mediathekview.de/Filmliste-akt.xz",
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
        "https://liste.mediathekview.de/Filmliste-akt.xz",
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
        "https://liste.mediathekview.de/Filmliste-akt.xz",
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
          "https://liste.mediathekview.de/Filmliste-akt.xz",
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
      "https://liste.mediathekview.de/Filmliste-akt.xz",
      {},
      {
        fetchImpl: vi.fn<typeof globalThis.fetch>(async () => new Response("ok", { status: 200 })),
        lookupHost: async () => [{ address: "2606:2800:220:1:248:1893:25c8:1946", family: 6 }],
      }
    );
    expect(ipv6Ok.status).toBe(200);
  });

  it("sanitizes out-of-INT4 timestamps, durations, oversized sizes, and NUL bytes", async () => {
    const json = [
      "{",
      '  "Filmliste": ["05.12.2026, 12:00", "05.12.2026, 10:00", "3", "MSearch", "id"],',
      '  "X": ["ARD","Doku","Year 2204 Fallback","01.12.2026","20:15:00","00:45:00","900","Text\u0000Clean","https://cdn.ard.example/fallback.mp4","https://www.ardmediathek.de/1","","","","","","","7414292700","","DE","false"],',
      '  "X": ["ARD","Doku","Year 2204 Both\u0000","13.12.2204","18:45:00","00:30:00","999999999999","Huge size + bogus future date","https://cdn.ard.example/both2204.mp4","https://www.ardmediathek.de/2","","","","","","","7414292700","","DE","false"],',
      '  "X": ["ARD","Doku","Bogus Duration","01.12.2026","20:15:00","9999999999","100","Overflow duration","https://cdn.ard.example/overflow-dur.mp4","https://www.ardmediathek.de/3","","","","","","","1796152500","","DE","false"]',
      "}",
    ].join("\n");

    const entries = [];
    for await (const entry of parseFilmlisteJsonStream(
      (async function* () {
        yield json;
      })(),
      { minDurationSeconds: 120 }
    )) {
      entries.push(entry);
    }

    // Overflowing duration parses to 0 and is filtered out by minDurationSeconds=120.
    expect(entries).toHaveLength(2);
    // Out-of-INT4 datumL (7414292700) falls back to DD.MM.YYYY dateStr in Europe/Berlin (CET = UTC+1 in Dec).
    expect(entries[0]).toMatchObject({
      title: "Year 2204 Fallback",
      description: "TextClean",
      broadcastAt: Math.floor(Date.UTC(2026, 11, 1, 19, 15, 0) / 1000),
      size: 900 * 1024 * 1024,
      geo: "DE",
    });
    // Year 2204 in both datumL and dateStr sanitizes to 0 (never overflows INT4 or clamps to 2038).
    expect(entries[1]).toMatchObject({
      title: "Year 2204 Both",
      broadcastAt: 0,
      size: 0,
    });
    expect(parseFilmlisteDuration("9999999999")).toBe(0);
    expect(parseFilmlisteHeaderDate("13.12.2204, 18:45")).toBeNull();
  });

  it("handles Europe/Berlin CET & CEST fallback dates, UTC header Filmliste[1], Geo col 18, and distinct urlVideoLow-only IDs (R2.2b)", async () => {
    const json = [
      "{",
      '  "Filmliste": ["15.07.2026, 22:00", "15.07.2026, 20:00", "3", "MSearch", "id"],',
      '  "X": ["ORF","Krimi","Sommerfolge","15.07.2026","20:15:00","00:45:00","800","CEST-Test","https://cdn.orf.example/sommer.mp4","https://on.orf.at/1","","","","","","","invalid-datumL","","AT","true"],',
      '  "X": ["SRF","Doku","Nur Low A","01.12.2026","20:15:00","00:30:00","300","Low A","","https://www.srf.ch/1","","","https://cdn.srf.example/low-a.mp4","","","","1796152500","","CH","false"],',
      '  "X": ["SRF","Doku","Nur Low A","01.12.2026","20:15:00","00:30:00","300","Low B","","https://www.srf.ch/2","","","https://cdn.srf.example/low-b.mp4","","","","1796152500","","DE-AT-CH","false"]',
      "}",
    ].join("\n");

    const entries = [];
    for await (const entry of parseFilmlisteJsonStream(
      (async function* () {
        yield json;
      })(),
      { minDurationSeconds: 120 }
    )) {
      entries.push(entry);
    }

    expect(entries).toHaveLength(3);
    // Header UTC Filmliste[1] = 20:00Z (not 22:00 CEST local Filmliste[0]).
    expect(entries[0].catalogueUpdatedAt).toBe(Math.floor(Date.UTC(2026, 6, 15, 20, 0, 0) / 1000));
    // Fallback broadcastAt in July (CEST = UTC+2): 20:15 Europe/Berlin -> 18:15 UTC.
    expect(entries[0].broadcastAt).toBe(Math.floor(Date.UTC(2026, 6, 15, 18, 15, 0) / 1000));
    expect(entries[0].geo).toBe("AT");

    // Two rows with identical channel/topic/title but distinct urlVideoLow-only URLs get distinct IDs & Geo codes.
    expect(entries[1].geo).toBe("CH");
    expect(entries[2].geo).toBe("DE-AT-CH");
    expect(entries[1].id).not.toBe(entries[2].id);
  });

  it("terminates xz cleanly without unhandledRejection when the consumer aborts mid-stream", async () => {
    const rows: string[] = [
      "{",
      '  "Filmliste": ["05.12.2026, 12:00", "05.12.2026, 10:00", "3", "MSearch", "id"],',
    ];
    for (let i = 0; i < 400; i++) {
      const comma = i < 399 ? "," : "";
      rows.push(
        `  "X": ["ARD","Topic","Title ${i}","01.12.2026","20:15:00","00:30:00","400","${"x".repeat(256)}","https://cdn.ard.example/item-${i}.mp4","https://www.ardmediathek.de/${i}","","","","","","","1796152500","","DE","false"]${comma}`
      );
    }
    rows.push("}");
    const compressed = compressXz(rows.join("\n"));

    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);
    try {
      await expect(
        (async () => {
          let seen = 0;
          for await (const _entry of parseFilmlisteXzStream(Readable.from([compressed]), {
            minDurationSeconds: 120,
          })) {
            seen++;
            if (seen === 1) {
              throw new Error("Simulated downstream store abort");
            }
          }
        })()
      ).rejects.toThrow("Simulated downstream store abort");
      // Allow any async child close/SIGPIPE events to settle.
      await new Promise((resolve) => setTimeout(resolve, 150));
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });
});

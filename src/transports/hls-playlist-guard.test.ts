import { afterEach, describe, expect, it, vi } from "vitest";
import * as http from "node:http";
import { SourceDownloadError } from "@/lib/download-failure";
import { assertSafeHlsPlaylistTree } from "./hls-playlist-guard";

const cleanupServers: http.Server[] = [];

async function startPlaylistServer(
  handler: http.RequestListener
): Promise<{ baseUrl: string; server: http.Server }> {
  const server = http.createServer(handler);
  cleanupServers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("Failed to bind server");
  return { baseUrl: `http://127.0.0.1:${addr.port}`, server };
}

afterEach(async () => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  await Promise.all(
    cleanupServers.splice(0).map(
      (server) =>
        new Promise<void>((resolve) => {
          server.closeAllConnections();
          server.close(() => resolve());
        })
    )
  );
});

describe("assertSafeHlsPlaylistTree fail-closed SSRF guard", () => {
  it("allows valid master -> child variant + audio playlists referencing safe segments", async () => {
    const publicLookup = vi.fn(async () => [{ address: "93.184.216.34", family: 4 }]);
    const { baseUrl } = await startPlaylistServer((req, res) => {
      if (req.url === "/master.m3u8") {
        res.writeHead(200, { "Content-Type": "application/vnd.apple.mpegurl" });
        res.end(
          [
            "#EXTM3U",
            '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="Deutsch",URI="audio.m3u8"',
            '#EXT-X-STREAM-INF:BANDWIDTH=3000000,AUDIO="aud"',
            "video.m3u8",
          ].join("\n")
        );
        return;
      }
      if (req.url === "/video.m3u8" || req.url === "/audio.m3u8") {
        res.writeHead(200, { "Content-Type": "application/vnd.apple.mpegurl" });
        res.end(
          [
            "#EXTM3U",
            "#EXT-X-TARGETDURATION:10",
            "#EXT-X-OATCLS-SCTE35:/DA0AAAAAAAA///wBQb+cr0AUAAeAhxDVUVJSAAAjn/PAAGlmbAICAAAAAAso+V5AP8=",
            '#EXT-X-DATERANGE:ID="1",X-SECURITY="none"',
            '#EXT-X-MAP:URI="init.mp4"',
            "#EXTINF:10,",
            "seg0.m4s",
            "#EXT-X-ENDLIST",
          ].join("\n")
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });

    await expect(
      assertSafeHlsPlaylistTree(`${baseUrl}/master.m3u8`, undefined, { lookupHost: publicLookup })
    ).resolves.toBeUndefined();
  });

  it("blocks private/metadata/file/parser-differential/DNS-rebinding URIs across segments, keys, maps, LL-HLS, and nested variants", async () => {
    const responses = new Map<string, string>();
    const { baseUrl } = await startPlaylistServer((req, res) => {
      const body = responses.get(req.url ?? "");
      if (body === undefined) {
        res.writeHead(404);
        res.end();
        return;
      }
      res.writeHead(200, { "Content-Type": "application/vnd.apple.mpegurl" });
      res.end(body);
    });

    const badCases: Array<[string, string]> = [
      ["metadata segment", "#EXTM3U\n#EXTINF:10,\nhttp://169.254.169.254/latest/meta-data/\n"],
      [
        "EXT-X-KEY metadata",
        '#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI="http://169.254.169.254/key"\n#EXTINF:10,\nseg0.ts\n',
      ],
      [
        "EXT-X-KEY local file",
        '#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI="file:///etc/passwd"\n#EXTINF:10,\nseg0.ts\n',
      ],
      [
        "EXT-X-MAP RFC1918",
        '#EXTM3U\n#EXT-X-MAP:URI="http://10.0.0.5/init.mp4"\n#EXTINF:10,\nseg0.m4s\n',
      ],
      [
        "LL-HLS EXT-X-PART private",
        '#EXTM3U\n#EXT-X-PART:DURATION=1,URI="http://192.168.1.10/part.m4s"\n',
      ],
      [
        "LL-HLS EXT-X-PRELOAD-HINT private",
        '#EXTM3U\n#EXT-X-PRELOAD-HINT:TYPE=PART,URI="http://172.16.0.1/hint.m4s"\n',
      ],
      [
        "lowercase uri= parser differential",
        '#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,uri="http://169.254.169.254/key"\n',
      ],
      [
        "bare CR line-separator smuggling",
        "#EXTM3U\r#EXT-X-TARGETDURATION:10\r#EXTINF:10,\rhttp://169.254.169.254/latest/meta-data/\r#EXT-X-ENDLIST\r",
      ],
      [
        "CR smuggling inside comment line",
        "#EXTM3U\n# benign\rhttp://169.254.169.254/latest/meta-data/\n",
      ],
      [
        "Unicode line separator U+2028 smuggling",
        "#EXTM3U\n# benign\u2028http://169.254.169.254/latest/meta-data/\n",
      ],
      [
        "duplicate URI= attribute smuggling",
        '#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI="http://169.254.169.254/key",URI="https://public.example/decoy.key"\n',
      ],
      [
        "decoy URI= plus lowercase uri=",
        '#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI="https://public.example/decoy.key",uri="http://169.254.169.254/key"\n',
      ],
      [
        "quote-desync plus decoy URI=",
        '#EXTM3U\n#EXT-X-KEY:METHOD="AES-128,URI="http://169.254.169.254/key",X=",URI="https://public.example/decoy.key"\n',
      ],
      [
        "EXT-X-CONTENT-STEERING SERVER-URI metadata",
        '#EXTM3U\n#EXT-X-CONTENT-STEERING:SERVER-URI="http://169.254.169.254/steering.json"\n',
      ],
    ];

    for (let i = 0; i < badCases.length; i++) {
      const [label, playlist] = badCases[i];
      const pathname = `/bad-${i}.m3u8`;
      responses.set(pathname, playlist);
      await expect(assertSafeHlsPlaylistTree(`${baseUrl}${pathname}`), label).rejects.toThrow(
        new SourceDownloadError("Blocked download target")
      );
    }

    // Nested variant playlist pointing to cloud metadata IP is caught via child inspection.
    responses.set(
      "/nested-master.m3u8",
      "#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1000\nnested-child.m3u8\n"
    );
    responses.set("/nested-child.m3u8", "#EXTM3U\n#EXTINF:10,\nhttp://169.254.169.254/secret.ts\n");
    await expect(assertSafeHlsPlaylistTree(`${baseUrl}/nested-master.m3u8`)).rejects.toThrow(
      new SourceDownloadError("Blocked download target")
    );

    // DNS rebinding on a public-looking segment hostname is caught fail-closed.
    responses.set("/rebind.m3u8", "#EXTM3U\n#EXTINF:10,\nhttps://rebind.attacker.example/seg.ts\n");
    await expect(
      assertSafeHlsPlaylistTree(`${baseUrl}/rebind.m3u8`, undefined, {
        lookupHost: async () => [{ address: "169.254.169.254", family: 4 }],
      })
    ).rejects.toThrow(new SourceDownloadError("Blocked download target"));
  });

  it("fails closed on HTTP 302 redirects, non-200 errors, invalid playlists, depth/count bombs, and timeouts", async () => {
    let redirectTargetHit = false;
    const { baseUrl } = await startPlaylistServer((req, res) => {
      if (req.url === "/redirect.m3u8") {
        res.writeHead(302, { Location: `${baseUrl}/redirect-target.m3u8` });
        res.end();
        return;
      }
      if (req.url === "/redirect-target.m3u8") {
        redirectTargetHit = true;
        res.writeHead(200);
        res.end("#EXTM3U\n#EXTINF:10,\nseg0.ts\n");
        return;
      }
      if (req.url === "/error500.m3u8") {
        res.writeHead(500);
        res.end("Internal Server Error");
        return;
      }
      if (req.url === "/not-hls.m3u8") {
        res.writeHead(200);
        res.end("<html>not a playlist</html>");
        return;
      }
      if (req.url === "/deep0.m3u8") {
        res.writeHead(200);
        res.end("#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1000\ndeep1.m3u8\n");
        return;
      }
      if (req.url === "/deep1.m3u8") {
        res.writeHead(200);
        res.end("#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1000\ndeep2.m3u8\n");
        return;
      }
      if (req.url === "/deep2.m3u8") {
        res.writeHead(200);
        res.end("#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1000\ndeep3.m3u8\n");
        return;
      }
      if (req.url === "/slow.m3u8") {
        // Deliberately hang until fetchTimeoutMs fires.
        return;
      }
      res.writeHead(404);
      res.end();
    });

    await expect(assertSafeHlsPlaylistTree(`${baseUrl}/redirect.m3u8`)).rejects.toThrow(
      new SourceDownloadError("Blocked download target")
    );
    expect(redirectTargetHit).toBe(false);

    await expect(assertSafeHlsPlaylistTree(`${baseUrl}/error500.m3u8`)).rejects.toThrow(
      new SourceDownloadError("Blocked download target")
    );
    await expect(assertSafeHlsPlaylistTree(`${baseUrl}/not-hls.m3u8`)).rejects.toThrow(
      new SourceDownloadError("Blocked download target")
    );
    // Depth-3 nesting exceeds maxDepth=2 and fails closed without ignoring uninspected children.
    await expect(
      assertSafeHlsPlaylistTree(`${baseUrl}/deep0.m3u8`, undefined, { maxDepth: 2 })
    ).rejects.toThrow(new SourceDownloadError("Blocked download target"));
    // Timeout fails closed.
    await expect(
      assertSafeHlsPlaylistTree(`${baseUrl}/slow.m3u8`, undefined, {
        fetchTimeoutMs: 60,
        overallTimeoutMs: 120,
      })
    ).rejects.toThrow(new SourceDownloadError("Blocked download target"));
  });

  it("allows legitimate long-form media playlists (>8192 lines, <1 MiB) and aborts sibling child workers immediately on failure", async () => {
    const longSegments = Array.from({ length: 4500 }, (_, idx) => `#EXTINF:2,\nseg${idx}.m4s`).join(
      "\n"
    );
    const longPlaylist = `#EXTM3U\n#EXT-X-TARGETDURATION:2\n${longSegments}\n#EXT-X-ENDLIST\n`;
    expect(longPlaylist.split("\n").length).toBeGreaterThan(9000);

    let siblingAborted = false;
    const { baseUrl } = await startPlaylistServer((req, res) => {
      if (req.url === "/long.m3u8") {
        res.writeHead(200, { "Content-Type": "application/vnd.apple.mpegurl" });
        res.end(longPlaylist);
        return;
      }
      if (req.url === "/master-cancel.m3u8") {
        res.writeHead(200, { "Content-Type": "application/vnd.apple.mpegurl" });
        res.end(
          [
            "#EXTM3U",
            "#EXT-X-STREAM-INF:BANDWIDTH=1000",
            "bad-child.m3u8",
            "#EXT-X-STREAM-INF:BANDWIDTH=2000",
            "slow-sibling.m3u8",
          ].join("\n")
        );
        return;
      }
      if (req.url === "/bad-child.m3u8") {
        res.writeHead(200);
        res.end("#EXTM3U\n#EXTINF:10,\nhttp://169.254.169.254/secret.ts\n");
        return;
      }
      if (req.url === "/slow-sibling.m3u8") {
        req.on("close", () => {
          siblingAborted = true;
        });
        return;
      }
      res.writeHead(404);
      res.end();
    });

    await expect(assertSafeHlsPlaylistTree(`${baseUrl}/long.m3u8`)).resolves.toBeUndefined();

    const started = Date.now();
    await expect(
      assertSafeHlsPlaylistTree(`${baseUrl}/master-cancel.m3u8`, undefined, {
        fetchTimeoutMs: 5_000,
        overallTimeoutMs: 5_000,
      })
    ).rejects.toThrow(new SourceDownloadError("Blocked download target"));
    expect(Date.now() - started).toBeLessThan(1_000);
    await vi.waitFor(() => expect(siblingAborted).toBe(true), { timeout: 1_000 });
  });

  it("allows realistic 40-child ARTE/ZDF multi-language master playlists (<=96) while rejecting >96 bombs and bare-URI unknown tags", async () => {
    const childLines = (count: number) =>
      Array.from(
        { length: count },
        (_, i) => `#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subs",NAME="L${i}",URI="sub-${i}.m3u8"`
      ).join("\n");

    const { baseUrl } = await startPlaylistServer((req, res) => {
      if (req.url === "/master-40.m3u8") {
        res.writeHead(200);
        res.end(`#EXTM3U\n${childLines(40)}\n`);
        return;
      }
      if (req.url === "/master-100.m3u8") {
        res.writeHead(200);
        res.end(`#EXTM3U\n${childLines(100)}\n`);
        return;
      }
      if (req.url === "/bare-unknown-http.m3u8") {
        res.writeHead(200);
        res.end("#EXTM3U\n#EXT-X-CUSTOM-FETCH:http://127.0.0.1/secret\n#EXTINF:5,\nseg.ts\n");
        return;
      }
      if (req.url === "/bare-unknown-file.m3u8") {
        res.writeHead(200);
        res.end("#EXTM3U\n#EXT-X-CUSTOM-FETCH:file:///etc/passwd\n#EXTINF:5,\nseg.ts\n");
        return;
      }
      if (req.url === "/bare-unknown-query.m3u8") {
        res.writeHead(200);
        res.end("#EXTM3U\n#EXT-X-CUSTOM-FETCH:http://127.0.0.1/secret?a=1\n#EXTINF:5,\nseg.ts\n");
        return;
      }
      if (req.url === "/bare-unknown-file-query.m3u8") {
        res.writeHead(200);
        res.end("#EXTM3U\n#EXT-X-CUSTOM-FETCH:file:///etc/passwd?a=1\n#EXTINF:5,\nseg.ts\n");
        return;
      }
      if (req.url?.startsWith("/sub-")) {
        res.writeHead(200);
        res.end("#EXTM3U\n#EXTINF:5,\nseg.vtt\n#EXT-X-ENDLIST\n");
        return;
      }
      res.writeHead(404);
      res.end();
    });

    await expect(assertSafeHlsPlaylistTree(`${baseUrl}/master-40.m3u8`)).resolves.toBeUndefined();
    await expect(assertSafeHlsPlaylistTree(`${baseUrl}/master-100.m3u8`)).rejects.toThrow(
      new SourceDownloadError("Blocked download target")
    );
    await expect(assertSafeHlsPlaylistTree(`${baseUrl}/bare-unknown-http.m3u8`)).rejects.toThrow(
      new SourceDownloadError("Blocked download target")
    );
    await expect(assertSafeHlsPlaylistTree(`${baseUrl}/bare-unknown-file.m3u8`)).rejects.toThrow(
      new SourceDownloadError("Blocked download target")
    );
    await expect(assertSafeHlsPlaylistTree(`${baseUrl}/bare-unknown-query.m3u8`)).rejects.toThrow(
      new SourceDownloadError("Blocked download target")
    );
    await expect(
      assertSafeHlsPlaylistTree(`${baseUrl}/bare-unknown-file-query.m3u8`)
    ).rejects.toThrow(new SourceDownloadError("Blocked download target"));
  });

  it("routes playlist inspection through a configured HTTP proxy and still blocks private URIs inside proxied manifests", async () => {
    const seenProxyUrls: string[] = [];
    const proxy = await startPlaylistServer((req, res) => {
      seenProxyUrls.push(req.url ?? "");
      if (req.url === "http://cdn.orf.example/safe-master.m3u8") {
        res.writeHead(200, { "Content-Type": "application/vnd.apple.mpegurl" });
        res.end("#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=2000000\nvideo.m3u8\n");
        return;
      }
      if (req.url === "http://cdn.orf.example/video.m3u8") {
        res.writeHead(200, { "Content-Type": "application/vnd.apple.mpegurl" });
        res.end("#EXTM3U\n#EXTINF:6,\nhttps://cdn.orf.example/seg0.ts\n#EXT-X-ENDLIST\n");
        return;
      }
      if (req.url === "http://cdn.orf.example/evil-master.m3u8") {
        res.writeHead(200, { "Content-Type": "application/vnd.apple.mpegurl" });
        res.end("#EXTM3U\n#EXTINF:6,\nhttp://169.254.169.254/latest/meta-data/\n#EXT-X-ENDLIST\n");
        return;
      }
      res.writeHead(404);
      res.end();
    });

    await expect(
      assertSafeHlsPlaylistTree("http://cdn.orf.example/safe-master.m3u8", undefined, {
        proxyUrl: proxy.baseUrl,
      })
    ).resolves.toBeUndefined();
    expect(seenProxyUrls).toEqual([
      "http://cdn.orf.example/safe-master.m3u8",
      "http://cdn.orf.example/video.m3u8",
    ]);

    await expect(
      assertSafeHlsPlaylistTree("http://cdn.orf.example/evil-master.m3u8", undefined, {
        proxyUrl: proxy.baseUrl,
      })
    ).rejects.toThrow(new SourceDownloadError("Blocked download target"));
  });
});

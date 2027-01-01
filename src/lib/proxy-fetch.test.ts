import * as http from "node:http";
import * as net from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { redactText } from "./logger";
import { parseProxyUrl, proxiedFetch } from "./proxy-fetch";
import { fetchWithRetry } from "./fetch-retry";
import { SsrfBlockedError } from "./ip-safety";
import {
  buildYtdlpProxySpawn,
  inferProxyScopeForUrl,
  proxyScopeForSourceModule,
} from "./proxy-routing";

const cleanupServers: Array<() => Promise<void>> = [];

async function startHttpServer(handler: http.RequestListener): Promise<{
  port: number;
  url: string;
  server: http.Server;
}> {
  const server = http.createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("Failed to bind HTTP server");
  cleanupServers.push(
    () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      })
  );
  return { port: addr.port, url: `http://127.0.0.1:${addr.port}`, server };
}

async function startTcpServer(
  handler: (socket: net.Socket) => void
): Promise<{ port: number; server: net.Server }> {
  const activeSockets = new Set<net.Socket>();
  const server = net.createServer((socket) => {
    activeSockets.add(socket);
    socket.once("close", () => activeSockets.delete(socket));
    handler(socket);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("Failed to bind TCP server");
  cleanupServers.push(
    () =>
      new Promise<void>((resolve) => {
        for (const s of activeSockets) s.destroy();
        server.close(() => resolve());
      })
  );
  return { port: addr.port, server };
}

afterEach(async () => {
  vi.restoreAllMocks();
  while (cleanupServers.length > 0) {
    await cleanupServers.pop()!();
  }
});

describe("proxy-fetch & proxy-routing contracts", () => {
  it("validates supported proxy URLs, registers credentials for log redaction, and rejects unsafe syntax", () => {
    const plain = parseProxyUrl("socks5h://proxy.example:1080");
    expect(plain).toMatchObject({
      protocol: "socks5h:",
      hostname: "proxy.example",
      port: 1080,
      hasCredentials: false,
    });

    const authed = parseProxyUrl("http://alice:SuperSecretProxyPwd99@proxy.example:3128");
    expect(authed).toMatchObject({
      protocol: "http:",
      hostname: "proxy.example",
      port: 3128,
      username: "alice",
      password: "SuperSecretProxyPwd99",
      hasCredentials: true,
    });
    expect(redactText("failed via SuperSecretProxyPwd99")).not.toContain("SuperSecretProxyPwd99");

    for (const bad of [
      "",
      "file:///etc/passwd",
      "ftp://proxy.example:21",
      "socks4://proxy.example:1080",
      "socks4a://proxy.example:1080",
      "http://proxy.example:8080/ bad",
      'http://proxy.example:8080/"quote',
      "http://proxy.example:8080/\nnewline",
      "socks5h://proxy.example:99999",
    ]) {
      expect(() => parseProxyUrl(bad), bad).toThrow("Unsupported proxy configuration");
    }

    // URL-encoded password forms are redacted individually alongside decoded passwords.
    parseProxyUrl("http://bob:Encoded%40Secret99@proxy.example:3128");
    expect(redactText("raw Encoded%40Secret99 leak")).not.toContain("Encoded%40Secret99");
    expect(redactText("decoded Encoded@Secret99 leak")).not.toContain("Encoded@Secret99");
  });

  it("infers per-broadcaster proxy scopes and isolates authenticated yt-dlp proxy credentials to env only", () => {
    expect(inferProxyScopeForUrl("https://on.orf.at/video/123")).toBe("orf");
    expect(inferProxyScopeForUrl("https://orfvod.apa.net/stream.m3u8")).toBe("orf");
    expect(inferProxyScopeForUrl("https://www.srf.ch/play/tv")).toBe("srf");
    expect(inferProxyScopeForUrl("srgssr:urn:rts:video:12345")).toBe("srf");
    expect(inferProxyScopeForUrl("https://rr1---sn-abc.googlevideo.com/videoplayback")).toBe(
      "youtube"
    );
    expect(inferProxyScopeForUrl("https://mediathek.ard.de/video.mp4")).toBe("default");

    expect(buildYtdlpProxySpawn(null)).toEqual({ args: [], env: {} });
    expect(buildYtdlpProxySpawn("socks5h://proxy.internal:1080")).toEqual({
      args: ["--proxy", "socks5h://proxy.internal:1080"],
      env: {},
    });
    const authedSpawn = buildYtdlpProxySpawn("http://user:s3cr3t@proxy.internal:8080");
    expect(authedSpawn.args).toEqual([]);
    expect(authedSpawn.env).toEqual({
      HTTP_PROXY: "http://user:s3cr3t@proxy.internal:8080",
      HTTPS_PROXY: "http://user:s3cr3t@proxy.internal:8080",
      ALL_PROXY: "http://user:s3cr3t@proxy.internal:8080",
    });
  });

  it("routes HTTP requests through a real HTTP proxy with Basic Proxy-Authorization, redirect modes, and AbortSignal", async () => {
    let seenProxyAuth: string | undefined;
    let seenTargetUrl: string | undefined;

    const proxy = await startHttpServer((req, res) => {
      seenProxyAuth = req.headers["proxy-authorization"];
      seenTargetUrl = req.url;
      if (seenProxyAuth !== `Basic ${Buffer.from("bob:p@ssword").toString("base64")}`) {
        res.writeHead(407, { "Proxy-Authenticate": 'Basic realm="test"' });
        res.end("Proxy Auth Required");
        return;
      }
      if (req.url?.includes("/redirect")) {
        res.writeHead(302, { Location: "http://example.invalid/next" });
        res.end();
        return;
      }
      if (req.url?.includes("/slow")) {
        // Keep connection open until aborted
        return;
      }
      res.writeHead(200, { "Content-Type": "text/plain", "X-Via-Proxy": "yes" });
      res.end("proxied-ok");
    });

    const proxyUrl = `http://bob:p%40ssword@127.0.0.1:${proxy.port}`;

    const ok = await proxiedFetch("http://media.example.invalid/file.m3u8", {}, proxyUrl);
    expect(ok.status).toBe(200);
    expect(ok.headers.get("x-via-proxy")).toBe("yes");
    expect(await ok.text()).toBe("proxied-ok");
    expect(seenTargetUrl).toBe("http://media.example.invalid/file.m3u8");

    // redirect: "manual" returns the 302 response cleanly without following.
    const manual = await proxiedFetch(
      "http://media.example.invalid/redirect",
      { redirect: "manual" },
      proxyUrl
    );
    expect(manual.status).toBe(302);
    expect(manual.headers.get("location")).toBe("http://example.invalid/next");

    // redirect: "error" rejects 3xx responses fail-closed.
    await expect(
      proxiedFetch("http://media.example.invalid/redirect", { redirect: "error" }, proxyUrl)
    ).rejects.toThrow(/Redirect blocked/i);

    // AbortSignal cancels an in-flight proxied request promptly.
    const controller = new AbortController();
    setTimeout(() => controller.abort(new Error("cancelled")), 40);
    await expect(
      proxiedFetch("http://media.example.invalid/slow", { signal: controller.signal }, proxyUrl)
    ).rejects.toThrow(/cancelled|abort/i);
  });

  it("tunnels HTTP requests over a real SOCKS5h proxy with remote hostname (ATYP 0x03) and RFC 1929 authentication", async () => {
    const upstream = await startHttpServer((req, res) => {
      res.writeHead(200, { "Content-Type": "text/plain" });
      res.end(`socks-ok:${req.url}:${req.headers["x-test"] ?? ""}`);
    });

    let capturedHost = "";
    let capturedPort = 0;
    let capturedUser = "";
    let capturedPass = "";

    const socks = await startTcpServer((client) => {
      let stage: "greeting" | "auth" | "connect" | "pipe" = "greeting";
      let upstreamSocket: net.Socket | null = null;
      let buf = Buffer.alloc(0);

      client.on("data", (chunk: Buffer) => {
        if (stage === "pipe") {
          upstreamSocket?.write(chunk);
          return;
        }
        buf = Buffer.concat([buf, chunk]);
        if (stage === "greeting" && buf.length >= 2) {
          const nMethods = buf[1];
          if (buf.length < 2 + nMethods) return;
          const methods = buf.subarray(2, 2 + nMethods);
          buf = buf.subarray(2 + nMethods);
          if (methods.includes(0x02)) {
            stage = "auth";
            client.write(Buffer.from([0x05, 0x02]));
          } else {
            client.write(Buffer.from([0x05, 0xff]));
            client.end();
            return;
          }
        }
        if (stage === "auth" && buf.length >= 2) {
          const uLen = buf[1];
          if (buf.length < 2 + uLen + 1) return;
          const pLen = buf[2 + uLen];
          if (buf.length < 3 + uLen + pLen) return;
          capturedUser = buf.subarray(2, 2 + uLen).toString("utf8");
          capturedPass = buf.subarray(3 + uLen, 3 + uLen + pLen).toString("utf8");
          buf = buf.subarray(3 + uLen + pLen);
          if (capturedUser === "socksuser" && capturedPass === "sockspass") {
            stage = "connect";
            client.write(Buffer.from([0x01, 0x00]));
          } else {
            client.write(Buffer.from([0x01, 0x01]));
            client.end();
            return;
          }
        }
        if (stage === "connect" && buf.length >= 5) {
          const atyp = buf[3];
          if (atyp !== 0x03) {
            client.end();
            return;
          }
          const hostLen = buf[4];
          if (buf.length < 5 + hostLen + 2) return;
          capturedHost = buf.subarray(5, 5 + hostLen).toString("utf8");
          capturedPort = buf.readUInt16BE(5 + hostLen);
          const trailing = buf.subarray(7 + hostLen);
          buf = Buffer.alloc(0);
          stage = "pipe";
          upstreamSocket = net.connect(upstream.port, "127.0.0.1", () => {
            client.write(Buffer.from([0x05, 0x00, 0x00, 0x01, 127, 0, 0, 1, 0, 0]));
            if (trailing.length > 0) upstreamSocket?.write(trailing);
          });
          upstreamSocket.on("data", (d) => client.write(d));
          upstreamSocket.on("end", () => client.end());
          client.on("end", () => upstreamSocket?.end());
        }
      });
    });

    const ok = await proxiedFetch(
      `http://remote.orf.example:${upstream.port}/manifest.m3u8`,
      { headers: { "X-Test": "pingufunk" } },
      `socks5h://socksuser:sockspass@127.0.0.1:${socks.port}`
    );
    expect(ok.status).toBe(200);
    expect(await ok.text()).toBe("socks-ok:/manifest.m3u8:pingufunk");
    expect(capturedHost).toBe("remote.orf.example");
    expect(capturedPort).toBe(upstream.port);
    expect(capturedUser).toBe("socksuser");
    expect(capturedPass).toBe("sockspass");

    // Wrong SOCKS5 credentials fail closed.
    await expect(
      proxiedFetch(
        `http://remote.orf.example:${upstream.port}/manifest.m3u8`,
        {},
        `socks5h://socksuser:wrongpass@127.0.0.1:${socks.port}`
      )
    ).rejects.toThrow(/authentication failed/i);
  });

  it("sends HTTP CONNECT with Proxy-Authorization for HTTPS targets and fails closed on non-200 CONNECT", async () => {
    let seenMethod = "";
    let seenAuthority = "";
    let seenProxyAuth = "";
    const connectProxy = await startHttpServer((_req, res) => {
      res.writeHead(405);
      res.end();
    });
    connectProxy.server.on("connect", (req, clientSocket) => {
      seenMethod = req.method ?? "";
      seenAuthority = req.url ?? "";
      seenProxyAuth = String(req.headers["proxy-authorization"] ?? "");
      clientSocket.write("HTTP/1.1 407 Proxy Authentication Required\r\n\r\n");
      clientSocket.end();
    });

    await expect(
      proxiedFetch(
        "https://secure.orf.example/video.m3u8",
        {},
        `http://alice:connectpass@127.0.0.1:${connectProxy.port}`
      )
    ).rejects.toThrow(/CONNECT failed with status 407/);
    expect(seenMethod).toBe("CONNECT");
    expect(seenAuthority).toBe("secure.orf.example:443");
    expect(seenProxyAuth).toBe(`Basic ${Buffer.from("alice:connectpass").toString("base64")}`);

    // IPv6 literals are bracketed in CONNECT authority.
    await expect(
      proxiedFetch(
        "https://[2001:db8::1]/video.m3u8",
        {},
        `http://alice:connectpass@127.0.0.1:${connectProxy.port}`
      )
    ).rejects.toThrow(/CONNECT failed with status 407/);
    expect(seenAuthority).toBe("[2001:db8::1]:443");
  });

  it("rejects promptly without hanging or crashing on immediate SOCKS5 EOF or TCP RST", async () => {
    // Peer sends greeting + immediate FIN before the CONNECT reply arrives.
    const eofSocks = await startTcpServer((client) => {
      client.once("data", () => {
        client.end(Buffer.from([0x05, 0x00]));
      });
    });
    await expect(
      proxiedFetch(
        "http://remote.orf.example/video.m3u8",
        {},
        `socks5h://127.0.0.1:${eofSocks.port}`
      )
    ).rejects.toThrow(/closed unexpectedly|ECONNRESET|EPIPE/i);

    // Peer immediately resets the TCP socket right after greeting.
    const rstSocks = await startTcpServer((client) => {
      client.once("data", () => {
        client.write(Buffer.from([0x05, 0x00]));
        client.resetAndDestroy();
      });
    });
    await expect(
      proxiedFetch(
        "http://remote.orf.example/video.m3u8",
        {},
        `socks5h://127.0.0.1:${rstSocks.port}`
      )
    ).rejects.toThrow(/closed unexpectedly|ECONNRESET|EPIPE/i);
  });

  it("preserves HTTP 304 Not Modified under redirect:'error', enforces static SSRF on proxied pinDns, and maps ORF/SRF CDN URLs (Holistic Audit)", async () => {
    // ORF/SRF Akamai & ORS CDN host inference + sourceModule scope mapping
    expect(inferProxyScopeForUrl("https://orf-vod.ors-cds.at/clip/master.m3u8")).toBe("orf");
    expect(inferProxyScopeForUrl("https://srfvodamd-a.akamaihd.net/i/clip/master.m3u8")).toBe(
      "srf"
    );
    expect(inferProxyScopeForUrl("https://srf-vod-amd.akamaized.net/hls/1/master.m3u8")).toBe(
      "srf"
    );
    expect(proxyScopeForSourceModule("orf")).toBe("orf");
    expect(proxyScopeForSourceModule("srf")).toBe("srf");
    expect(proxyScopeForSourceModule("ard")).toBeUndefined();

    // HTTP proxy returning 304 Not Modified must NOT be rejected as "Redirect blocked"
    const proxy304 = await startHttpServer((_req, res) => {
      res.writeHead(304, { ETag: '"v1"' });
      res.end();
    });
    const res304 = await proxiedFetch(
      "http://remote.orf.example/manifest.m3u8",
      { redirect: "error" },
      `http://127.0.0.1:${proxy304.port}`
    );
    expect(res304.status).toBe(304);
    expect(res304.headers.get("etag")).toBe('"v1"');

    // Static SSRF check runs even when proxyUrl is provided alongside pinDns: true
    await expect(
      fetchWithRetry(
        "http://169.254.169.254/latest/meta-data/",
        {},
        { pinDns: true, proxyUrl: `http://127.0.0.1:${proxy304.port}`, maxRetries: 0 }
      )
    ).rejects.toBeInstanceOf(SsrfBlockedError);
  });
});

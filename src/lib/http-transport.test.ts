import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { fetchWithRetry } from "./fetch-retry";
import {
  createPinnedHttpAgent,
  inferMediaProxyScope,
  parseValidatedProxyUrl,
  ProxyConfigurationError,
  resolveProxyForScope,
  safeFetch,
} from "./http-transport";
import { BlockedTargetError, setHostLookupImplementationForTests } from "./ip-safety";
import { redactText } from "./logger";
import { getLocalShow, loadLocalShows } from "@/metadata/shows-catalogue";

async function startLocalServer(
  handler: (req: http.IncomingMessage, res: http.ServerResponse) => void
): Promise<{ port: number; close: () => Promise<void> }> {
  const server = http.createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    port,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

describe("Pinned Undici HTTP transport & SSRF guards (R1.1)", () => {
  const closers: Array<() => Promise<void>> = [];

  afterEach(async () => {
    setHostLookupImplementationForTests(null);
    delete process.env.SHOWS_URL;
    delete process.env.PINGUFUNK_STREAMING_PROXY_URL;
    delete process.env.PINGUFUNK_STREAMING_PROXY_URL_FILE;
    delete process.env.PINGUFUNK_PROXY_ORF_URL;
    delete process.env.PINGUFUNK_PROXY_SRF_URL;
    delete process.env.PINGUFUNK_PROXY_YOUTUBE_URL;
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    while (closers.length > 0) {
      await closers.pop()!();
    }
  });

  it("pins the validated DNS IP on a single lookup and blocks DNS-rebinding on subsequent resolution", async () => {
    let serverHits = 0;
    const seenHosts: string[] = [];
    const server = await startLocalServer((req, res) => {
      serverHits += 1;
      seenHosts.push(String(req.headers.host ?? ""));
      res.writeHead(200, { "Content-Type": "application/json", Connection: "close" });
      res.end(JSON.stringify({ ok: true }));
    });
    closers.push(server.close);

    // DNS rebinding simulation: 1st lookup returns valid local IP, 2nd lookup rebinds to cloud metadata.
    let lookupCalls = 0;
    const rebindingLookup = vi.fn(async () => {
      lookupCalls += 1;
      if (lookupCalls === 1) {
        return [{ address: "127.0.0.1", family: 4 }];
      }
      return [{ address: "169.254.169.254", family: 4 }];
    });

    const first = await safeFetch(
      `http://rebind-lan.example:${server.port}/api/v3/system/status`,
      { headers: { Connection: "close" } },
      { networkPolicy: "lan-no-metadata", lookupHost: rebindingLookup }
    );
    expect(first.status).toBe(200);
    expect(await first.json()).toEqual({ ok: true });
    // Single DNS lookup was pinned directly to Undici's socket dial (no second lookup TOCTOU).
    expect(lookupCalls).toBe(1);
    expect(serverHits).toBe(1);
    expect(seenHosts).toEqual([`rebind-lan.example:${server.port}`]);

    // Second request observes the rebound metadata IP and aborts fail-closed before touching the socket.
    await expect(
      safeFetch(
        `http://rebind-lan.example:${server.port}/api/v3/system/status`,
        { headers: { Connection: "close" } },
        { networkPolicy: "lan-no-metadata", lookupHost: rebindingLookup }
      )
    ).rejects.toThrow(BlockedTargetError);
    expect(lookupCalls).toBe(2);
    expect(serverHits).toBe(1);
  });

  it("enforces pinned lookup inside standalone createPinnedHttpAgent for public and lan-no-metadata policies", async () => {
    const server = await startLocalServer((_req, res) => {
      res.writeHead(200, { "Content-Type": "text/plain", Connection: "close" });
      res.end("pinned-ok");
    });
    closers.push(server.close);

    const lanAgent = createPinnedHttpAgent({
      networkPolicy: "lan-no-metadata",
      lookupHost: async () => [{ address: "127.0.0.1", family: 4 }],
    });
    closers.push(() => lanAgent.close());

    const okRes = await fetch(`http://agent-lan.example:${server.port}/ok`, {
      // @ts-expect-error Node 26 Undici dispatcher option
      dispatcher: lanAgent,
    });
    expect(await okRes.text()).toBe("pinned-ok");

    const publicAgent = createPinnedHttpAgent({
      networkPolicy: "public",
      lookupHost: async () => [{ address: "127.0.0.1", family: 4 }],
    });
    closers.push(() => publicAgent.close());

    await expect(
      fetch(`http://agent-rebind.example:${server.port}/blocked`, {
        // @ts-expect-error Node 26 Undici dispatcher option
        dispatcher: publicAgent,
      })
    ).rejects.toThrow();
  });

  it("never retries BlockedTargetError in fetchWithRetry and rejects 302 redirects fail-closed", async () => {
    const rebindLookup = vi.fn(async () => [{ address: "127.0.0.1", family: 4 }]);
    await expect(
      fetchWithRetry(
        "https://public-rebind.example/resource.json",
        {},
        { maxRetries: 3, baseDelayMs: 1, lookupHost: rebindLookup }
      )
    ).rejects.toThrow(BlockedTargetError);
    // Must fail immediately on attempt 0 with zero retries.
    expect(rebindLookup).toHaveBeenCalledTimes(1);

    let redirectTargetHit = false;
    const target = await startLocalServer((_req, res) => {
      redirectTargetHit = true;
      res.writeHead(200).end("secret");
    });
    closers.push(target.close);

    const redirector = await startLocalServer((_req, res) => {
      res.writeHead(302, { Location: `http://127.0.0.1:${target.port}/secret` });
      res.end();
    });
    closers.push(redirector.close);

    await expect(
      safeFetch(`http://127.0.0.1:${redirector.port}/start`, {}, { networkPolicy: "public" })
    ).rejects.toThrow();
    expect(redirectTargetHit).toBe(false);
  });

  it("blocks private, metadata, and DNS-rebinding SHOWS_URL targets before fetch and falls back to bundled data/shows.json", async () => {
    const fetchSpy = vi.fn<typeof globalThis.fetch>(() => {
      throw new Error("SHOWS_URL SSRF target must never invoke fetch");
    });
    vi.stubGlobal("fetch", fetchSpy);
    const nowSpy = vi.spyOn(Date, "now");
    let fakeNow = Date.now() + 2 * 60 * 60 * 1000;

    for (const unsafeUrl of [
      "http://10.0.0.5/shows.json",
      "http://169.254.169.254/latest/meta-data/",
      "http://192.168.1.10/shows.json",
    ]) {
      fakeNow += 2 * 60 * 60 * 1000;
      nowSpy.mockReturnValue(fakeNow);
      process.env.SHOWS_URL = unsafeUrl;
      await loadLocalShows();
      expect(fetchSpy).not.toHaveBeenCalled();
    }

    fakeNow += 2 * 60 * 60 * 1000;
    nowSpy.mockReturnValue(fakeNow);
    process.env.SHOWS_URL = "https://rebind-shows.example/shows.json";
    const lookupSpy = vi.fn(async () => [{ address: "127.0.0.1", family: 4 }]);
    setHostLookupImplementationForTests(lookupSpy);
    await loadLocalShows();
    expect(lookupSpy).toHaveBeenCalledWith("rebind-shows.example");
    expect(fetchSpy).not.toHaveBeenCalled();

    // Bundled catalogue remained intact and readable.
    expect(getLocalShow(481445)).not.toBeNull();
  });

  it("routes ORF, SRF, and YouTube through scoped authenticated ProxyAgents while keeping ARD direct and rejecting socks5 (R1.2)", async () => {
    const seenAuthHeaders: Array<{ url: string; auth?: string }> = [];
    const proxyServer = await startLocalServer((req, res) => {
      seenAuthHeaders.push({
        url: String(req.url ?? ""),
        auth:
          typeof req.headers["proxy-authorization"] === "string"
            ? req.headers["proxy-authorization"]
            : undefined,
      });
      res.writeHead(200, { "Content-Type": "text/plain", Connection: "close" });
      res.end("via-auth-proxy");
    });
    closers.push(proxyServer.close);

    const orfProxy = `http://orfuser:orfSecretPass42@127.0.0.1:${proxyServer.port}`;
    const srfProxy = `http://srfuser:srfSecretPass99@127.0.0.1:${proxyServer.port}`;
    process.env.PINGUFUNK_PROXY_ORF_URL = orfProxy;
    process.env.PINGUFUNK_PROXY_SRF_URL = srfProxy;

    expect(await resolveProxyForScope("orf")).toBe(orfProxy);
    expect(await resolveProxyForScope("srf")).toBe(srfProxy);
    expect(await resolveProxyForScope("youtube")).toBeNull();
    expect(await resolveProxyForScope("default")).toBeNull();

    // ARD/ZDF/ARTE stay direct (undefined scope), while ORF/SRF/YouTube resolve to their sender scope.
    expect(inferMediaProxyScope("https://mediathek.ard.de/video/123.mp4")).toBeUndefined();
    expect(inferMediaProxyScope("https://nrodlzdf-a.akamaihd.net/video.mp4")).toBeUndefined();
    expect(inferMediaProxyScope("https://www.arte.tv/de/videos/123/")).toBeUndefined();
    expect(inferMediaProxyScope("https://on.orf.at/video/123")).toBe("orf");
    expect(inferMediaProxyScope("https://il.srgssr.ch/integrationlayer/2.0/media.json")).toBe(
      "srf"
    );
    expect(inferMediaProxyScope("https://rr1---sn.googlevideo.com/videoplayback?id=1")).toBe(
      "youtube"
    );

    // Real Undici ProxyAgent forwards Proxy-Authorization Basic header and redacts password + Basic token.
    const proxiedRes = await safeFetch(
      "http://on.orf.at/api/test-episode",
      { headers: { Connection: "close" } },
      { proxyScope: "orf" }
    );
    expect(proxiedRes.status).toBe(200);
    expect(await proxiedRes.text()).toBe("via-auth-proxy");
    const expectedBasic = Buffer.from("orfuser:orfSecretPass42", "utf8").toString("base64");
    expect(seenAuthHeaders).toEqual([
      { url: "http://on.orf.at/api/test-episode", auth: `Basic ${expectedBasic}` },
    ]);
    const redacted = redactText(
      `url=${orfProxy} pass=orfSecretPass42 hdr=Proxy-Authorization: Basic ${expectedBasic}`
    );
    expect(redacted).not.toContain("orfSecretPass42");
    expect(redacted).not.toContain(expectedBasic);

    // Fallback from global PINGUFUNK_STREAMING_PROXY_URL applies when scope-specific proxy is unset.
    process.env.PINGUFUNK_STREAMING_PROXY_URL = `http://127.0.0.1:${proxyServer.port}`;
    expect(await resolveProxyForScope("youtube")).toBe(`http://127.0.0.1:${proxyServer.port}`);
    // Scope-specific ORF proxy still wins over global fallback.
    expect(await resolveProxyForScope("orf")).toBe(orfProxy);

    // socks5:// and socks5h:// are rejected cleanly with ProxyConfigurationError (and 0 retries in fetchWithRetry).
    expect(() => parseValidatedProxyUrl("socks5://user:pass@127.0.0.1:1080")).toThrow(
      ProxyConfigurationError
    );
    expect(() => parseValidatedProxyUrl("socks5h://127.0.0.1:1080")).toThrow(
      ProxyConfigurationError
    );
    process.env.PINGUFUNK_PROXY_YOUTUBE_URL = "socks5://127.0.0.1:1080";
    await expect(
      fetchWithRetry(
        "https://rr1---sn.googlevideo.com/videoplayback",
        {},
        { proxyScope: "youtube", maxRetries: 3, baseDelayMs: 1 }
      )
    ).rejects.toThrow(ProxyConfigurationError);
  });

  it("allows preloaded --network none media-QA fetch harness without OS DNS while preserving SSRF checks (R8.1)", async () => {
    const prevVitest = process.env.VITEST;
    const prevNodeEnv = process.env.NODE_ENV;
    const prevOwner = process.env.PINGUFUNK_MEDIA_QA_OWNER;
    const prevDb = process.env.DATABASE_URL;
    const prevFetch = globalThis.fetch;

    const harnessFetch = vi.fn(async () => new Response("synthetic-ok", { status: 200 }));
    try {
      delete process.env.VITEST;
      (process.env as Record<string, string | undefined>).NODE_ENV = "production";
      process.env.PINGUFUNK_MEDIA_QA_OWNER = "123-456";
      process.env.DATABASE_URL = "file:/qa/database.sqlite";
      globalThis.fetch = harnessFetch as unknown as typeof fetch;

      const res = await safeFetch("https://mediathekviewweb.de/api/query", { method: "POST" });
      expect(res.status).toBe(200);
      expect(await res.text()).toBe("synthetic-ok");
      expect(harnessFetch).toHaveBeenCalledTimes(1);

      // Static SSRF validation still blocks private/metadata targets even inside the harness.
      await expect(safeFetch("http://169.254.169.254/latest/meta-data/")).rejects.toThrow(
        BlockedTargetError
      );
      expect(harnessFetch).toHaveBeenCalledTimes(1);
    } finally {
      globalThis.fetch = prevFetch;
      if (prevVitest === undefined) delete process.env.VITEST;
      else process.env.VITEST = prevVitest;
      if (prevNodeEnv === undefined)
        delete (process.env as Record<string, string | undefined>).NODE_ENV;
      else (process.env as Record<string, string | undefined>).NODE_ENV = prevNodeEnv;
      if (prevOwner === undefined) delete process.env.PINGUFUNK_MEDIA_QA_OWNER;
      else process.env.PINGUFUNK_MEDIA_QA_OWNER = prevOwner;
      if (prevDb === undefined) delete process.env.DATABASE_URL;
      else process.env.DATABASE_URL = prevDb;
    }
  });
});

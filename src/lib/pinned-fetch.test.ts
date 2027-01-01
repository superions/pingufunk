import * as http from "node:http";
import * as net from "node:net";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  resolveVerifiedPublicAddresses,
  setHostLookupImplementationForTests,
  SsrfBlockedError,
} from "./ip-safety";
import { pinnedPublicFetch } from "./pinned-fetch";
import { fetchWithRetry } from "./fetch-retry";

vi.mock("@/matching/ruleset-generator", () => ({
  getGeneratedRulesets: vi.fn(async () => []),
  generateRulesetForShow: vi.fn(async () => null),
  getGeneratedRulesetByTvdbId: vi.fn(async () => null),
}));

async function startLocalServer(
  handler: (req: http.IncomingMessage, res: http.ServerResponse) => void
): Promise<{ url: string; close: () => Promise<void> }> {
  const server = http.createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

describe("DNS-rebinding IP pinning and remote seed SSRF guards (Welle 1 P5)", () => {
  const closers: Array<() => Promise<void>> = [];

  afterEach(async () => {
    setHostLookupImplementationForTests(null);
    delete process.env.SHOWS_URL;
    delete process.env.RULESETS_URL;
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    while (closers.length > 0) {
      await closers.pop()!();
    }
  });

  it("rejects private, loopback, link-local, single-label, and mixed public+private DNS responses with SsrfBlockedError", async () => {
    for (const blocked of [
      "http://169.254.169.254/latest/meta-data/",
      "https://10.0.0.1/shows.json",
      "https://[::1]/rulesets.json",
      "https://intranet/rulesets.json",
      "https://nas.local/shows.json",
      "file:///etc/passwd",
    ]) {
      await expect(resolveVerifiedPublicAddresses(blocked)).rejects.toBeInstanceOf(
        SsrfBlockedError
      );
    }

    // Mixed DNS record set containing even ONE private address must fail closed.
    await expect(
      resolveVerifiedPublicAddresses("https://rebind.example/data.json", {
        lookupHost: async () => [
          { address: "93.184.216.34", family: 4 },
          { address: "127.0.0.1", family: 4 },
        ],
      })
    ).rejects.toBeInstanceOf(SsrfBlockedError);

    // Pure public DNS set deduplicates and preserves family metadata.
    const verified = await resolveVerifiedPublicAddresses("https://cdn.example/data.json", {
      lookupHost: async () => [
        { address: "93.184.216.34", family: 4 },
        { address: "93.184.216.34", family: 4 },
        { address: "2606:2800:220:1:248:1893:25c8:1946", family: 6 },
      ],
    });
    expect(verified.addresses).toEqual([
      { address: "93.184.216.34", family: 4 },
      { address: "2606:2800:220:1:248:1893:25c8:1946", family: 6 },
    ]);
  });

  it("exercises the real pinned HTTP socket path: Host header, 200/204/304, redirect blocking, abort cleanup, and malformed status safety", async () => {
    let observedHostHeader = "";
    const server = await startLocalServer((req, res) => {
      observedHostHeader = req.headers.host ?? "";
      if (req.url === "/ok") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      if (req.url === "/not-modified") {
        res.writeHead(304, { ETag: '"abc"' });
        res.end();
        return;
      }
      if (req.url === "/no-content") {
        res.writeHead(204);
        res.end();
        return;
      }
      if (req.url === "/slow") {
        res.writeHead(200, { "Content-Type": "text/plain" });
        res.write("chunk1");
        return;
      }
      res.writeHead(302, { Location: "/ok" });
      res.end();
    });
    closers.push(server.close);

    const okRes = await pinnedPublicFetch(`${server.url}/ok`);
    expect(okRes.status).toBe(200);
    expect(await okRes.json()).toEqual({ ok: true });
    expect(observedHostHeader).toBe(new URL(server.url).host);

    // 304 Not Modified must NEVER be falsely rejected as a redirect.
    const notModRes = await pinnedPublicFetch(`${server.url}/not-modified`);
    expect(notModRes.status).toBe(304);
    expect(notModRes.headers.get("etag")).toBe('"abc"');

    const noContentRes = await pinnedPublicFetch(`${server.url}/no-content`);
    expect(noContentRes.status).toBe(204);

    // 302 redirect is rejected under default error mode and returned under manual mode.
    await expect(pinnedPublicFetch(`${server.url}/redirect`)).rejects.toThrow(/Redirect blocked/);

    const manualRes = await pinnedPublicFetch(`${server.url}/redirect`, { redirect: "manual" });
    expect(manualRes.status).toBe(302);
    expect(manualRes.headers.get("location")).toBe("/ok");

    // Mid-stream abort must cleanly reject stream read without leaking sockets.
    const controller = new AbortController();
    const slowRes = await pinnedPublicFetch(`${server.url}/slow`, { signal: controller.signal });
    const reader = slowRes.body!.getReader();
    const firstChunk = await reader.read();
    expect(new TextDecoder().decode(firstChunk.value)).toBe("chunk1");
    controller.abort();
    await expect(reader.read()).rejects.toThrow();

    // Malformed HTTP status (999) must reject cleanly instead of crashing via uncaught exception.
    const badServer = net.createServer((socket) => {
      socket.once("data", () => {
        socket.end("HTTP/1.1 999 Invalid\r\nContent-Length: 0\r\n\r\n");
      });
    });
    await new Promise<void>((resolve) => badServer.listen(0, "127.0.0.1", resolve));
    const badPort = (badServer.address() as AddressInfo).port;
    closers.push(() => new Promise<void>((resolve) => badServer.close(() => resolve())));
    await expect(pinnedPublicFetch(`http://127.0.0.1:${badPort}/bad`)).rejects.toThrow();
  });

  it("fails immediately with zero retries when fetchWithRetry(pinDns: true) hits a private or DNS-rebound target", async () => {
    const lookupSpy = vi.fn(async () => [{ address: "10.20.30.40", family: 4 }]);
    setHostLookupImplementationForTests(lookupSpy);

    await expect(
      fetchWithRetry(
        "https://rebind.example/rulesets.json",
        {},
        { pinDns: true, maxRetries: 3, baseDelayMs: 1 }
      )
    ).rejects.toBeInstanceOf(SsrfBlockedError);
    // Must not burn retries on deterministic SSRF blocks.
    expect(lookupSpy).toHaveBeenCalledTimes(1);

    // Static private URL fails before even calling DNS lookup.
    await expect(
      fetchWithRetry(
        "https://192.168.1.50/shows.json",
        {},
        { pinDns: true, maxRetries: 3, baseDelayMs: 1 }
      )
    ).rejects.toBeInstanceOf(SsrfBlockedError);
    expect(lookupSpy).toHaveBeenCalledTimes(1);
  });

  it("guards optional remote SHOWS_URL and RULESETS_URL against private/rebound hosts and falls back to bundled data", async () => {
    const lookupSpy = vi.fn(async () => [{ address: "169.254.169.254", family: 4 }]);
    setHostLookupImplementationForTests(lookupSpy);

    process.env.SHOWS_URL = "https://shows-rebind.example/shows.json";
    const { loadLocalShows, getCatalogueShowIdentities } =
      await import("@/metadata/shows-catalogue");
    await loadLocalShows();
    const shows = await getCatalogueShowIdentities();
    expect(shows.length).toBeGreaterThan(0);

    process.env.RULESETS_URL = "https://10.0.0.5/rulesets.json";
    const { clearRulesetsMemoryCache, ensureRulesetsLoaded, getAllTopics } =
      await import("@/matching/rulesets");
    clearRulesetsMemoryCache();
    await ensureRulesetsLoaded();
    expect(getAllTopics().length).toBeGreaterThan(0);
    // DNS lookup was invoked for the domain SHOWS_URL (and blocked), never for the static private RULESETS_URL.
    expect(lookupSpy).toHaveBeenCalledTimes(1);
  });
});

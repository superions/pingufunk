import { afterEach, describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import * as fs from "node:fs/promises";
import * as http from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { downloadFile } from "./download-transfer";
import { TokenBucketPacer } from "@/lib/bandwidth-pacer";

const cleanupDirs: string[] = [];
const cleanupServers: http.Server[] = [];

async function startTestServer(
  handler: http.RequestListener
): Promise<{ url: string; server: http.Server }> {
  const server = http.createServer(handler);
  cleanupServers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Failed to bind server");
  return { url: `http://127.0.0.1:${address.port}/media.mp4`, server };
}

function sha256(buf: Buffer): string {
  return createHash("sha256").update(buf).digest("hex");
}

afterEach(async () => {
  await Promise.all(
    cleanupServers.splice(0).map(
      (server) =>
        new Promise<void>((resolve) => {
          server.closeAllConnections();
          server.close(() => resolve());
        })
    )
  );
  await Promise.all(
    cleanupDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true }))
  );
});

describe("downloadFile bounded CDN retry and validated MP4 range resume", () => {
  it("retries 2x HTTP 503 and resumes mid-transfer disconnect via 206 with exact SHA-256 parity", async () => {
    const dir = await fs.mkdtemp(path.join(tmpdir(), "pingufunk-resume-"));
    cleanupDirs.push(dir);
    const dest = path.join(dir, "video.mp4");
    const payload = Buffer.alloc(64 * 1024, 0x42);
    for (let i = 0; i < payload.length; i++) payload[i] = i % 251;

    const seenRequests: Array<{ range?: string; ifRange?: string }> = [];
    let attempt = 0;
    const { url } = await startTestServer((req, res) => {
      attempt++;
      seenRequests.push({
        range: req.headers.range,
        ifRange: typeof req.headers["if-range"] === "string" ? req.headers["if-range"] : undefined,
      });
      if (attempt === 1) {
        // Flush first 20_000 bytes so client writes them to disk, then drop socket mid-stream.
        res.writeHead(200, {
          "Content-Length": String(payload.length),
          ETag: '"v1-stable"',
        });
        res.flushHeaders();
        res.write(payload.subarray(0, 20_000));
        setTimeout(() => res.destroy(), 25);
        return;
      }
      if (attempt === 2 || attempt === 3) {
        res.writeHead(503);
        res.end("Service Unavailable");
        return;
      }
      const match = /^bytes=(\d+)-$/.exec(req.headers.range ?? "");
      const start = match ? Number(match[1]) : 0;
      const rest = payload.subarray(start);
      res.writeHead(206, {
        "Content-Length": String(rest.length),
        "Content-Range": `bytes ${start}-${payload.length - 1}/${payload.length}`,
        ETag: '"v1-stable"',
      });
      res.end(rest);
    });

    const failure = await downloadFile(url, dest, undefined, undefined, {
      retryDelaysMs: [5, 5, 5],
    });
    expect(failure).toBeNull();
    expect(attempt).toBe(4);
    expect(seenRequests[0]).toEqual({ range: undefined, ifRange: undefined });
    expect(seenRequests[1]).toEqual({ range: "bytes=20000-", ifRange: '"v1-stable"' });
    expect(seenRequests[2]).toEqual({ range: "bytes=20000-", ifRange: '"v1-stable"' });
    expect(seenRequests[3]).toEqual({ range: "bytes=20000-", ifRange: '"v1-stable"' });
    const written = await fs.readFile(dest);
    expect(sha256(written)).toBe(sha256(payload));
    await expect(fs.access(`${dest}.resume.json`)).rejects.toThrow();
  });

  it("restarts cleanly from byte 0 when ETag changes between disconnect and retry (never mixing bytes)", async () => {
    const dir = await fs.mkdtemp(path.join(tmpdir(), "pingufunk-etag-"));
    cleanupDirs.push(dir);
    const dest = path.join(dir, "video.mp4");
    const oldPayload = Buffer.alloc(40_000, 0x11);
    const newPayload = Buffer.alloc(42_000, 0x77);

    const seenIfRange: Array<string | undefined> = [];
    let attempt = 0;
    const { url } = await startTestServer((req, res) => {
      attempt++;
      seenIfRange.push(
        typeof req.headers["if-range"] === "string" ? req.headers["if-range"] : undefined
      );
      if (attempt === 1) {
        res.writeHead(200, {
          "Content-Length": String(oldPayload.length),
          ETag: '"etag-old"',
        });
        res.flushHeaders();
        res.write(oldPayload.subarray(0, 10_000));
        setTimeout(() => res.destroy(), 25);
        return;
      }
      // Server sees If-Range mismatch ("etag-old" != "etag-new") and replies 200 with the full new asset.
      res.writeHead(200, {
        "Content-Length": String(newPayload.length),
        ETag: '"etag-new"',
      });
      res.end(newPayload);
    });

    const failure = await downloadFile(url, dest, undefined, undefined, {
      retryDelaysMs: [5, 5, 5],
    });
    expect(failure).toBeNull();
    expect(attempt).toBe(2);
    expect(seenIfRange).toEqual([undefined, '"etag-old"']);
    const written = await fs.readFile(dest);
    expect(written.length).toBe(newPayload.length);
    expect(sha256(written)).toBe(sha256(newPayload));
  });

  it("performs 0 retries on permanent HTTP 404 and aborts immediately during retry backoff", async () => {
    const dir = await fs.mkdtemp(path.join(tmpdir(), "pingufunk-perm-"));
    cleanupDirs.push(dir);
    let notFoundCalls = 0;
    const { url: url404 } = await startTestServer((_req, res) => {
      notFoundCalls++;
      res.writeHead(404);
      res.end("Not Found");
    });

    const failure404 = await downloadFile(
      url404,
      path.join(dir, "missing.mp4"),
      undefined,
      undefined,
      { retryDelaysMs: [5, 5, 5] }
    );
    expect(failure404?.reason).toBe("http_status");
    expect(failure404?.httpStatus).toBe(404);
    expect(notFoundCalls).toBe(1);

    let retryCalls = 0;
    const { url: url503 } = await startTestServer((_req, res) => {
      retryCalls++;
      res.writeHead(503);
      res.end("Busy");
    });
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 30);
    const started = Date.now();
    const aborted = await downloadFile(
      url503,
      path.join(dir, "aborted.mp4"),
      undefined,
      controller.signal,
      { retryDelaysMs: [30_000, 30_000, 30_000] }
    );
    const elapsed = Date.now() - started;
    expect(aborted).not.toBeNull();
    expect(retryCalls).toBe(1);
    expect(elapsed).toBeLessThan(1_000);
  });

  it("paces MP4 transfers via TokenBucketPacer without false stall timeouts and aborts immediately on signal", async () => {
    const dir = await fs.mkdtemp(path.join(tmpdir(), "pingufunk-pace-"));
    cleanupDirs.push(dir);
    const dest = path.join(dir, "throttled.mp4");
    const payload = Buffer.alloc(160 * 1024, 0x33);
    for (let i = 0; i < payload.length; i++) payload[i] = i % 251;

    const { url } = await startTestServer((_req, res) => {
      res.writeHead(200, { "Content-Length": String(payload.length), ETag: '"pace-1"' });
      res.end(payload);
    });

    // 160 KiB at 320 KiB/s (~450-500ms sustained) with stallTimeoutMs=120ms:
    // pacing pauses stallTimer so transfer completes cleanly instead of falsely timing out.
    const pacer = new TokenBucketPacer(async () => 320 * 1024);
    const started = Date.now();
    const failure = await downloadFile(url, dest, undefined, undefined, {
      retryDelaysMs: [],
      stallTimeoutMs: 120,
      pace: (bytes, signal) => pacer.consume(bytes, signal),
    });
    const elapsed = Date.now() - started;

    expect(failure).toBeNull();
    expect(elapsed).toBeGreaterThanOrEqual(250);
    expect(sha256(await fs.readFile(dest))).toBe(sha256(payload));

    // Very slow limit + immediate AbortSignal cancels promptly instead of sleeping out the bucket.
    const slowPacer = new TokenBucketPacer(async () => 1024); // 1 KiB/s -> 160s without abort!
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 40);
    const abortStart = Date.now();
    const abortFailure = await downloadFile(
      url,
      path.join(dir, "aborted-paced.mp4"),
      undefined,
      controller.signal,
      {
        retryDelaysMs: [],
        pace: (bytes, signal) => slowPacer.consume(bytes, signal),
      }
    );
    const abortElapsed = Date.now() - abortStart;
    expect(abortFailure).not.toBeNull();
    expect(abortElapsed).toBeLessThan(1_000);
  });

  it("blocks private, loopback, internal, credentialed, and DNS-rebinding targets before any fetch (CWE-918)", async () => {
    const dir = await fs.mkdtemp(path.join(tmpdir(), "pingufunk-ssrf-"));
    cleanupDirs.push(dir);
    vi.stubEnv("VITEST", "");
    const fetchSpy = vi.spyOn(globalThis, "fetch");

    try {
      const blockedUrls = [
        "http://127.0.0.1:8989/api/v3/system/status",
        "http://localhost:6767/api/settings",
        "http://[::1]:6767/api/settings",
        "http://169.254.169.254/latest/meta-data/",
        "http://10.0.0.5/internal.mp4",
        "http://192.168.1.10/nas.mp4",
        "http://sonarr:8989/secret.mp4",
        "http://metadata.google.internal/computeMetadata/v1/",
        "https://user:pass@cdn.ardmediathek.de/video.mp4",
        "file:///etc/passwd",
      ];
      for (let i = 0; i < blockedUrls.length; i++) {
        const dest = path.join(dir, `blocked-${i}.mp4`);
        const failure = await downloadFile(blockedUrls[i], dest, undefined, undefined, {
          retryDelaysMs: [5],
        });
        expect(failure?.reason, blockedUrls[i]).toBe("blocked_target");
        await expect(fs.access(dest)).rejects.toThrow();
      }

      // DNS rebinding: public hostname resolving to loopback or cloud metadata IP is blocked fail-closed.
      const rebindDest = path.join(dir, "rebind.mp4");
      const rebindFailure = await downloadFile(
        "https://rebind.attacker.example/video.mp4",
        rebindDest,
        undefined,
        undefined,
        {
          retryDelaysMs: [5],
          lookupHost: async () => [
            { address: "93.184.216.34", family: 4 },
            { address: "169.254.169.254", family: 4 },
          ],
        }
      );
      expect(rebindFailure?.reason).toBe("blocked_target");
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllEnvs();
      vi.restoreAllMocks();
    }
  });

  it("enforces maxBytes on both Content-Length and unbounded chunked streams and cleans partial files (CWE-400)", async () => {
    const dir = await fs.mkdtemp(path.join(tmpdir(), "pingufunk-limit-"));
    cleanupDirs.push(dir);

    // 1. Upfront rejection when declared Content-Length exceeds maxBytes (file never created).
    const { url: declaredUrl } = await startTestServer((_req, res) => {
      res.writeHead(200, { "Content-Length": "2048" });
      res.end(Buffer.alloc(2048, 0xaa));
    });
    const declaredDest = path.join(dir, "declared.mp4");
    const declaredFailure = await downloadFile(declaredUrl, declaredDest, undefined, undefined, {
      retryDelaysMs: [5],
      maxBytes: 1024,
    });
    expect(declaredFailure?.reason).toBe("size_limit_exceeded");
    await expect(fs.access(declaredDest)).rejects.toThrow();

    // 2. Mid-stream rejection on chunked response without Content-Length (partial file removed).
    let streamRequests = 0;
    const { url: chunkedUrl } = await startTestServer((_req, res) => {
      streamRequests++;
      res.writeHead(200, { "Transfer-Encoding": "chunked" });
      for (let i = 0; i < 8; i++) res.write(Buffer.alloc(512, 0xbb));
      res.end();
    });
    const chunkedDest = path.join(dir, "chunked.mp4");
    const chunkedFailure = await downloadFile(chunkedUrl, chunkedDest, undefined, undefined, {
      retryDelaysMs: [5],
      maxBytes: 1024,
    });
    expect(chunkedFailure?.reason).toBe("size_limit_exceeded");
    expect(streamRequests).toBe(1);
    await expect(fs.access(chunkedDest)).rejects.toThrow();
  });

  it("aborts trickle streams that reset stallTimer once overall maxDurationMs elapses (CWE-400)", async () => {
    const dir = await fs.mkdtemp(path.join(tmpdir(), "pingufunk-duration-"));
    cleanupDirs.push(dir);
    let interval: ReturnType<typeof setInterval> | undefined;
    const { url } = await startTestServer((_req, res) => {
      res.writeHead(200, { "Transfer-Encoding": "chunked" });
      res.flushHeaders();
      interval = setInterval(() => {
        if (!res.destroyed) res.write(Buffer.from("x"));
      }, 25);
      res.on("close", () => {
        if (interval) clearInterval(interval);
      });
    });

    const dest = path.join(dir, "trickle.mp4");
    const started = Date.now();
    try {
      const failure = await downloadFile(url, dest, undefined, undefined, {
        retryDelaysMs: [5],
        stallTimeoutMs: 500,
        maxDurationMs: 160,
      });
      expect(failure?.reason).toBe("transfer_timeout");
      expect(Date.now() - started).toBeLessThan(1_000);
      await expect(fs.access(dest)).rejects.toThrow();
    } finally {
      if (interval) clearInterval(interval);
    }
  });

  it("classifies HTTP 302 redirects as non-retryable and fails after exactly 1 attempt (R4.3)", async () => {
    const dir = await fs.mkdtemp(path.join(tmpdir(), "pingufunk-302-"));
    cleanupDirs.push(dir);
    let requests = 0;
    const { url } = await startTestServer((_req, res) => {
      requests++;
      res.writeHead(302, { Location: "https://other.example/redirected.mp4" });
      res.end();
    });

    const failure = await downloadFile(url, path.join(dir, "redirect.mp4"), undefined, undefined, {
      retryDelaysMs: [5, 5, 5],
    });
    expect(failure?.reason).toBe("http_status");
    expect(failure?.httpStatus).toBe(302);
    expect(requests).toBe(1);
  });

  it("preserves partial bytes + .resume.json across separate downloadFile invocations and completes via Range/If-Range (R4.3)", async () => {
    const dir = await fs.mkdtemp(path.join(tmpdir(), "pingufunk-xrestart-"));
    cleanupDirs.push(dir);
    const dest = path.join(dir, "show.mp4");
    const payload = Buffer.alloc(48 * 1024);
    for (let i = 0; i < payload.length; i++) payload[i] = (i * 13) % 251;

    const seenRanges: Array<{ range?: string; ifRange?: string }> = [];
    let callNum = 0;
    const { url } = await startTestServer((req, res) => {
      callNum++;
      seenRanges.push({
        range: req.headers.range,
        ifRange: typeof req.headers["if-range"] === "string" ? req.headers["if-range"] : undefined,
      });
      if (callNum === 1) {
        res.writeHead(200, {
          "Content-Length": String(payload.length),
          ETag: '"cross-restart-v1"',
        });
        res.flushHeaders();
        res.write(payload.subarray(0, 16_384));
        setTimeout(() => res.destroy(), 25);
        return;
      }
      const match = /^bytes=(\d+)-$/.exec(req.headers.range ?? "");
      const start = match ? Number(match[1]) : 0;
      const tail = payload.subarray(start);
      res.writeHead(206, {
        "Content-Length": String(tail.length),
        "Content-Range": `bytes ${start}-${payload.length - 1}/${payload.length}`,
        ETag: '"cross-restart-v1"',
      });
      res.end(tail);
    });

    // Run 1 fails with retryDelaysMs: [] (simulating job failure / restart boundary) while keeping partial + sidecar.
    const firstFailure = await downloadFile(url, dest, undefined, undefined, {
      retryDelaysMs: [],
      resumeExisting: true,
      preservePartialOnRetryableFailure: true,
    });
    expect(firstFailure).not.toBeNull();
    expect((await fs.stat(dest)).size).toBe(16_384);
    const sidecar = JSON.parse(await fs.readFile(`${dest}.resume.json`, "utf8")) as {
      etag: string;
      totalLength: number;
    };
    expect(sidecar.etag).toBe('"cross-restart-v1"');
    expect(sidecar.totalLength).toBe(payload.length);

    // Run 2 starts fresh as a new retry/restart invocation and resumes cleanly from byte 16384.
    const secondFailure = await downloadFile(url, dest, undefined, undefined, {
      retryDelaysMs: [],
      resumeExisting: true,
      preservePartialOnRetryableFailure: true,
    });
    expect(secondFailure).toBeNull();
    expect(seenRanges).toEqual([
      { range: undefined, ifRange: undefined },
      { range: "bytes=16384-", ifRange: '"cross-restart-v1"' },
    ]);
    expect(sha256(await fs.readFile(dest))).toBe(sha256(payload));
    await expect(fs.access(`${dest}.resume.json`)).rejects.toThrow();
  });
});

import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  evaluateProgressiveResumeResponse,
  prepareResumeRequest,
  readResumeSidecar,
  validateChunkedRangeResponse,
  writeResumeSidecar,
} from "./transfer-resume";

describe("transfer-resume Range/ETag validation (E4.3)", () => {
  it("appends on matching 206 Partial Content and resets to byte 0 on ETag or Last-Modified mismatch", () => {
    const validator = {
      etag: '"asset-v1"',
      lastModified: "Wed, 01 Jan 2026 00:00:00 GMT",
      totalLength: 1000,
    };

    expect(
      evaluateProgressiveResumeResponse({
        status: 206,
        contentRangeHeader: "bytes 400-999/1000",
        reliableLength: true,
        contentLength: 600,
        offset: 400,
        maxBytes: 10_000,
        storedValidator: validator,
        responseEtag: '"asset-v1"',
        responseLastModified: validator.lastModified,
      })
    ).toEqual({ action: "append", expectedBytes: 1000 });

    // ETag changed -> must discard partial bytes and restart cleanly from byte 0.
    expect(
      evaluateProgressiveResumeResponse({
        status: 206,
        contentRangeHeader: "bytes 400-999/1000",
        reliableLength: true,
        contentLength: 600,
        offset: 400,
        maxBytes: 10_000,
        storedValidator: validator,
        responseEtag: '"asset-v2"',
        responseLastModified: validator.lastModified,
      })
    ).toEqual({ action: "restart-zero-immediately" });

    // Last-Modified changed (when no ETag) -> must reset cleanly to byte 0.
    expect(
      evaluateProgressiveResumeResponse({
        status: 206,
        contentRangeHeader: "bytes 400-999/1000",
        reliableLength: true,
        contentLength: 600,
        offset: 400,
        maxBytes: 10_000,
        storedValidator: { etag: null, lastModified: validator.lastModified, totalLength: 1000 },
        responseEtag: null,
        responseLastModified: "Thu, 02 Jan 2026 00:00:00 GMT",
      })
    ).toEqual({ action: "restart-zero-immediately" });

    // Server returned HTTP 200 (If-Range rejected) -> restart from byte 0 using the 200 body.
    expect(
      evaluateProgressiveResumeResponse({
        status: 200,
        contentRangeHeader: null,
        reliableLength: true,
        contentLength: 1200,
        offset: 400,
        maxBytes: 10_000,
        storedValidator: validator,
        responseEtag: '"asset-v2"',
        responseLastModified: null,
      })
    ).toEqual({ action: "restart-zero-from-200", expectedBytes: 1200 });
  });

  it("persists resume sidecar validators and enforces chunked range boundaries", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "pingufunk-resume-test-"));
    const sidecarPath = path.join(dir, "video.mp4.resume.json");
    try {
      await writeResumeSidecar(sidecarPath, {
        etag: '"strong-etag"',
        lastModified: null,
        totalLength: 2048,
      });
      expect(await readResumeSidecar(sidecarPath)).toEqual({
        etag: '"strong-etag"',
        lastModified: null,
        totalLength: 2048,
      });

      const prepared = await prepareResumeRequest({
        offset: 512,
        fileCreated: true,
        entityTag: null,
        sidecarPath,
      });
      expect(prepared.attemptingProgressiveResume).toBe(true);
      expect(prepared.headers).toEqual({
        Range: "bytes=512-",
        "If-Range": '"strong-etag"',
        "Accept-Encoding": "identity",
      });

      // Weak ETag without Last-Modified triggers clean byte-0 reset rather than unsafe resume.
      await writeResumeSidecar(sidecarPath, {
        etag: 'W/"weak-etag"',
        lastModified: null,
        totalLength: 2048,
      });
      const weakReset = await prepareResumeRequest({
        offset: 512,
        fileCreated: true,
        entityTag: null,
        sidecarPath,
      });
      expect(weakReset.resetToZero).toBe(true);
      expect(weakReset.attemptingProgressiveResume).toBe(false);

      expect(
        validateChunkedRangeResponse({
          status: 206,
          contentRangeHeader: "bytes 0-511/1024",
          reliableLength: true,
          contentLength: 512,
          offset: 0,
          chunkSize: 512,
          expectedBytes: null,
          maxBytes: 2048,
          entityTag: null,
          responseEtag: '"chunk-etag"',
        })
      ).toEqual({ ok: true, total: 1024, nextEntityTag: '"chunk-etag"' });

      expect(
        validateChunkedRangeResponse({
          status: 206,
          contentRangeHeader: "bytes 512-1023/1024",
          reliableLength: true,
          contentLength: 512,
          offset: 512,
          chunkSize: 512,
          expectedBytes: 1024,
          maxBytes: 2048,
          entityTag: '"chunk-etag"',
          responseEtag: '"changed-etag"',
        })
      ).toEqual({ ok: false, reason: "invalid_range" });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

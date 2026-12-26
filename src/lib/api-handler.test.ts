import { afterEach, describe, expect, it, vi } from "vitest";
import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { withApiHandler } from "./api-handler";
import { PingufunkError } from "./errors";

vi.mock("@/lib/ytdlp-binary", () => ({
  testYtdlp: vi.fn(async () => ({ success: true, version: "2026.01.01" })),
  testProxy: vi.fn(async () => ({ success: true, detail: "Proxy reachable" })),
}));

describe("withApiHandler declarative Web-UI route wrapper (E4.2)", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("blocks cross-origin CSRF requests with 403 and Cache-Control: no-store", async () => {
    const handler = withApiHandler({ scope: "Test", csrf: true }, async () =>
      NextResponse.json({ ok: true })
    );
    const res = await handler(
      new NextRequest("http://localhost:3000/api/test", {
        method: "POST",
        headers: { Origin: "https://evil.example" },
      })
    );
    expect(res.status).toBe(403);
    expect(res.headers.get("Cache-Control")).toBe("no-store");
  });

  it("enforces write-gate with 503 when PINGUFUNK_WRITES_ENABLED=0", async () => {
    vi.stubEnv("PINGUFUNK_WRITES_ENABLED", "0");
    const handler = withApiHandler(
      { scope: "Test", requireWrites: true, includeStatusFalse: true },
      async () => NextResponse.json({ ok: true })
    );
    const res = await handler(
      new NextRequest("http://localhost:3000/api/test", { method: "POST" })
    );
    expect(res.status).toBe(503);
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    expect(await res.json()).toMatchObject({ status: false });
  });

  it("validates Zod query and body schemas and rejects malformed JSON with 400", async () => {
    const handler = withApiHandler(
      {
        scope: "Test",
        querySchema: z.object({ page: z.coerce.number().int().min(1) }),
        bodySchema: z.object({ name: z.string().min(2) }),
      },
      async ({ query, body }) => NextResponse.json({ page: query.page, name: body.name })
    );

    const badQuery = await handler(
      new NextRequest("http://localhost:3000/api/test?page=0", {
        method: "POST",
        body: JSON.stringify({ name: "ok" }),
      })
    );
    expect(badQuery.status).toBe(400);
    expect(badQuery.headers.get("Cache-Control")).toBe("no-store");

    const badJson = await handler(
      new NextRequest("http://localhost:3000/api/test?page=1", {
        method: "POST",
        body: "{not-json",
      })
    );
    expect(badJson.status).toBe(400);

    const badBody = await handler(
      new NextRequest("http://localhost:3000/api/test?page=1", {
        method: "POST",
        body: JSON.stringify({ name: "x" }),
      })
    );
    expect(badBody.status).toBe(400);

    const okRes = await handler(
      new NextRequest("http://localhost:3000/api/test?page=2", {
        method: "POST",
        body: JSON.stringify({ name: "Tatort" }),
      })
    );
    expect(okRes.status).toBe(200);
    expect(okRes.headers.get("Cache-Control")).toBe("no-store");
    expect(await okRes.json()).toEqual({ page: 2, name: "Tatort" });
  });

  it("maps PingufunkError to its httpStatus/safeMessage and unexpected errors to 500 without leaking", async () => {
    const domainErr = withApiHandler({ scope: "Test" }, async () => {
      throw new PingufunkError("Internal secret detail", {
        code: "CONFLICT",
        httpStatus: 409,
        safeMessage: "Konflikt erkannt",
      });
    });
    const res409 = await domainErr(new NextRequest("http://localhost:3000/api/test"));
    expect(res409.status).toBe(409);
    expect(res409.headers.get("Cache-Control")).toBe("no-store");
    expect(await res409.json()).toEqual({ error: "Konflikt erkannt" });

    const unexpected = withApiHandler(
      { scope: "Test", errorMessage: "Allgemeiner Fehler" },
      async () => {
        throw new Error("Sensitive stack secret=xyz");
      }
    );
    const res500 = await unexpected(new NextRequest("http://localhost:3000/api/test"));
    expect(res500.status).toBe(500);
    expect(res500.headers.get("Cache-Control")).toBe("no-store");
    expect(await res500.json()).toEqual({ error: "Allgemeiner Fehler" });
  });

  it("allows read-only POST /api/proxy-test even when PINGUFUNK_WRITES_ENABLED=0", async () => {
    vi.stubEnv("PINGUFUNK_WRITES_ENABLED", "0");
    const { POST: proxyTestPost } = await import("@/app/api/proxy-test/route");
    const res = await proxyTestPost(
      new NextRequest("http://localhost:3000/api/proxy-test", { method: "POST" })
    );
    expect(res.status).toBe(200);
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    expect(await res.json()).toEqual({ success: true, detail: "Proxy reachable" });

    const crossOrigin = await proxyTestPost(
      new NextRequest("http://localhost:3000/api/proxy-test", {
        method: "POST",
        headers: { Origin: "https://evil.example" },
      })
    );
    expect(crossOrigin.status).toBe(403);
  });
});

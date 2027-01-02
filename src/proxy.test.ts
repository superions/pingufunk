import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const { getUiSessionEpochMock } = vi.hoisted(() => ({
  getUiSessionEpochMock: vi.fn<() => Promise<number>>(),
}));

vi.mock("@/lib/ui-session-revocation", () => ({
  getUiSessionEpoch: getUiSessionEpochMock,
}));

import { createUiSessionToken, UI_SESSION_COOKIE_NAME } from "@/lib/ui-auth";
import { proxy } from "./proxy";

describe("Next 16 reverse-proxy redirect origin resolution (P1.3)", () => {
  beforeEach(() => {
    getUiSessionEpochMock.mockReset();
    getUiSessionEpochMock.mockResolvedValue(0);
  });

  afterEach(() => {
    delete process.env.PINGUFUNK_UI_PASSWORD;
    delete process.env.PINGUFUNK_UI_PASSWORD_FILE;
    delete process.env.PINGUFUNK_PUBLIC_URL;
  });

  it("redirects unauthenticated clients behind a reverse proxy to the external HTTPS origin instead of 0.0.0.0:6767", async () => {
    process.env.PINGUFUNK_UI_PASSWORD = "proxy-origin-password";

    const res = await proxy(
      new NextRequest("http://0.0.0.0:6767/shows?type=movies", {
        headers: {
          host: "pingufunk.example",
          "x-forwarded-proto": "http, https",
        },
      })
    );
    expect(res.status).toBe(307);
    expect(res.headers.get("location")).toBe(
      "https://pingufunk.example/login?next=%2Fshows%3Ftype%3Dmovies"
    );
    expect(res.headers.get("strict-transport-security")).toContain("max-age=31536000");
  });

  it("prefers rightmost X-Forwarded-Host over spoofed leftmost hops and gives PINGUFUNK_PUBLIC_URL highest authority", async () => {
    process.env.PINGUFUNK_UI_PASSWORD = "proxy-origin-password";
    const token = createUiSessionToken("proxy-origin-password");

    const xfhRes = await proxy(
      new NextRequest("http://127.0.0.1:6767/login?next=%2Fdownloads%3Ftab%3Dhistory", {
        headers: {
          host: "127.0.0.1:6767",
          "x-forwarded-host": "evil.example, media.home.example",
          "x-forwarded-proto": "https",
          Cookie: `${UI_SESSION_COOKIE_NAME}=${token}`,
        },
      })
    );
    expect(xfhRes.status).toBe(307);
    expect(xfhRes.headers.get("location")).toBe("https://media.home.example/downloads?tab=history");

    process.env.PINGUFUNK_PUBLIC_URL = "https://public.pingufunk.example/ignored-subpath";
    const publicRes = await proxy(
      new NextRequest("http://0.0.0.0:6767/settings", {
        headers: {
          host: "spoofed.example",
          "x-forwarded-host": "also-spoofed.example",
          "x-forwarded-proto": "http",
        },
      })
    );
    expect(publicRes.status).toBe(307);
    expect(publicRes.headers.get("location")).toBe(
      "https://public.pingufunk.example/login?next=%2Fsettings"
    );
  });

  it("protects /api/metrics and /api/diagnostics/[id] behind Web-UI auth when configured (Welle 1 P5)", async () => {
    process.env.PINGUFUNK_UI_PASSWORD = "proxy-origin-password";
    const token = createUiSessionToken("proxy-origin-password");

    const unauthMetrics = await proxy(new NextRequest("http://localhost:6767/api/metrics"));
    expect(unauthMetrics.status).toBe(401);

    const unauthDiag = await proxy(
      new NextRequest("http://localhost:6767/api/diagnostics/11111111-1111-4111-8111-111111111111")
    );
    expect(unauthDiag.status).toBe(401);

    const authMetrics = await proxy(
      new NextRequest("http://localhost:6767/api/metrics", {
        headers: { Cookie: `${UI_SESSION_COOKIE_NAME}=${token}` },
      })
    );
    expect(authMetrics.status).toBe(200);
  });
});

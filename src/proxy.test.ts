import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { NextRequest } from "next/server";
import {
  createUiSessionToken,
  FORWARD_AUTH_SECRET_HEADER,
  UI_SESSION_COOKIE_NAME,
  UI_SESSION_REFRESH_INTERVAL_SECONDS,
} from "@/lib/ui-auth";
import {
  createInMemoryUiSessionRevocationStore,
  setUiSessionRevocationStoreForTests,
} from "@/lib/ui-session-revocation";
import { proxy } from "./proxy";

describe("Next 16 reverse-proxy redirect origin resolution & proxy trust anchor (P1.3 / R1.4a)", () => {
  beforeEach(() => {
    setUiSessionRevocationStoreForTests(createInMemoryUiSessionRevocationStore());
  });

  afterEach(() => {
    delete process.env.PINGUFUNK_UI_PASSWORD;
    delete process.env.PINGUFUNK_UI_PASSWORD_FILE;
    delete process.env.PINGUFUNK_FORWARD_AUTH_SECRET;
    delete process.env.PINGUFUNK_FORWARD_AUTH_SECRET_FILE;
    delete process.env.PINGUFUNK_PUBLIC_URL;
    setUiSessionRevocationStoreForTests(null);
  });

  it("ignores spoofed X-Forwarded-* headers without a proxy trust anchor and resolves HTTPS external origin when verified", async () => {
    process.env.PINGUFUNK_UI_PASSWORD = "proxy-origin-password";

    // Without PINGUFUNK_FORWARD_AUTH_SECRET: spoofed X-Forwarded-Proto & X-Forwarded-Host are ignored.
    const untrustedRes = await proxy(
      new NextRequest("http://0.0.0.0:6767/shows?type=movies", {
        headers: {
          host: "pingufunk.example",
          "x-forwarded-host": "evil.example",
          "x-forwarded-proto": "http, https",
        },
      })
    );
    expect(untrustedRes.status).toBe(307);
    expect(untrustedRes.headers.get("location")).toBe(
      "http://pingufunk.example/login?next=%2Fshows%3Ftype%3Dmovies"
    );
    expect(untrustedRes.headers.get("strict-transport-security")).toBeNull();

    // With verified PINGUFUNK_FORWARD_AUTH_SECRET: reverse-proxy HTTPS origin & HSTS apply cleanly.
    process.env.PINGUFUNK_FORWARD_AUTH_SECRET = "trusted-proxy-origin-secret";
    const trustedRes = await proxy(
      new NextRequest("http://0.0.0.0:6767/shows?type=movies", {
        headers: {
          host: "pingufunk.example",
          "x-forwarded-proto": "http, https",
          [FORWARD_AUTH_SECRET_HEADER]: "trusted-proxy-origin-secret",
        },
      })
    );
    expect(trustedRes.status).toBe(307);
    expect(trustedRes.headers.get("location")).toBe(
      "https://pingufunk.example/login?next=%2Fshows%3Ftype%3Dmovies"
    );
    expect(trustedRes.headers.get("strict-transport-security")).toContain("max-age=31536000");
  });

  it("prefers rightmost X-Forwarded-Host over spoofed leftmost hops when trusted and gives PINGUFUNK_PUBLIC_URL highest authority", async () => {
    process.env.PINGUFUNK_UI_PASSWORD = "proxy-origin-password";
    process.env.PINGUFUNK_FORWARD_AUTH_SECRET = "trusted-proxy-origin-secret";
    const token = createUiSessionToken("proxy-origin-password");

    const xfhRes = await proxy(
      new NextRequest("http://127.0.0.1:6767/login?next=%2Fdownloads%3Ftab%3Dhistory", {
        headers: {
          host: "127.0.0.1:6767",
          "x-forwarded-host": "evil.example, media.home.example",
          "x-forwarded-proto": "https",
          [FORWARD_AUTH_SECRET_HEADER]: "trusted-proxy-origin-secret",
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
          [FORWARD_AUTH_SECRET_HEADER]: "trusted-proxy-origin-secret",
        },
      })
    );
    expect(publicRes.status).toBe(307);
    expect(publicRes.headers.get("location")).toBe(
      "https://public.pingufunk.example/login?next=%2Fsettings"
    );
  });

  it("refreshes sliding idle session cookie once the refresh interval elapses", async () => {
    process.env.PINGUFUNK_UI_PASSWORD = "sliding-refresh-password";
    const staleActiveMs = Date.now() - (UI_SESSION_REFRESH_INTERVAL_SECONDS + 120) * 1000;
    const oldToken = createUiSessionToken("sliding-refresh-password", { nowMs: staleActiveMs });

    const res = await proxy(
      new NextRequest("http://localhost:3000/api/settings", {
        headers: { Cookie: `${UI_SESSION_COOKIE_NAME}=${oldToken}` },
      })
    );
    expect(res.status).toBe(200);
    const refreshedCookie = res.cookies.get(UI_SESSION_COOKIE_NAME)?.value;
    expect(refreshedCookie).toBeTruthy();
    expect(refreshedCookie).not.toBe(oldToken);
  });
});

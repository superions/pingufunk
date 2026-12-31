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

  it("emits unique per-request CSP nonces without script unsafe-inline and sets COOP only on trustworthy origins (R1.4b)", async () => {
    const first = await proxy(new NextRequest("http://localhost:6767/"));
    const second = await proxy(new NextRequest("http://localhost:6767/"));

    const csp1 = first.headers.get("content-security-policy") ?? "";
    const csp2 = second.headers.get("content-security-policy") ?? "";
    const nonce1 = csp1.match(/script-src 'self' 'nonce-([A-Za-z0-9+/=]+)'/)?.[1];
    const nonce2 = csp2.match(/script-src 'self' 'nonce-([A-Za-z0-9+/=]+)'/)?.[1];

    expect(nonce1).toBeTruthy();
    expect(nonce2).toBeTruthy();
    expect(nonce1).not.toBe(nonce2);
    // Production/test script-src must never allow 'unsafe-inline' or 'unsafe-eval'.
    const scriptDirective = csp1
      .split(";")
      .map((part) => part.trim())
      .find((part) => part.startsWith("script-src "));
    expect(scriptDirective).toBe(`script-src 'self' 'nonce-${nonce1}'`);
    expect(csp1).toContain("style-src 'self' 'unsafe-inline'");

    // Forwarded request headers carry matching x-nonce and CSP for Next.js 16.5 SSR hydration.
    expect(first.headers.get("x-middleware-request-x-nonce")).toBe(nonce1);
    expect(first.headers.get("x-middleware-request-content-security-policy")).toBe(csp1);

    // Localhost receives COOP: same-origin (trustworthy origin).
    expect(first.headers.get("cross-origin-opener-policy")).toBe("same-origin");

    // Plain LAN HTTP does NOT receive COOP (prevents Chrome console warnings on untrustworthy origins).
    const lanHttp = await proxy(
      new NextRequest("http://0.0.0.0:6767/", {
        headers: { host: "192.168.1.50:6767" },
      })
    );
    expect(lanHttp.headers.get("cross-origin-opener-policy")).toBeNull();
    expect(lanHttp.headers.get("strict-transport-security")).toBeNull();

    // HTTPS (direct or via PINGUFUNK_PUBLIC_URL) receives both COOP and HSTS.
    process.env.PINGUFUNK_PUBLIC_URL = "https://pingufunk.example";
    const httpsRes = await proxy(
      new NextRequest("http://0.0.0.0:6767/", {
        headers: { host: "192.168.1.50:6767" },
      })
    );
    expect(httpsRes.headers.get("cross-origin-opener-policy")).toBe("same-origin");
    expect(httpsRes.headers.get("strict-transport-security")).toContain("max-age=31536000");
  });

  it("exempts /api/metrics from proxy Web-UI blocking so API-key Prometheus scrapers reach the route guard (R7.1)", async () => {
    process.env.PINGUFUNK_UI_PASSWORD = "super-secret-ui-password";
    const metricsRes = await proxy(
      new NextRequest("http://localhost:6767/api/metrics", {
        headers: { "X-Api-Key": "prometheus-key" },
      })
    );
    expect(metricsRes.status).toBe(200);
    expect(metricsRes.headers.get("x-middleware-next")).toBe("1");

    // Regular UI API routes remain blocked with 401 without session cookie.
    const diagRes = await proxy(
      new NextRequest(
        "http://localhost:6767/api/diagnostics/decisions/00000000-0000-4000-8000-000000000000"
      )
    );
    expect(diagRes.status).toBe(401);
  });
});

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const { getUiSessionEpochMock } = vi.hoisted(() => ({
  getUiSessionEpochMock: vi.fn<() => Promise<number>>(),
}));

vi.mock("@/lib/ui-session-revocation", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/ui-session-revocation")>()),
  getUiSessionEpoch: getUiSessionEpochMock,
}));

import {
  resetLoginRateLimitsForTest,
  UI_SESSION_COOKIE_NAME,
  verifyUiSessionToken,
} from "@/lib/ui-auth";
import { UiSessionEpochUnavailableError } from "@/lib/ui-session-revocation";
import { POST } from "./route";

describe("/api/auth/login route", () => {
  beforeEach(() => {
    vi.unstubAllEnvs();
    resetLoginRateLimitsForTest();
    getUiSessionEpochMock.mockReset();
    getUiSessionEpochMock.mockResolvedValue(0);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    resetLoginRateLimitsForTest();
  });

  it("returns enabled=false when UI auth is disabled and 503 when misconfigured", async () => {
    vi.stubEnv("PINGUFUNK_UI_PASSWORD", undefined);
    vi.stubEnv("PINGUFUNK_UI_PASSWORD_FILE", undefined);
    const disabled = await POST(
      new NextRequest("http://localhost:3000/api/auth/login", {
        method: "POST",
        headers: { Host: "localhost:3000", Origin: "http://localhost:3000" },
      })
    );
    expect(disabled.status).toBe(200);
    expect(disabled.headers.get("cache-control")).toBe("no-store");
    expect(await disabled.json()).toEqual({ success: true, enabled: false });

    vi.stubEnv("PINGUFUNK_UI_PASSWORD", "direct-pass");
    vi.stubEnv("PINGUFUNK_UI_PASSWORD_FILE", "/nonexistent/ui.pass");
    const misconfigured = await POST(
      new NextRequest("http://localhost:3000/api/auth/login", {
        method: "POST",
        headers: { Host: "localhost:3000", Origin: "http://localhost:3000" },
      })
    );
    expect(misconfigured.status).toBe(503);
    expect(await misconfigured.json()).toEqual({
      error: "Web-UI-Authentifizierung ist fehlkonfiguriert.",
    });
  });

  it("blocks cross-origin CSRF with 403 and invalid JSON/missing password with 400", async () => {
    vi.stubEnv("PINGUFUNK_UI_PASSWORD", "super-secret-pass");
    const csrfRes = await POST(
      new NextRequest("http://localhost:3000/api/auth/login", {
        method: "POST",
        headers: { Host: "localhost:3000", Origin: "https://attacker.invalid" },
        body: JSON.stringify({ password: "super-secret-pass" }),
      })
    );
    expect(csrfRes.status).toBe(403);

    const badJson = await POST(
      new NextRequest("http://localhost:3000/api/auth/login", {
        method: "POST",
        headers: { Host: "localhost:3000", Origin: "http://localhost:3000" },
        body: "{not-json",
      })
    );
    expect(badJson.status).toBe(400);

    const missingPw = await POST(
      new NextRequest("http://localhost:3000/api/auth/login", {
        method: "POST",
        headers: {
          Host: "localhost:3000",
          Origin: "http://localhost:3000",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ password: 12345 }),
      })
    );
    expect(missingPw.status).toBe(400);
  });

  it("enforces per-client 429 lockout with Retry-After, sets Secure HttpOnly cookie on HTTPS, and clears failures on login", async () => {
    vi.stubEnv("PINGUFUNK_UI_PASSWORD", "valid-password-123");

    const loginAttempt = (password: string, ip: string, proto = "http") =>
      POST(
        new NextRequest(`${proto}://rundfunk.example/api/auth/login`, {
          method: "POST",
          headers: {
            Host: "rundfunk.example",
            Origin: `${proto}://rundfunk.example`,
            "Content-Type": "application/json",
            "x-forwarded-for": ip,
            "x-forwarded-proto": proto,
          },
          body: JSON.stringify({ password }),
        })
      );

    // 5 failed attempts -> 401; 6th immediate attempt triggers progressive 429 with Retry-After,
    // and 35 rapid attempts from Client A never block an independent Client B.
    for (let i = 0; i < 5; i++) {
      const res = await loginAttempt("wrong-pass", "203.0.113.10");
      expect(res.status).toBe(401);
    }
    for (let i = 0; i < 30; i++) {
      const locked = await loginAttempt("wrong-pass", "203.0.113.10");
      expect(locked.status).toBe(429);
      expect(Number(locked.headers.get("retry-after"))).toBeGreaterThan(0);
    }

    // Different client IP succeeds over HTTPS and receives verifiable Secure HttpOnly session cookie.
    const okRes = await loginAttempt("valid-password-123", "203.0.113.20", "https");
    expect(okRes.status).toBe(200);
    expect(okRes.headers.get("cache-control")).toBe("no-store");
    const cookie = okRes.cookies.get(UI_SESSION_COOKIE_NAME);
    expect(cookie?.value).toBeTruthy();
    expect(verifyUiSessionToken(cookie!.value, "valid-password-123")).toBe(true);
    const setCookieHeader = okRes.headers.get("set-cookie") ?? "";
    expect(setCookieHeader).toContain("HttpOnly");
    expect(setCookieHeader).toContain("Secure");
    expect(setCookieHeader.toLowerCase()).toContain("samesite=lax");

    // Same IP with prior failed attempts gets its failure window cleared after a successful login.
    for (let i = 0; i < 4; i++) {
      expect((await loginAttempt("wrong-pass", "203.0.113.30")).status).toBe(401);
    }
    expect((await loginAttempt("valid-password-123", "203.0.113.30")).status).toBe(200);
    // All 5 failures in a fresh window stay 401 (proving the prior 4 failures were cleared).
    for (let i = 0; i < 5; i++) {
      expect((await loginAttempt("wrong-pass", "203.0.113.30")).status).toBe(401);
    }
    expect((await loginAttempt("valid-password-123", "203.0.113.30")).status).toBe(429);
  });

  it("binds issued session cookies to the active revocation epoch and fails closed with 503 if epoch read fails (W2.1)", async () => {
    vi.stubEnv("PINGUFUNK_UI_PASSWORD", "epoch-login-pass");
    getUiSessionEpochMock.mockResolvedValueOnce(4);

    const okRes = await POST(
      new NextRequest("http://localhost:3000/api/auth/login", {
        method: "POST",
        headers: {
          Host: "localhost:3000",
          Origin: "http://localhost:3000",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ password: "epoch-login-pass" }),
      })
    );
    expect(okRes.status).toBe(200);
    const cookie = okRes.cookies.get(UI_SESSION_COOKIE_NAME)?.value;
    expect(cookie?.startsWith("v2.4.")).toBe(true);
    expect(verifyUiSessionToken(cookie, "epoch-login-pass", Date.now(), 4)).toBe(true);
    expect(verifyUiSessionToken(cookie, "epoch-login-pass", Date.now(), 0)).toBe(false);

    getUiSessionEpochMock.mockRejectedValueOnce(new UiSessionEpochUnavailableError());
    const outageRes = await POST(
      new NextRequest("http://localhost:3000/api/auth/login", {
        method: "POST",
        headers: {
          Host: "localhost:3000",
          Origin: "http://localhost:3000",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ password: "epoch-login-pass" }),
      })
    );
    expect(outageRes.status).toBe(503);
    expect(outageRes.cookies.get(UI_SESSION_COOKIE_NAME)).toBeUndefined();
  });
});

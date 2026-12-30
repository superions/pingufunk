import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { clearActivities, listActivities } from "@/lib/activity-log";
import {
  FORWARD_AUTH_SECRET_HEADER,
  resetLoginRateLimitsForTest,
  UI_SESSION_COOKIE_NAME,
  verifyUiSessionToken,
} from "@/lib/ui-auth";
import {
  createInMemoryUiSessionRevocationStore,
  setUiSessionRevocationStoreForTests,
} from "@/lib/ui-session-revocation";
import { POST } from "./route";

describe("/api/auth/login route (E5.1 / R1.4a)", () => {
  beforeEach(() => {
    vi.unstubAllEnvs();
    resetLoginRateLimitsForTest();
    clearActivities();
    setUiSessionRevocationStoreForTests(createInMemoryUiSessionRevocationStore());
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    resetLoginRateLimitsForTest();
    clearActivities();
    setUiSessionRevocationStoreForTests(null);
  });

  it("returns enabled=false when UI auth is disabled, 403 in Forward-Auth-only mode, and 503 when misconfigured", async () => {
    vi.stubEnv("PINGUFUNK_UI_PASSWORD", undefined);
    vi.stubEnv("PINGUFUNK_UI_PASSWORD_FILE", undefined);
    vi.stubEnv("PINGUFUNK_FORWARD_AUTH_SECRET", undefined);
    vi.stubEnv("PINGUFUNK_FORWARD_AUTH_SECRET_FILE", undefined);
    const disabled = await POST(
      new NextRequest("http://localhost:3000/api/auth/login", {
        method: "POST",
        headers: { Host: "localhost:3000", Origin: "http://localhost:3000" },
      })
    );
    expect(disabled.status).toBe(200);
    expect(disabled.headers.get("cache-control")).toBe("no-store");
    expect(await disabled.json()).toEqual({ success: true, enabled: false });

    vi.stubEnv("PINGUFUNK_FORWARD_AUTH_SECRET", "fwd-only-secret");
    const fwdOnly = await POST(
      new NextRequest("http://localhost:3000/api/auth/login", {
        method: "POST",
        headers: { Host: "localhost:3000", Origin: "http://localhost:3000" },
      })
    );
    expect(fwdOnly.status).toBe(403);
    vi.stubEnv("PINGUFUNK_FORWARD_AUTH_SECRET", undefined);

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

  it("ignores spoofed X-Forwarded-For without a proxy trust secret so rotating headers cannot bypass rate limiting", async () => {
    vi.stubEnv("PINGUFUNK_UI_PASSWORD", "valid-password-123");
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

    // Rotating X-Forwarded-For on every request still shares the single "local" bucket!
    for (let i = 0; i < 5; i++) {
      const res = await POST(
        new NextRequest("http://localhost:3000/api/auth/login", {
          method: "POST",
          headers: {
            Host: "localhost:3000",
            Origin: "http://localhost:3000",
            "Content-Type": "application/json",
            "x-forwarded-for": `198.51.100.${i + 1}`,
          },
          body: JSON.stringify({ password: "wrong-candidate-pass" }),
        })
      );
      expect(res.status).toBe(401);
    }

    const locked = await POST(
      new NextRequest("http://localhost:3000/api/auth/login", {
        method: "POST",
        headers: {
          Host: "localhost:3000",
          Origin: "http://localhost:3000",
          "Content-Type": "application/json",
          "x-forwarded-for": "198.51.100.99",
        },
        body: JSON.stringify({ password: "wrong-candidate-pass" }),
      })
    );
    expect(locked.status).toBe(429);
    expect(Number(locked.headers.get("retry-after"))).toBeGreaterThan(0);

    // Failed logins and 429 lockouts emit structured logger.warn + activity-log audit events without leaking passwords.
    expect(warnSpy).toHaveBeenCalled();
    const activities = listActivities();
    expect(
      activities.some((a) => a.type === "auth.login_failed" && a.errorCode === "HTTP_401")
    ).toBe(true);
    expect(
      activities.some((a) => a.type === "auth.login_lockout" && a.errorCode === "HTTP_429")
    ).toBe(true);
    expect(JSON.stringify(activities)).not.toContain("wrong-candidate-pass");
  });

  it("enforces per-client 429 lockout behind verified proxy secret, sets Secure HttpOnly cookie on HTTPS, and clears failures on login", async () => {
    vi.stubEnv("PINGUFUNK_UI_PASSWORD", "valid-password-123");
    vi.stubEnv("PINGUFUNK_FORWARD_AUTH_SECRET", "login-trusted-proxy-secret");
    vi.spyOn(console, "warn").mockImplementation(() => {});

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
            [FORWARD_AUTH_SECRET_HEADER]: "login-trusted-proxy-secret",
          },
          body: JSON.stringify({ password }),
        })
      );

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
    for (let i = 0; i < 5; i++) {
      expect((await loginAttempt("wrong-pass", "203.0.113.30")).status).toBe(401);
    }
    expect((await loginAttempt("valid-password-123", "203.0.113.30")).status).toBe(429);
  });
});

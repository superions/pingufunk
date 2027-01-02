import { createHmac } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const { getUiSessionEpochMock } = vi.hoisted(() => ({
  getUiSessionEpochMock: vi.fn<() => Promise<number>>(),
}));

vi.mock("./ui-session-revocation", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./ui-session-revocation")>()),
  getUiSessionEpoch: getUiSessionEpochMock,
}));

import {
  checkLoginRateLimit,
  clearLoginFailures,
  createUiSessionToken,
  getUiAuthConfig,
  isHttpsRequest,
  loginClientKey,
  recordLoginFailure,
  resetLoginRateLimitsForTest,
  sanitizeNextPath,
  UI_SESSION_COOKIE_NAME,
  UI_SESSION_TTL_SECONDS,
  verifyUiPassword,
  verifyUiSessionToken,
} from "./ui-auth";
import { UiSessionEpochUnavailableError } from "./ui-session-revocation";
import { proxy } from "@/proxy";

describe("Optional Web-UI authentication & Next 16 proxy (E5.1)", () => {
  const tempDirs: string[] = [];

  beforeEach(() => {
    getUiSessionEpochMock.mockReset();
    getUiSessionEpochMock.mockResolvedValue(0);
  });

  afterEach(async () => {
    delete process.env.PINGUFUNK_UI_PASSWORD;
    delete process.env.PINGUFUNK_UI_PASSWORD_FILE;
    delete process.env.PINGUFUNK_PUBLIC_URL;
    resetLoginRateLimitsForTest();
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it("stays disabled by default and passes all UI & API traffic through", async () => {
    expect(await getUiAuthConfig()).toEqual({ state: "disabled" });
    const homeRes = await proxy(new NextRequest("http://localhost:3000/"));
    expect(homeRes.status).toBe(200);
    const apiRes = await proxy(new NextRequest("http://localhost:3000/api/settings"));
    expect(apiRes.status).toBe(200);
  });

  it("signs, validates, and rejects tampered/expired/wrong-secret session tokens", () => {
    const now = 1_800_000_000_000;
    const token = createUiSessionToken("correct-horse-battery", now);
    expect(verifyUiSessionToken(token, "correct-horse-battery", now + 1000)).toBe(true);
    expect(verifyUiSessionToken(token, "wrong-password", now + 1000)).toBe(false);
    expect(verifyUiSessionToken(`${token}tampered`, "correct-horse-battery", now + 1000)).toBe(
      false
    );
    expect(
      verifyUiSessionToken(
        token,
        "correct-horse-battery",
        now + (UI_SESSION_TTL_SECONDS + 10) * 1000
      )
    ).toBe(false);
    expect(verifyUiPassword("correct-horse-battery", "correct-horse-battery")).toBe(true);
    expect(verifyUiPassword("wrong", "correct-horse-battery")).toBe(false);
  });

  it("protects UI pages and UI APIs when PINGUFUNK_UI_PASSWORD_FILE is set while keeping Arr/health exempt", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "pf-ui-auth-"));
    tempDirs.push(dir);
    const secretFile = path.join(dir, "ui-pass.secret");
    await fs.writeFile(secretFile, "super-secret-ui-pass\n", "utf8");
    process.env.PINGUFUNK_UI_PASSWORD_FILE = secretFile;

    // Unauthenticated UI page redirects to /login with safe next query.
    const showsRes = await proxy(new NextRequest("http://localhost:3000/shows?type=movies"));
    expect(showsRes.status).toBe(307);
    expect(showsRes.headers.get("location")).toBe(
      "http://localhost:3000/login?next=%2Fshows%3Ftype%3Dmovies"
    );

    // Unauthenticated UI APIs return 401.
    for (const apiPath of ["/api/settings", "/api/downloads", "/api/events"]) {
      const res = await proxy(new NextRequest(`http://localhost:3000${apiPath}`));
      expect(res.status).toBe(401);
    }

    // Valid session cookie unlocks both pages and UI APIs.
    const token = createUiSessionToken("super-secret-ui-pass");
    const authedApi = await proxy(
      new NextRequest("http://localhost:3000/api/settings", {
        headers: { Cookie: `${UI_SESSION_COOKIE_NAME}=${token}` },
      })
    );
    expect(authedApi.status).toBe(200);

    // Arr & health contracts stay completely unaffected by UI auth (including trailing slashes).
    for (const exempt of [
      "/api/newznab?t=caps",
      "/api/newznab/?t=caps",
      "/api/newznab/api?t=caps",
      "/api?mode=version",
      "/api/?mode=version",
      "/api/download?mode=queue",
      "/api/download/?mode=queue",
      "/api/health",
      "/api/health/",
      "/login",
      "/api/auth/session",
    ]) {
      const res = await proxy(new NextRequest(`http://localhost:3000${exempt}`));
      expect(res.status).toBe(200);
    }
  });

  it("fails closed with 503 when PINGUFUNK_UI_PASSWORD configuration is invalid or conflicting", async () => {
    process.env.PINGUFUNK_UI_PASSWORD = "direct-pass";
    process.env.PINGUFUNK_UI_PASSWORD_FILE = "/nonexistent/ui-pass.secret";
    expect(await getUiAuthConfig()).toEqual({ state: "misconfigured" });

    const pageRes = await proxy(new NextRequest("http://localhost:3000/"));
    expect(pageRes.status).toBe(503);
    const apiRes = await proxy(new NextRequest("http://localhost:3000/api/settings"));
    expect(apiRes.status).toBe(503);

    // Health and Arr endpoints remain reachable even when UI auth is misconfigured.
    const healthRes = await proxy(new NextRequest("http://localhost:3000/api/health"));
    expect(healthRes.status).toBe(200);
    const newznabRes = await proxy(new NextRequest("http://localhost:3000/api/newznab?t=caps"));
    expect(newznabRes.status).toBe(200);
  });

  it("applies progressive per-client login backoff, hard-locks at 10 failures, and clears after success", () => {
    let now = 1_800_000_000_000;
    // Failures 1..4 stay unthrottled so normal admin typos never lock out.
    for (let i = 0; i < 4; i++) {
      expect(checkLoginRateLimit("10.0.0.5", now).allowed).toBe(true);
      recordLoginFailure("10.0.0.5", now);
    }
    expect(checkLoginRateLimit("10.0.0.5", now).allowed).toBe(true);

    // Failure 5 activates progressive backoff (2s, 4s, 8s, 16s, 32s).
    recordLoginFailure("10.0.0.5", now);
    const afterFifth = checkLoginRateLimit("10.0.0.5", now + 500);
    expect(afterFifth.allowed).toBe(false);
    if (!afterFifth.allowed) expect(afterFifth.retryAfterSeconds).toBe(2);

    // Advancing past each progressive delay unlocks until failure 10 triggers the 15-minute lockout.
    now += 2_500;
    for (let i = 5; i < 10; i++) {
      expect(checkLoginRateLimit("10.0.0.5", now).allowed).toBe(true);
      recordLoginFailure("10.0.0.5", now);
      now += 35_000;
    }
    const hardLocked = checkLoginRateLimit("10.0.0.5", now);
    expect(hardLocked.allowed).toBe(false);
    if (!hardLocked.allowed) expect(hardLocked.retryAfterSeconds).toBeGreaterThan(600);

    clearLoginFailures("10.0.0.5");
    expect(checkLoginRateLimit("10.0.0.5", now).allowed).toBe(true);
  });

  it("sanitizes post-login redirect paths against open redirects and ASCII control characters", () => {
    expect(sanitizeNextPath("/downloads?tab=history")).toBe("/downloads?tab=history");
    expect(sanitizeNextPath("/search?q=was?jetzt&a=1")).toBe("/search?q=was?jetzt&a=1");
    expect(sanitizeNextPath("//evil.example/phish")).toBe("/");
    expect(sanitizeNextPath("/\\evil.example")).toBe("/");
    expect(sanitizeNextPath("/\t/evil.example")).toBe("/");
    expect(sanitizeNextPath("/\n/evil.example")).toBe("/");
    expect(sanitizeNextPath("/\r/evil.example")).toBe("/");
    expect(sanitizeNextPath("/\x00/evil.example")).toBe("/");
    expect(sanitizeNextPath("/foo\\bar")).toBe("/");
    expect(sanitizeNextPath("https://evil.example")).toBe("/");
    expect(sanitizeNextPath("/login?next=/")).toBe("/");
    expect(sanitizeNextPath("/login/?next=/")).toBe("/");
    expect(sanitizeNextPath("/api/settings")).toBe("/");
    expect(sanitizeNextPath("/api")).toBe("/");
  });

  it("resists leftmost X-Forwarded-For spoofing, isolates per-client lockouts, and uses rightmost X-Forwarded-Proto", async () => {
    const spoofedA = new NextRequest("http://localhost:3000/api/auth/login", {
      headers: { "x-forwarded-for": "1.1.1.1, 192.168.2.50" },
    });
    const spoofedB = new NextRequest("http://localhost:3000/api/auth/login", {
      headers: { "x-forwarded-for": "2.2.2.2, 192.168.2.50" },
    });
    expect(loginClientKey(spoofedA)).toBe("192.168.2.50");
    expect(loginClientKey(spoofedB)).toBe("192.168.2.50");

    // 35 failures from Client A lock Client A out without locking out an independent Client B.
    const now = 1_800_000_000_000;
    for (let i = 0; i < 35; i++) {
      recordLoginFailure("10.0.0.1", now + i);
    }
    const clientA = checkLoginRateLimit("10.0.0.1", now + 1000);
    expect(clientA.allowed).toBe(false);
    if (!clientA.allowed) expect(clientA.retryAfterSeconds).toBeGreaterThan(600);
    expect(checkLoginRateLimit("10.9.9.9", now + 1000).allowed).toBe(true);

    // Direct HTTPS or HTTPS PINGUFUNK_PUBLIC_URL cannot be downgraded by X-Forwarded-Proto: http.
    expect(
      isHttpsRequest(
        new NextRequest("https://rundfunk.example/api/auth/login", {
          headers: { "x-forwarded-proto": "http" },
        })
      )
    ).toBe(true);
    process.env.PINGUFUNK_PUBLIC_URL = "https://rundfunk.example";
    expect(
      isHttpsRequest(
        new NextRequest("http://localhost:3000/api/auth/login", {
          headers: { "x-forwarded-proto": "https, http" },
        })
      )
    ).toBe(true);
    delete process.env.PINGUFUNK_PUBLIC_URL;
    expect(
      isHttpsRequest(
        new NextRequest("http://localhost:3000/api/auth/login", {
          headers: { "x-forwarded-proto": "http, https" },
        })
      )
    ).toBe(true);
    expect(
      isHttpsRequest(
        new NextRequest("http://localhost:3000/api/auth/login", {
          headers: { "x-forwarded-proto": "https, http" },
        })
      )
    ).toBe(false);
  });

  it("emits CSP on every response, HSTS on HTTPS requests, and preserves query strings containing '?'", async () => {
    const httpRes = await proxy(new NextRequest("http://localhost:3000/"));
    expect(httpRes.headers.get("content-security-policy")).toContain("default-src 'self'");
    expect(httpRes.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
    expect(httpRes.headers.get("content-security-policy")).not.toContain("'unsafe-eval'");
    expect(httpRes.headers.get("strict-transport-security")).toBeNull();

    const httpsRes = await proxy(
      new NextRequest("https://rundfunk.example/", {
        headers: { "x-forwarded-proto": "https" },
      })
    );
    expect(httpsRes.headers.get("strict-transport-security")).toContain("max-age=31536000");

    process.env.PINGUFUNK_UI_PASSWORD = "pw-query-test";
    const token = createUiSessionToken("pw-query-test");
    const loginRedirect = await proxy(
      new NextRequest(
        `http://localhost:3000/login?next=${encodeURIComponent("/search?q=was?jetzt&a=1")}`,
        { headers: { Cookie: `${UI_SESSION_COOKIE_NAME}=${token}` } }
      )
    );
    expect(loginRedirect.status).toBe(307);
    expect(loginRedirect.headers.get("location")).toBe(
      "http://localhost:3000/search?q=was?jetzt&a=1"
    );
  });

  it("enforces monotonic v2 session epochs, retires legacy v1 cookies on revocation, and fails closed with 503 when epoch is unavailable (W2.1)", async () => {
    const now = 1_800_000_000_000;
    const password = "epoch-secret-password";
    const key = createHmac("sha256", password).update("pingufunk-ui-session-key-v1").digest();
    const expSec = Math.floor(now / 1000) + UI_SESSION_TTL_SECONDS;
    const v1Payload = `v1.${expSec}.${"a".repeat(32)}`;
    const v1Sig = createHmac("sha256", key).update(v1Payload).digest("base64url");
    const legacyV1Token = `${v1Payload}.${v1Sig}`;

    // Legacy v1 token accepted only at epoch 0; rejected immediately once epoch >= 1.
    expect(verifyUiSessionToken(legacyV1Token, password, now, 0)).toBe(true);
    expect(verifyUiSessionToken(legacyV1Token, password, now, 1)).toBe(false);

    // v2 token requires exact epoch match (zero same-second relogin race) and rejects leading zeros.
    const epoch0Token = createUiSessionToken(password, now, 0);
    const epoch1Token = createUiSessionToken(password, now, 1);
    expect(epoch0Token.startsWith("v2.0.")).toBe(true);
    expect(epoch1Token.startsWith("v2.1.")).toBe(true);
    expect(verifyUiSessionToken(epoch0Token, password, now, 0)).toBe(true);
    expect(verifyUiSessionToken(epoch0Token, password, now, 1)).toBe(false);
    expect(verifyUiSessionToken(epoch1Token, password, now, 1)).toBe(true);
    expect(verifyUiSessionToken(epoch1Token, password, now, 0)).toBe(false);

    const paddedPayload = `v2.01.${expSec}.${"b".repeat(32)}`;
    const paddedSig = createHmac("sha256", key).update(paddedPayload).digest("base64url");
    expect(verifyUiSessionToken(`${paddedPayload}.${paddedSig}`, password, now, 1)).toBe(false);

    // Proxy rejects revoked epoch-0 cookie when active epoch advances to 1, accepts epoch-1 cookie.
    process.env.PINGUFUNK_UI_PASSWORD = password;
    const liveEpoch0 = createUiSessionToken(password, Date.now(), 0);
    const liveEpoch1 = createUiSessionToken(password, Date.now(), 1);
    getUiSessionEpochMock.mockResolvedValue(1);

    const revokedApi = await proxy(
      new NextRequest("http://localhost:3000/api/settings", {
        headers: { Cookie: `${UI_SESSION_COOKIE_NAME}=${liveEpoch0}` },
      })
    );
    expect(revokedApi.status).toBe(401);

    const freshApi = await proxy(
      new NextRequest("http://localhost:3000/api/settings", {
        headers: { Cookie: `${UI_SESSION_COOKIE_NAME}=${liveEpoch1}` },
      })
    );
    expect(freshApi.status).toBe(200);

    // Fail closed with 503 when epoch cannot be verified, while /login, /api/health, and Arr stay reachable.
    getUiSessionEpochMock.mockRejectedValue(new UiSessionEpochUnavailableError());
    const api503 = await proxy(
      new NextRequest("http://localhost:3000/api/settings", {
        headers: { Cookie: `${UI_SESSION_COOKIE_NAME}=${liveEpoch1}` },
      })
    );
    expect(api503.status).toBe(503);
    const page503 = await proxy(
      new NextRequest("http://localhost:3000/settings", {
        headers: { Cookie: `${UI_SESSION_COOKIE_NAME}=${liveEpoch1}` },
      })
    );
    expect(page503.status).toBe(503);
    const loginStillReachable = await proxy(
      new NextRequest("http://localhost:3000/login", {
        headers: { Cookie: `${UI_SESSION_COOKIE_NAME}=${liveEpoch1}` },
      })
    );
    expect(loginStillReachable.status).toBe(200);
    expect((await proxy(new NextRequest("http://localhost:3000/api/health"))).status).toBe(200);
    expect((await proxy(new NextRequest("http://localhost:3000/api/newznab?t=caps"))).status).toBe(
      200
    );
  });
});

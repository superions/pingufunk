import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { NextRequest } from "next/server";
import {
  checkLoginRateLimit,
  clearLoginFailures,
  createUiSessionToken,
  extractTrustedForwardAuthUser,
  FORWARD_AUTH_SECRET_HEADER,
  FORWARD_AUTH_USER_HEADER,
  getForwardAuthConfig,
  getUiAuthConfig,
  isHttpsRequest,
  loginClientKey,
  parseAndVerifyUiSessionToken,
  recordLoginFailure,
  refreshUiSessionToken,
  resetLoginRateLimitsForTest,
  resolveRequestPublicOrigin,
  sanitizeNextPath,
  UI_SESSION_COOKIE_NAME,
  UI_SESSION_IDLE_TTL_SECONDS,
  UI_SESSION_REFRESH_INTERVAL_SECONDS,
  UI_SESSION_TTL_SECONDS,
  verifyUiPassword,
  verifyUiSessionToken,
} from "./ui-auth";
import {
  createInMemoryUiSessionRevocationStore,
  setUiSessionRevocationStoreForTests,
} from "./ui-session-revocation";
import { proxy } from "@/proxy";
import { POST as logoutPost } from "@/app/api/auth/logout/route";
import { GET as sessionGet } from "@/app/api/auth/session/route";

describe("Optional Web-UI authentication, proxy trust anchor & session revocation (E5.1 / R1.4a)", () => {
  const tempDirs: string[] = [];

  beforeEach(() => {
    setUiSessionRevocationStoreForTests(createInMemoryUiSessionRevocationStore());
    process.env.PINGUFUNK_WRITES_ENABLED = "1";
  });

  afterEach(async () => {
    delete process.env.PINGUFUNK_UI_PASSWORD;
    delete process.env.PINGUFUNK_UI_PASSWORD_FILE;
    delete process.env.PINGUFUNK_FORWARD_AUTH_SECRET;
    delete process.env.PINGUFUNK_FORWARD_AUTH_SECRET_FILE;
    delete process.env.PINGUFUNK_PUBLIC_URL;
    process.env.PINGUFUNK_WRITES_ENABLED = "1";
    resetLoginRateLimitsForTest();
    setUiSessionRevocationStoreForTests(null);
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it("stays disabled by default and passes all UI & API traffic through", async () => {
    expect(await getUiAuthConfig()).toEqual({ state: "disabled" });
    expect(await getForwardAuthConfig()).toEqual({ state: "disabled" });
    const homeRes = await proxy(new NextRequest("http://localhost:3000/"));
    expect(homeRes.status).toBe(200);
    const apiRes = await proxy(new NextRequest("http://localhost:3000/api/settings"));
    expect(apiRes.status).toBe(200);
  });

  it("enforces v2 session signatures, 24h idle timeout, fixed 7-day absolute TTL, and epoch revocation", () => {
    const now = 1_800_000_000_000;
    const token = createUiSessionToken("correct-horse-battery", { nowMs: now, epoch: 2 });
    expect(
      verifyUiSessionToken(token, "correct-horse-battery", { nowMs: now + 1000, minEpoch: 2 })
    ).toBe(true);
    expect(verifyUiSessionToken(token, "wrong-password", { nowMs: now + 1000, minEpoch: 2 })).toBe(
      false
    );
    expect(
      verifyUiSessionToken(`${token}tampered`, "correct-horse-battery", {
        nowMs: now + 1000,
        minEpoch: 2,
      })
    ).toBe(false);

    // Revocation epoch rejects older tokens immediately.
    expect(
      verifyUiSessionToken(token, "correct-horse-battery", { nowMs: now + 1000, minEpoch: 3 })
    ).toBe(false);

    // Idle timeout expires inactive sessions after 24h even though 7-day absolute TTL has not elapsed.
    expect(
      verifyUiSessionToken(token, "correct-horse-battery", {
        nowMs: now + (UI_SESSION_IDLE_TTL_SECONDS + 1) * 1000,
        minEpoch: 2,
      })
    ).toBe(false);

    // Sliding refresh updates lastActiveAtSec without extending fixed 7-day absolute expiry.
    const refreshTime = now + (UI_SESSION_REFRESH_INTERVAL_SECONDS + 60) * 1000;
    const parsed = parseAndVerifyUiSessionToken(token, "correct-horse-battery", {
      nowMs: refreshTime,
      minEpoch: 2,
    });
    expect(parsed.valid).toBe(true);
    if (parsed.valid) {
      expect(parsed.needsIdleRefresh).toBe(true);
      const refreshed = refreshUiSessionToken(parsed, "correct-horse-battery", refreshTime);
      expect(
        verifyUiSessionToken(refreshed, "correct-horse-battery", {
          nowMs: refreshTime + (UI_SESSION_IDLE_TTL_SECONDS - 60) * 1000,
          minEpoch: 2,
        })
      ).toBe(true);
      // Fixed 7-day absolute TTL still holds after sliding refreshes.
      expect(
        verifyUiSessionToken(refreshed, "correct-horse-battery", {
          nowMs: now + (UI_SESSION_TTL_SECONDS + 10) * 1000,
          minEpoch: 2,
        })
      ).toBe(false);
    }

    // Legacy v1 tokens (4 segments) are rejected.
    expect(
      verifyUiSessionToken(
        "v1.1800100000.0123456789abcdef0123456789abcdef.sig",
        "correct-horse-battery",
        now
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

  it("revokes stolen session cookies server-side on POST /api/auth/logout and degrades honestly in read-only mode", async () => {
    process.env.PINGUFUNK_UI_PASSWORD = "logout-revocation-secret";
    const stolenToken = createUiSessionToken("logout-revocation-secret", { epoch: 0 });
    const cookieHeader = `${UI_SESSION_COOKIE_NAME}=${stolenToken}`;

    // Before logout: cookie unlocks both proxy and /api/auth/session.
    expect(
      (
        await proxy(
          new NextRequest("http://localhost:3000/api/settings", {
            headers: { Cookie: cookieHeader },
          })
        )
      ).status
    ).toBe(200);

    // Unauthenticated logout must NOT revoke the active administrator's session.
    const unauthLogout = await logoutPost(
      new NextRequest("http://localhost:3000/api/auth/logout", {
        method: "POST",
        headers: { Host: "localhost:3000", Origin: "http://localhost:3000" },
      })
    );
    expect(unauthLogout.status).toBe(200);
    expect(await unauthLogout.json()).toMatchObject({ success: true, serverRevoked: false });
    expect(
      (
        await proxy(
          new NextRequest("http://localhost:3000/api/settings", {
            headers: { Cookie: cookieHeader },
          })
        )
      ).status
    ).toBe(200);

    // Read-only mode clears cookie cleanly without throwing or writing to DB.
    process.env.PINGUFUNK_WRITES_ENABLED = "0";
    const roLogout = await logoutPost(
      new NextRequest("http://localhost:3000/api/auth/logout", {
        method: "POST",
        headers: {
          Host: "localhost:3000",
          Origin: "http://localhost:3000",
          Cookie: cookieHeader,
        },
      })
    );
    expect(roLogout.status).toBe(200);
    expect(await roLogout.json()).toMatchObject({
      success: true,
      serverRevoked: false,
      readOnly: true,
    });
    expect(roLogout.headers.get("set-cookie")).toContain("Max-Age=0");

    // Write mode: authenticated logout bumps epoch -> stolen cookie immediately gets 401!
    process.env.PINGUFUNK_WRITES_ENABLED = "1";
    const realLogout = await logoutPost(
      new NextRequest("http://localhost:3000/api/auth/logout", {
        method: "POST",
        headers: {
          Host: "localhost:3000",
          Origin: "http://localhost:3000",
          Cookie: cookieHeader,
        },
      })
    );
    expect(realLogout.status).toBe(200);
    expect(await realLogout.json()).toMatchObject({ success: true, serverRevoked: true });

    const stolenApiRes = await proxy(
      new NextRequest("http://localhost:3000/api/settings", {
        headers: { Cookie: cookieHeader },
      })
    );
    expect(stolenApiRes.status).toBe(401);

    const stolenSessionRes = await sessionGet(
      new NextRequest("http://localhost:3000/api/auth/session", {
        headers: { Cookie: cookieHeader },
      })
    );
    expect(await stolenSessionRes.json()).toMatchObject({
      enabled: true,
      authenticated: false,
      mode: "password",
    });
  });

  it("enforces Forward-Auth strictly behind PINGUFUNK_FORWARD_AUTH_SECRET and prevents Remote-User spoofing", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "pf-fwd-auth-"));
    tempDirs.push(dir);
    const secretFile = path.join(dir, "proxy.secret");
    await fs.writeFile(secretFile, "trusted-reverse-proxy-secret-xyz\n", "utf8");
    process.env.PINGUFUNK_FORWARD_AUTH_SECRET_FILE = secretFile;

    // Spoofed Remote-User without matching X-Pingufunk-Proxy-Secret is rejected with 401.
    const spoofedNoSecret = await proxy(
      new NextRequest("http://127.0.0.1:6767/api/settings", {
        headers: { [FORWARD_AUTH_USER_HEADER]: "admin" },
      })
    );
    expect(spoofedNoSecret.status).toBe(401);

    const spoofedWrongSecret = await proxy(
      new NextRequest("http://127.0.0.1:6767/", {
        headers: {
          [FORWARD_AUTH_SECRET_HEADER]: "wrong-secret",
          [FORWARD_AUTH_USER_HEADER]: "admin",
        },
      })
    );
    expect(spoofedWrongSecret.status).toBe(401);

    // Valid secret without Remote-User (or with control chars) fails closed with 401.
    const missingUser = await proxy(
      new NextRequest("http://127.0.0.1:6767/api/settings", {
        headers: { [FORWARD_AUTH_SECRET_HEADER]: "trusted-reverse-proxy-secret-xyz" },
      })
    );
    expect(missingUser.status).toBe(401);

    const fwdCfg = await getForwardAuthConfig();
    expect(
      extractTrustedForwardAuthUser(
        new NextRequest("http://127.0.0.1:6767/", {
          headers: {
            [FORWARD_AUTH_SECRET_HEADER]: "trusted-reverse-proxy-secret-xyz",
            [FORWARD_AUTH_USER_HEADER]: "alice\x7fevil",
          },
        }),
        fwdCfg
      )
    ).toBeNull();
    expect(
      extractTrustedForwardAuthUser(
        new NextRequest("http://127.0.0.1:6767/", {
          headers: {
            [FORWARD_AUTH_SECRET_HEADER]: "trusted-reverse-proxy-secret-xyz",
            [FORWARD_AUTH_USER_HEADER]: "a".repeat(129),
          },
        }),
        fwdCfg
      )
    ).toBeNull();

    // Valid secret + valid Remote-User unlocks pages, APIs, and /api/auth/session.
    const validHeaders = {
      [FORWARD_AUTH_SECRET_HEADER]: "trusted-reverse-proxy-secret-xyz",
      [FORWARD_AUTH_USER_HEADER]: "alice@home.example",
    };
    expect(
      (
        await proxy(
          new NextRequest("http://127.0.0.1:6767/api/settings", { headers: validHeaders })
        )
      ).status
    ).toBe(200);
    expect(
      (await proxy(new NextRequest("http://127.0.0.1:6767/shows", { headers: validHeaders })))
        .status
    ).toBe(200);

    const sessionRes = await sessionGet(
      new NextRequest("http://127.0.0.1:6767/api/auth/session", { headers: validHeaders })
    );
    expect(await sessionRes.json()).toEqual({
      enabled: true,
      authenticated: true,
      status: "present",
      mode: "forward-auth",
    });

    // Arr & health endpoints stay exempt in Forward-Auth mode.
    expect((await proxy(new NextRequest("http://127.0.0.1:6767/api/health"))).status).toBe(200);
    expect((await proxy(new NextRequest("http://127.0.0.1:6767/api/newznab?t=caps"))).status).toBe(
      200
    );

    // When PINGUFUNK_UI_PASSWORD is ALSO configured, Remote-User + proxy secret NEVER bypasses password auth!
    process.env.PINGUFUNK_UI_PASSWORD = "required-password";
    const dualBypassAttempt = await proxy(
      new NextRequest("http://127.0.0.1:6767/api/settings", { headers: validHeaders })
    );
    expect(dualBypassAttempt.status).toBe(401);
  });

  it("fails closed with 503 when UI password or Forward-Auth secret is misconfigured", async () => {
    process.env.PINGUFUNK_UI_PASSWORD = "direct-pass";
    process.env.PINGUFUNK_UI_PASSWORD_FILE = "/nonexistent/ui-pass.secret";
    expect(await getUiAuthConfig()).toEqual({ state: "misconfigured" });

    expect((await proxy(new NextRequest("http://localhost:3000/"))).status).toBe(503);
    expect((await proxy(new NextRequest("http://localhost:3000/api/settings"))).status).toBe(503);

    // Health and Arr endpoints remain reachable even when UI auth is misconfigured.
    expect((await proxy(new NextRequest("http://localhost:3000/api/health"))).status).toBe(200);
    expect((await proxy(new NextRequest("http://localhost:3000/api/newznab?t=caps"))).status).toBe(
      200
    );

    delete process.env.PINGUFUNK_UI_PASSWORD;
    delete process.env.PINGUFUNK_UI_PASSWORD_FILE;
    process.env.PINGUFUNK_FORWARD_AUTH_SECRET_FILE = "/nonexistent/proxy.secret";
    expect(await getForwardAuthConfig()).toEqual({ state: "misconfigured" });
    expect((await proxy(new NextRequest("http://localhost:3000/api/settings"))).status).toBe(503);
  });

  it("applies progressive per-client login backoff, hard-locks at 10 failures, and clears after success", () => {
    let now = 1_800_000_000_000;
    for (let i = 0; i < 4; i++) {
      expect(checkLoginRateLimit("10.0.0.5", now).allowed).toBe(true);
      recordLoginFailure("10.0.0.5", now);
    }
    expect(checkLoginRateLimit("10.0.0.5", now).allowed).toBe(true);

    recordLoginFailure("10.0.0.5", now);
    const afterFifth = checkLoginRateLimit("10.0.0.5", now + 500);
    expect(afterFifth.allowed).toBe(false);
    if (!afterFifth.allowed) expect(afterFifth.retryAfterSeconds).toBe(2);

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

  it("ignores spoofed X-Forwarded-* / X-Real-IP headers by default and honors rightmost hops only when trustProxy=true", () => {
    const spoofedA = new NextRequest("http://localhost:3000/api/auth/login", {
      headers: {
        "x-forwarded-for": "1.1.1.1, 192.168.2.50",
        "x-forwarded-host": "evil.example",
        "x-forwarded-proto": "https",
        "x-real-ip": "9.9.9.9",
      },
    });
    const spoofedB = new NextRequest("http://localhost:3000/api/auth/login", {
      headers: { "x-forwarded-for": "2.2.2.2, 192.168.2.50" },
    });

    // Without verified proxy trust: all forwarding headers are ignored!
    expect(loginClientKey(spoofedA)).toBe("local");
    expect(loginClientKey(spoofedB)).toBe("local");
    expect(isHttpsRequest(spoofedA)).toBe(false);
    expect(resolveRequestPublicOrigin(spoofedA)).toBe("http://localhost:3000");

    // With verified proxy trust: rightmost hop wins (resisting leftmost spoofing).
    expect(loginClientKey(spoofedA, { trustProxy: true })).toBe("192.168.2.50");
    expect(loginClientKey(spoofedB, { trustProxy: true })).toBe("192.168.2.50");
    expect(isHttpsRequest(spoofedA, { trustProxy: true })).toBe(true);
    expect(resolveRequestPublicOrigin(spoofedA, { trustProxy: true })).toBe("https://evil.example");

    // Direct HTTPS or HTTPS PINGUFUNK_PUBLIC_URL cannot be downgraded by X-Forwarded-Proto: http.
    expect(
      isHttpsRequest(
        new NextRequest("https://rundfunk.example/api/auth/login", {
          headers: { "x-forwarded-proto": "http" },
        }),
        { trustProxy: true }
      )
    ).toBe(true);
    process.env.PINGUFUNK_PUBLIC_URL = "https://rundfunk.example";
    expect(
      isHttpsRequest(
        new NextRequest("http://localhost:3000/api/auth/login", {
          headers: { "x-forwarded-proto": "https, http" },
        }),
        { trustProxy: true }
      )
    ).toBe(true);
    delete process.env.PINGUFUNK_PUBLIC_URL;
    expect(
      isHttpsRequest(
        new NextRequest("http://localhost:3000/api/auth/login", {
          headers: { "x-forwarded-proto": "http, https" },
        }),
        { trustProxy: true }
      )
    ).toBe(true);
    expect(
      isHttpsRequest(
        new NextRequest("http://localhost:3000/api/auth/login", {
          headers: { "x-forwarded-proto": "https, http" },
        }),
        { trustProxy: true }
      )
    ).toBe(false);
  });

  it("emits CSP on every response, HSTS on HTTPS requests, and preserves query strings containing '?'", async () => {
    const httpRes = await proxy(new NextRequest("http://localhost:3000/"));
    expect(httpRes.headers.get("content-security-policy")).toContain("default-src 'self'");
    expect(httpRes.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
    expect(httpRes.headers.get("content-security-policy")).not.toContain("'unsafe-eval'");
    expect(httpRes.headers.get("strict-transport-security")).toBeNull();

    // Spoofed X-Forwarded-Proto without proxy trust does NOT trigger HSTS on plain HTTP.
    const spoofedProtoRes = await proxy(
      new NextRequest("http://localhost:3000/", {
        headers: { "x-forwarded-proto": "https" },
      })
    );
    expect(spoofedProtoRes.headers.get("strict-transport-security")).toBeNull();

    const httpsRes = await proxy(new NextRequest("https://rundfunk.example/"));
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
});

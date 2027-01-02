import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const { getUiSessionEpochMock, revokeAllUiSessionsMock } = vi.hoisted(() => ({
  getUiSessionEpochMock: vi.fn<() => Promise<number>>(),
  revokeAllUiSessionsMock: vi.fn<() => Promise<number>>(),
}));

vi.mock("@/lib/ui-session-revocation", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/ui-session-revocation")>()),
  getUiSessionEpoch: getUiSessionEpochMock,
  revokeAllUiSessions: revokeAllUiSessionsMock,
}));

import { createUiSessionToken, UI_SESSION_COOKIE_NAME } from "@/lib/ui-auth";
import { UiSessionEpochUnavailableError } from "@/lib/ui-session-revocation";
import { POST } from "./route";

function postLogoutAll(options?: { cookie?: string; origin?: string; proto?: "http" | "https" }) {
  const proto = options?.proto ?? "http";
  const headers: Record<string, string> = {
    Host: "rundfunk.example",
    Origin: options?.origin ?? `${proto}://rundfunk.example`,
    "x-forwarded-proto": proto,
  };
  if (options?.cookie) {
    headers.Cookie = `${UI_SESSION_COOKIE_NAME}=${options.cookie}`;
  }
  return POST(
    new NextRequest(`${proto}://rundfunk.example/api/auth/logout-all`, {
      method: "POST",
      headers,
    })
  );
}

describe("POST /api/auth/logout-all (W2.1)", () => {
  beforeEach(() => {
    vi.unstubAllEnvs();
    vi.stubEnv("PINGUFUNK_WRITES_ENABLED", "1");
    getUiSessionEpochMock.mockReset();
    revokeAllUiSessionsMock.mockReset();
    getUiSessionEpochMock.mockResolvedValue(2);
    revokeAllUiSessionsMock.mockResolvedValue(3);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("returns enabled=false when UI auth is disabled and 503 when misconfigured", async () => {
    vi.stubEnv("PINGUFUNK_UI_PASSWORD", undefined);
    vi.stubEnv("PINGUFUNK_UI_PASSWORD_FILE", undefined);
    const disabled = await postLogoutAll();
    expect(disabled.status).toBe(200);
    expect(await disabled.json()).toEqual({ success: true, enabled: false });
    expect(revokeAllUiSessionsMock).not.toHaveBeenCalled();

    vi.stubEnv("PINGUFUNK_UI_PASSWORD", "direct-pass");
    vi.stubEnv("PINGUFUNK_UI_PASSWORD_FILE", "/nonexistent/pass.secret");
    const misconfigured = await postLogoutAll();
    expect(misconfigured.status).toBe(503);
    expect(revokeAllUiSessionsMock).not.toHaveBeenCalled();
  });

  it("blocks cross-origin CSRF with 403 and unauthenticated/stale cookies with 401 even in read-only mode", async () => {
    vi.stubEnv("PINGUFUNK_UI_PASSWORD", "secret-pass");
    const validToken = createUiSessionToken("secret-pass", Date.now(), 2);
    const staleToken = createUiSessionToken("secret-pass", Date.now(), 1);

    const csrfRes = await postLogoutAll({
      cookie: validToken,
      origin: "https://attacker.invalid",
    });
    expect(csrfRes.status).toBe(403);
    expect(revokeAllUiSessionsMock).not.toHaveBeenCalled();

    // Unauthenticated callers must get 401 even when PINGUFUNK_WRITES_ENABLED=0 (no maintenance leak).
    vi.stubEnv("PINGUFUNK_WRITES_ENABLED", "0");
    expect((await postLogoutAll()).status).toBe(401);
    expect((await postLogoutAll({ cookie: staleToken })).status).toBe(401);
    expect((await postLogoutAll({ cookie: "forged" })).status).toBe(401);
    expect(revokeAllUiSessionsMock).not.toHaveBeenCalled();

    // Authenticated caller in read-only maintenance mode receives 503 without mutating epoch.
    const readOnlyRes = await postLogoutAll({ cookie: validToken });
    expect(readOnlyRes.status).toBe(503);
    expect(revokeAllUiSessionsMock).not.toHaveBeenCalled();
  });

  it("fails closed with 503 when epoch cannot be read, and revokes all sessions + clears cookie for authenticated callers", async () => {
    vi.stubEnv("PINGUFUNK_UI_PASSWORD", "secret-pass");
    const validToken = createUiSessionToken("secret-pass", Date.now(), 2);

    getUiSessionEpochMock.mockRejectedValueOnce(new UiSessionEpochUnavailableError());
    const unavailable = await postLogoutAll({ cookie: validToken });
    expect(unavailable.status).toBe(503);
    expect(revokeAllUiSessionsMock).not.toHaveBeenCalled();

    const okRes = await postLogoutAll({ cookie: validToken, proto: "https" });
    expect(okRes.status).toBe(200);
    expect(okRes.headers.get("cache-control")).toBe("no-store");
    expect(await okRes.json()).toEqual({ success: true, enabled: true });
    expect(revokeAllUiSessionsMock).toHaveBeenCalledOnce();

    const setCookie = okRes.headers.get("set-cookie") ?? "";
    expect(setCookie).toContain(`${UI_SESSION_COOKIE_NAME}=`);
    expect(setCookie).toContain("Max-Age=0");
    expect(setCookie).toContain("HttpOnly");
    expect(setCookie).toContain("Secure");
  });
});

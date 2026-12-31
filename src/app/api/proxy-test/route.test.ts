import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const { testYtdlpMock, testProxyMock } = vi.hoisted(() => ({
  testYtdlpMock: vi.fn(),
  testProxyMock: vi.fn(),
}));

vi.mock("@/lib/ytdlp-binary", () => ({
  testYtdlp: testYtdlpMock,
  testProxy: testProxyMock,
}));

import { ProxyConfigurationError } from "@/lib/http-transport";
import { GET, POST } from "./route";

describe("/api/proxy-test route", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.unstubAllEnvs();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("GET returns yt-dlp availability result and redacts thrown errors as 500", async () => {
    testYtdlpMock.mockResolvedValueOnce({ success: true, version: "2026.01.01" });
    const okRes = await GET(new NextRequest("http://localhost:3000/api/proxy-test"));
    expect(okRes.status).toBe(200);
    expect(await okRes.json()).toEqual({ success: true, version: "2026.01.01" });
    expect(testYtdlpMock).toHaveBeenCalledWith({ allowInstall: false });

    testYtdlpMock.mockRejectedValueOnce(new Error("spawn failed with secret-token=leak123"));
    const errRes = await GET(new NextRequest("http://localhost:3000/api/proxy-test"));
    expect(errRes.status).toBe(500);
    const errBody = (await errRes.json()) as { success: boolean; error: string };
    expect(errBody).toEqual({ success: false, error: "yt-dlp-Prüfung fehlgeschlagen." });
    expect(errBody.error).not.toContain("leak123");
  });

  it("POST blocks cross-origin CSRF with 403 before running tools", async () => {
    const res = await POST(
      new NextRequest("http://localhost:3000/api/proxy-test", {
        method: "POST",
        headers: { origin: "https://attacker.example", host: "localhost:3000" },
      })
    );
    expect(res.status).toBe(403);
    expect(testYtdlpMock).not.toHaveBeenCalled();
    expect(testProxyMock).not.toHaveBeenCalled();
  });

  it("POST remains allowed during read-only maintenance mode (PINGUFUNK_WRITES_ENABLED=0)", async () => {
    vi.stubEnv("PINGUFUNK_WRITES_ENABLED", "0");
    testYtdlpMock.mockResolvedValueOnce({ success: true, version: "2026.01.01" });
    testProxyMock.mockResolvedValueOnce({ success: true, proxyConfigured: true });

    const res = await POST(
      new NextRequest("http://localhost:3000/api/proxy-test", {
        method: "POST",
        headers: { origin: "http://localhost:3000", host: "localhost:3000" },
      })
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ success: true, proxyConfigured: true });
    expect(testProxyMock).toHaveBeenCalledTimes(1);
  });

  it("POST short-circuits without invoking testProxy when yt-dlp is unavailable", async () => {
    testYtdlpMock.mockResolvedValueOnce({ success: false, error: "binary missing" });

    const res = await POST(
      new NextRequest("http://localhost:3000/api/proxy-test", { method: "POST" })
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      success: false,
      error: "yt-dlp nicht verfügbar: binary missing",
    });
    expect(testProxyMock).not.toHaveBeenCalled();
  });

  it("POST returns redacted 500 if testProxy throws unexpectedly", async () => {
    testYtdlpMock.mockResolvedValueOnce({ success: true });
    testProxyMock.mockRejectedValueOnce(new Error("socks5://user:pass@proxy.internal failed"));

    const res = await POST(
      new NextRequest("http://localhost:3000/api/proxy-test", { method: "POST" })
    );
    expect(res.status).toBe(500);
    const body = (await res.json()) as { success: boolean; error: string };
    expect(body).toEqual({ success: false, error: "Proxy-Test fehlgeschlagen." });
    expect(body.error).not.toContain("pass");
  });

  it("POST forwards optional scope (orf/srf/youtube/default), rejects invalid scope with 400, and surfaces ProxyConfigurationError safely (R1.2)", async () => {
    const invalidScope = await POST(
      new NextRequest("http://localhost:3000/api/proxy-test", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ scope: "ard" }),
      })
    );
    expect(invalidScope.status).toBe(400);
    expect(testYtdlpMock).not.toHaveBeenCalled();

    testYtdlpMock.mockResolvedValueOnce({ success: true, version: "2026.01.01" });
    testProxyMock.mockResolvedValueOnce({ success: true, scope: "orf" });
    const orfRes = await POST(
      new NextRequest("http://localhost:3000/api/proxy-test", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ scope: "orf" }),
      })
    );
    expect(orfRes.status).toBe(200);
    expect(await orfRes.json()).toEqual({ success: true, scope: "orf" });
    expect(testProxyMock).toHaveBeenCalledWith(undefined, { allowInstall: false, scope: "orf" });

    testYtdlpMock.mockResolvedValueOnce({ success: true });
    testProxyMock.mockRejectedValueOnce(
      new ProxyConfigurationError(
        "Unsupported proxy protocol: only http:// and https:// proxies are supported"
      )
    );
    const socksRes = await POST(
      new NextRequest("http://localhost:3000/api/proxy-test", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ scope: "youtube" }),
      })
    );
    expect(socksRes.status).toBe(200);
    expect(await socksRes.json()).toEqual({
      success: false,
      scope: "youtube",
      error: "Unsupported proxy protocol: only http:// and https:// proxies are supported",
    });
  });
});

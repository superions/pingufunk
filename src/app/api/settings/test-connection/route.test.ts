import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { CredentialConfigurationError } from "@/lib/credential-settings";
import { setHostLookupImplementationForTests } from "@/lib/ip-safety";
import { ArrRequestError, createReadOnlyArrJsonClient } from "@/lib/read-only-arr-client";

const { getSettingMock, getCredentialSettingMock, externalCredentialMock } = vi.hoisted(() => ({
  getSettingMock: vi.fn(),
  getCredentialSettingMock: vi.fn(),
  externalCredentialMock: vi.fn(),
}));

vi.mock("@/lib/settings", () => ({
  getSetting: getSettingMock,
  getCredentialSetting: getCredentialSettingMock,
}));

vi.mock("@/lib/credential-settings", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/credential-settings")>();
  return {
    ...actual,
    externalCredential: externalCredentialMock,
  };
});

import { POST } from "./route";

function postTarget(body: unknown, headers: Record<string, string> = {}) {
  return POST(
    new NextRequest("http://localhost:3000/api/settings/test-connection", {
      method: "POST",
      headers: {
        Host: "localhost:3000",
        Origin: "http://localhost:3000",
        "Content-Type": "application/json",
        ...headers,
      },
      body: typeof body === "string" ? body : JSON.stringify(body),
    })
  );
}

describe("/api/settings/test-connection route", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getSettingMock.mockResolvedValue(null);
    getCredentialSettingMock.mockResolvedValue(null);
    externalCredentialMock.mockResolvedValue({ configured: false, value: null });
  });

  afterEach(() => {
    setHostLookupImplementationForTests(null);
    vi.unstubAllGlobals();
  });

  it("blocks cross-origin CSRF (403) and rejects invalid target or malformed JSON (400)", async () => {
    const csrf = await postTarget({ target: "sonarr" }, { Origin: "https://evil.invalid" });
    expect(csrf.status).toBe(403);

    const badTarget = await postTarget({ target: "prowlarr" });
    expect(badTarget.status).toBe(400);

    const badJson = await postTarget("{not-json");
    expect(badJson.status).toBe(400);
  });

  it("tests sonarr and radarr URL/credential validation, auth errors, and version extraction", async () => {
    // Missing URL
    const noUrl = await (await postTarget({ target: "sonarr" })).json();
    expect(noUrl).toMatchObject({ ok: false, target: "sonarr" });

    // Unsafe URL with embedded userinfo -> ArrRequestError mapped cleanly
    getSettingMock.mockResolvedValueOnce("http://user:pw@sonarr.internal:8989");
    externalCredentialMock.mockResolvedValueOnce({ configured: true, value: "arr-secret" });
    const badUrl = await (await postTarget({ target: "sonarr" })).json();
    expect(badUrl.ok).toBe(false);
    expect(badUrl.detail).toContain("Ungültige Basis-URL");
    expect(JSON.stringify(badUrl)).not.toContain("user:pw");

    // Radarr reachable -> returns version
    getSettingMock.mockResolvedValueOnce("http://radarr.internal:7878");
    externalCredentialMock.mockResolvedValueOnce({ configured: true, value: "radarr-secret" });
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(JSON.stringify({ version: "6.4.4" }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          })
      )
    );
    const okRadarr = await (await postTarget({ target: "radarr" })).json();
    expect(okRadarr).toMatchObject({
      ok: true,
      target: "radarr",
      detail: "Erreichbar (Version 6.4.4).",
    });

    // Sonarr 401 rejected
    getSettingMock.mockResolvedValueOnce("http://sonarr.internal:8989");
    externalCredentialMock.mockResolvedValueOnce({ configured: true, value: "bad-key" });
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("Unauthorized", { status: 401 }))
    );
    const unauth = await (await postTarget({ target: "sonarr" })).json();
    expect(unauth).toMatchObject({ ok: false, target: "sonarr" });
    expect(unauth.detail).toContain("401");

    // Link-local cloud metadata target (169.254.169.254) is blocked fail-closed without calling fetch
    const fetchGuard = vi.fn(async () => new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", fetchGuard);
    getSettingMock.mockResolvedValueOnce("http://169.254.169.254");
    externalCredentialMock.mockResolvedValueOnce({ configured: true, value: "arr-secret" });
    const blockedMeta = await (await postTarget({ target: "sonarr" })).json();
    expect(blockedMeta.ok).toBe(false);
    expect(blockedMeta.detail).toContain("Link-Local");
    expect(fetchGuard).not.toHaveBeenCalled();

    // Legitimate Homelab RFC-1918 LAN IP remains allowed
    getSettingMock.mockResolvedValueOnce("http://192.168.1.10:8989");
    externalCredentialMock.mockResolvedValueOnce({ configured: true, value: "arr-secret" });
    fetchGuard.mockResolvedValueOnce(
      new Response(JSON.stringify({ version: "4.0.1" }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      })
    );
    const okLan = await (await postTarget({ target: "sonarr" })).json();
    expect(okLan).toMatchObject({
      ok: true,
      target: "sonarr",
      detail: "Erreichbar (Version 4.0.1).",
    });
  });

  it("tests tvdb, tmdb (JWT enforcement), srgssr (DB credential fallback), and CredentialConfigurationError/timeout", async () => {
    const fetchMock = vi.fn(async (url: string | URL, init?: RequestInit) => {
      const href = String(url);
      if (href.includes("thetvdb.com")) {
        expect(JSON.parse(String(init?.body))).toEqual({ apikey: "tvdb-db-key", pin: "9999" });
        return new Response(JSON.stringify({ data: { token: "jwt" } }), { status: 200 });
      }
      if (href.includes("themoviedb.org")) {
        expect(new Headers(init?.headers).get("authorization")).toBe("Bearer eyJ-valid-v4-token");
        return new Response(JSON.stringify({ images: {} }), { status: 200 });
      }
      if (href.includes("api.srgssr.ch")) {
        const expectedBasic = Buffer.from("srg-key:srg-secret").toString("base64");
        expect(new Headers(init?.headers).get("authorization")).toBe(`Basic ${expectedBasic}`);
        return new Response(JSON.stringify({ access_token: "tok" }), { status: 200 });
      }
      return new Response("Not Found", { status: 404 });
    });
    vi.stubGlobal("fetch", fetchMock);

    // TVDB via getCredentialSetting (supports env AND legacy DB fallback)
    getCredentialSettingMock.mockImplementation(async (key: string) =>
      key === "api.tvdb.key" ? "tvdb-db-key" : key === "api.tvdb.pin" ? "9999" : null
    );
    expect(await (await postTarget({ target: "tvdb" })).json()).toMatchObject({
      ok: true,
      target: "tvdb",
    });

    // TMDB rejects legacy v3 non-eyJ token without even calling fetch
    getCredentialSettingMock.mockResolvedValueOnce("legacy-v3-key");
    const legacyTmdb = await (await postTarget({ target: "tmdb" })).json();
    expect(legacyTmdb.ok).toBe(false);
    expect(legacyTmdb.detail).toContain("Bearer-JWT");

    // TMDB valid v4 JWT succeeds
    getCredentialSettingMock.mockResolvedValueOnce("eyJ-valid-v4-token");
    expect(await (await postTarget({ target: "tmdb" })).json()).toMatchObject({
      ok: true,
      target: "tmdb",
    });

    // SRG-SSR OAuth via getCredentialSetting succeeds
    getCredentialSettingMock.mockImplementation(async (key: string) =>
      key === "api.srgssr.consumerKey"
        ? "srg-key"
        : key === "api.srgssr.consumerSecret"
          ? "srg-secret"
          : null
    );
    expect(await (await postTarget({ target: "srgssr" })).json()).toMatchObject({
      ok: true,
      target: "srgssr",
    });

    // CredentialConfigurationError maps fail-closed without leaking path/secret
    getCredentialSettingMock.mockRejectedValueOnce(new CredentialConfigurationError());
    const credErr = await (await postTarget({ target: "tvdb" })).json();
    expect(credErr.ok).toBe(false);
    expect(credErr.detail).toContain("widersprüchlich");
    expect(credErr.detail).not.toContain("/run/secrets");

    // Network timeout maps cleanly
    getCredentialSettingMock.mockResolvedValueOnce("eyJ-valid-v4-token");
    fetchMock.mockRejectedValueOnce(new DOMException("Aborted", "TimeoutError"));
    const timedOut = await (await postTarget({ target: "tmdb" })).json();
    expect(timedOut.ok).toBe(false);
    expect(timedOut.detail).toContain("Zeitüberschreitung");
  });

  it("blocks link-local cloud metadata targets in createReadOnlyArrJsonClient before fetch while allowing LAN RFC-1918 hosts", async () => {
    const fetchSpy = vi.fn(
      async () =>
        new Response(JSON.stringify({ version: "4.0.1" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        })
    );
    vi.stubGlobal("fetch", fetchSpy);

    const literalMetaClient = createReadOnlyArrJsonClient("http://169.254.169.254", "arr-key");
    await expect(literalMetaClient("api/v3/system/status")).rejects.toThrow(ArrRequestError);
    expect(fetchSpy).not.toHaveBeenCalled();

    setHostLookupImplementationForTests(async () => [{ address: "169.254.169.254", family: 4 }]);
    const rebindMetaClient = createReadOnlyArrJsonClient(
      "http://sonarr-rebind.example:8989",
      "arr-key"
    );
    await expect(rebindMetaClient("api/v3/system/status")).rejects.toThrow(ArrRequestError);
    expect(fetchSpy).not.toHaveBeenCalled();

    setHostLookupImplementationForTests(async () => [{ address: "fe80::1", family: 6 }]);
    await expect(rebindMetaClient("api/v3/system/status")).rejects.toThrow(ArrRequestError);
    expect(fetchSpy).not.toHaveBeenCalled();

    setHostLookupImplementationForTests(null);
    const lanClient = createReadOnlyArrJsonClient("http://192.168.1.50:8989", "arr-key");
    expect(await lanClient("api/v3/system/status")).toEqual({ version: "4.0.1" });
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });
});

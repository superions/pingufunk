import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { CredentialConfigurationError } from "@/lib/credential-settings";
import { setHostLookupImplementationForTests } from "@/lib/ip-safety";
import { resolveSettingInvalidations } from "@/lib/settings-schema";

const {
  findUniqueMock,
  findManyMock,
  upsertMock,
  deleteMock,
  getCredentialSettingMock,
  clearSettingsCacheMock,
  clearMetadataCachesMock,
  clearSearchSnapshotsMock,
  clearTTLCacheMock,
  syncLocalCatalogueMock,
} = vi.hoisted(() => ({
  findUniqueMock: vi.fn(),
  findManyMock: vi.fn(),
  upsertMock: vi.fn(),
  deleteMock: vi.fn(),
  getCredentialSettingMock: vi.fn(),
  clearSettingsCacheMock: vi.fn(),
  clearMetadataCachesMock: vi.fn(),
  clearSearchSnapshotsMock: vi.fn(),
  clearTTLCacheMock: vi.fn(),
  syncLocalCatalogueMock: vi.fn(async () => ({ mode: "full", itemCount: 0, durationMs: 1 })),
}));

vi.mock("@/catalogue/sync", () => ({
  syncLocalCatalogue: syncLocalCatalogueMock,
}));

vi.mock("@/lib/db", () => ({
  prisma: {
    config: {
      findUnique: findUniqueMock,
      findMany: findManyMock,
      upsert: upsertMock,
      delete: deleteMock,
    },
  },
  writeTransaction: async (fn: (tx: { config: { upsert: typeof upsertMock } }) => unknown) =>
    fn({ config: { upsert: upsertMock } }),
}));

vi.mock("@/lib/settings", () => ({
  clearSettingsCache: clearSettingsCacheMock,
  getCredentialSetting: getCredentialSettingMock,
}));

vi.mock("@/lib/cache", () => ({
  clearMetadataCaches: clearMetadataCachesMock,
  clearSearchSnapshots: clearSearchSnapshotsMock,
  clearTTLCache: clearTTLCacheMock,
}));

vi.mock("@/lib/write-gate", () => ({
  writesEnabled: () => true,
  assertWritesEnabled: vi.fn(),
  writesDisabledResponse: vi.fn(),
}));

vi.mock("@/lib/activity-log", () => ({
  recordActivity: vi.fn(),
}));

import { DELETE, GET, POST } from "./route";

function postSettings(body: Record<string, unknown>) {
  return POST(
    new NextRequest("http://localhost:3000/api/settings", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: "http://localhost:3000",
        Host: "localhost:3000",
      },
      body: JSON.stringify(body),
    })
  );
}

describe("POST /api/settings declarative cache invalidation", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    findUniqueMock.mockResolvedValue(null);
    findManyMock.mockResolvedValue([]);
    getCredentialSettingMock.mockResolvedValue("");
    upsertMock.mockImplementation(({ create }: { create: { key: string; value: string } }) =>
      Promise.resolve({ key: create.key, value: create.value })
    );
  });

  it("maps each setting family cleanly in resolveSettingInvalidations", () => {
    expect(resolveSettingInvalidations(["download.path"])).toEqual({
      metadataCache: false,
      searchSnapshots: false,
      ttlCache: false,
    });
    expect(resolveSettingInvalidations(["download.quality"])).toEqual({
      metadataCache: false,
      searchSnapshots: true,
      ttlCache: false,
    });
    expect(resolveSettingInvalidations(["catalogue.minDurationSeconds"])).toEqual({
      metadataCache: false,
      searchSnapshots: true,
      ttlCache: false,
    });
    expect(resolveSettingInvalidations(["matching.strategy"])).toEqual({
      metadataCache: true,
      searchSnapshots: true,
      ttlCache: false,
    });
    expect(resolveSettingInvalidations(["cache.ttl.metadata"])).toEqual({
      metadataCache: true,
      searchSnapshots: true,
      ttlCache: true,
    });
    expect(resolveSettingInvalidations(["unknown.legacy.key"])).toEqual({
      metadataCache: false,
      searchSnapshots: false,
      ttlCache: false,
    });
  });

  it("invalidates only settings cache when saving an unrelated setting", async () => {
    const res = await postSettings({ "download.convertToMkv": "false" });
    expect(res.status).toBe(200);
    expect(clearSettingsCacheMock).toHaveBeenCalledTimes(1);
    expect(clearMetadataCachesMock).not.toHaveBeenCalled();
    expect(clearSearchSnapshotsMock).not.toHaveBeenCalled();
    expect(clearTTLCacheMock).not.toHaveBeenCalled();
  });

  it("invalidates search snapshots only for download.quality", async () => {
    const res = await postSettings({ "download.quality": "1080p" });
    expect(res.status).toBe(200);
    expect(clearSettingsCacheMock).toHaveBeenCalledTimes(1);
    expect(clearMetadataCachesMock).not.toHaveBeenCalled();
    expect(clearSearchSnapshotsMock).toHaveBeenCalledTimes(1);
    expect(clearTTLCacheMock).not.toHaveBeenCalled();
  });

  it("invalidates metadata cache and search snapshots for matching/provider/integration settings", async () => {
    const res = await postSettings({ "provider.orf.enabled": "true" });
    expect(res.status).toBe(200);
    expect(clearSettingsCacheMock).toHaveBeenCalledTimes(1);
    expect(clearMetadataCachesMock).toHaveBeenCalledTimes(1);
    expect(clearSearchSnapshotsMock).toHaveBeenCalledTimes(1);
    expect(clearTTLCacheMock).not.toHaveBeenCalled();
  });

  afterEach(() => {
    setHostLookupImplementationForTests(null);
    delete process.env.PINGUFUNK_FORWARD_AUTH_SECRET;
    delete process.env.PINGUFUNK_FORWARD_AUTH_SECRET_FILE;
  });

  it("reports broken credentials and legacy non-JWT TMDB v3 keys as HTTP 200 status=invalid instead of 500 or missing (R1.4a)", async () => {
    getCredentialSettingMock.mockImplementation(async (key: string) => {
      if (key === "api.tmdb.key") throw new CredentialConfigurationError();
      if (key === "api.tvdb.key") throw new CredentialConfigurationError();
      if (key === "api.srgssr.consumerKey") throw new CredentialConfigurationError();
      if (key === "download.proxyUrl") throw new CredentialConfigurationError();
      return "";
    });
    process.env.PINGUFUNK_FORWARD_AUTH_SECRET_FILE = "/nonexistent/fwd.secret";

    const bulkRes = await GET(new NextRequest("http://localhost:3000/api/settings"));
    expect(bulkRes.status).toBe(200);
    const bulkBody = await bulkRes.json();
    expect(bulkBody["api.tmdb.key"]).toBe("");
    expect(bulkBody["api.tvdb.key"]).toBe("");
    const statuses = Object.fromEntries(
      (bulkRes.headers.get("X-Pingufunk-Secret-Statuses") ?? "")
        .split(",")
        .map((pair) => pair.split("="))
    );
    expect(statuses.PINGUFUNK_TMDB_READ_TOKEN).toBe("invalid");
    expect(statuses.PINGUFUNK_TVDB_KEY).toBe("invalid");
    expect(statuses.PINGUFUNK_SRGSSR_CONSUMER_KEY).toBe("invalid");
    expect(statuses.PINGUFUNK_STREAMING_PROXY_URL).toBe("invalid");
    expect(statuses.PINGUFUNK_FORWARD_AUTH_SECRET).toBe("invalid");

    // Legacy 32-hex TMDB v3 key is explicitly reported as "invalid" (never silently "missing").
    delete process.env.PINGUFUNK_FORWARD_AUTH_SECRET_FILE;
    process.env.PINGUFUNK_FORWARD_AUTH_SECRET = "valid-forward-auth-secret";
    getCredentialSettingMock.mockImplementation(async (key: string) =>
      key === "api.tmdb.key" ? "0123456789abcdef0123456789abcdef" : ""
    );
    const legacyTmdbBulk = await GET(new NextRequest("http://localhost:3000/api/settings"));
    expect(legacyTmdbBulk.status).toBe(200);
    expect((await legacyTmdbBulk.json())["api.tmdb.key"]).toBe("");
    expect(legacyTmdbBulk.headers.get("X-Pingufunk-Secret-Statuses")).toContain(
      "PINGUFUNK_TMDB_READ_TOKEN=invalid"
    );
    expect(legacyTmdbBulk.headers.get("X-Pingufunk-Secret-Statuses")).toContain(
      "PINGUFUNK_FORWARD_AUTH_SECRET=present"
    );

    const legacyTmdbSingle = await GET(
      new NextRequest("http://localhost:3000/api/settings?key=api.tmdb.key")
    );
    expect(legacyTmdbSingle.status).toBe(200);
    expect(await legacyTmdbSingle.json()).toEqual({
      key: "api.tmdb.key",
      value: "",
      status: "invalid",
    });
    expect(legacyTmdbSingle.headers.get("X-Pingufunk-Secret-Statuses")).toBe(
      "PINGUFUNK_TMDB_READ_TOKEN=invalid"
    );

    // Valid Bearer-JWT TMDB Read Access Token is reported as "present" (masked, never raw).
    getCredentialSettingMock.mockImplementation(async (key: string) =>
      key === "api.tmdb.key" ? "eyJhbGciOiJIUzI1NiJ9.payload.sig" : ""
    );
    const validTmdb = await GET(
      new NextRequest("http://localhost:3000/api/settings?key=api.tmdb.key")
    );
    expect(validTmdb.status).toBe(200);
    expect(await validTmdb.json()).toEqual({
      key: "api.tmdb.key",
      value: "••••••••",
      status: "present",
    });
  });

  it("rejects cloud-metadata Arr URLs (literal and DNS-resolved) while allowing LAN URLs (R1.1)", async () => {
    const blockedLiteral = await postSettings({
      "integration.sonarr.url": "http://169.254.169.254",
    });
    expect(blockedLiteral.status).toBe(400);
    expect(upsertMock).not.toHaveBeenCalled();

    const blockedIpv6 = await postSettings({
      "integration.radarr.url": "http://[fe80::1]:7878",
    });
    expect(blockedIpv6.status).toBe(400);
    expect(upsertMock).not.toHaveBeenCalled();

    setHostLookupImplementationForTests(async () => [{ address: "169.254.169.254", family: 4 }]);
    const blockedDns = await postSettings({
      "integration.sonarr.url": "http://meta-rebind.example:8989",
    });
    expect(blockedDns.status).toBe(400);
    expect(upsertMock).not.toHaveBeenCalled();

    setHostLookupImplementationForTests(async () => [{ address: "192.168.1.50", family: 4 }]);
    const okLan = await postSettings({
      "integration.sonarr.url": "http://sonarr.lan.example:8989",
    });
    expect(okLan.status).toBe(200);
    expect(upsertMock).toHaveBeenCalledTimes(1);
  });

  it("invalidates metadata, search snapshots, and TTL cache for cache.ttl.metadata", async () => {
    const res = await postSettings({ "cache.ttl.metadata": "3600" });
    expect(res.status).toBe(200);
    expect(clearSettingsCacheMock).toHaveBeenCalledTimes(1);
    expect(clearMetadataCachesMock).toHaveBeenCalledTimes(1);
    expect(clearSearchSnapshotsMock).toHaveBeenCalledTimes(1);
    expect(clearTTLCacheMock).toHaveBeenCalledTimes(1);
    expect(syncLocalCatalogueMock).not.toHaveBeenCalled();
  });

  it("triggers forced background catalogue full sync on both POST and DELETE of catalogue.minDurationSeconds (R2.2b)", async () => {
    const postRes = await postSettings({ "catalogue.minDurationSeconds": "60" });
    expect(postRes.status).toBe(200);
    expect(syncLocalCatalogueMock).toHaveBeenCalledTimes(1);
    expect(syncLocalCatalogueMock).toHaveBeenLastCalledWith({ mode: "full", forceFull: true });

    deleteMock.mockResolvedValueOnce({ key: "catalogue.minDurationSeconds", value: "60" });
    const delRes = await DELETE(
      new NextRequest("http://localhost:3000/api/settings?key=catalogue.minDurationSeconds", {
        method: "DELETE",
        headers: {
          Origin: "http://localhost:3000",
          Host: "localhost:3000",
        },
      })
    );
    expect(delRes.status).toBe(200);
    expect(syncLocalCatalogueMock).toHaveBeenCalledTimes(2);
    expect(syncLocalCatalogueMock).toHaveBeenLastCalledWith({ mode: "full", forceFull: true });
  });
});

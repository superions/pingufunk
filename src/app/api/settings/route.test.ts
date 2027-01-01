import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { resolveSettingInvalidations } from "@/lib/settings-schema";

const {
  findUniqueMock,
  findManyMock,
  upsertMock,
  getCredentialSettingMock,
  clearSettingsCacheMock,
  clearMetadataCachesMock,
  clearSearchSnapshotsMock,
  clearTTLCacheMock,
} = vi.hoisted(() => ({
  findUniqueMock: vi.fn(),
  findManyMock: vi.fn(),
  upsertMock: vi.fn(),
  getCredentialSettingMock: vi.fn(),
  clearSettingsCacheMock: vi.fn(),
  clearMetadataCachesMock: vi.fn(),
  clearSearchSnapshotsMock: vi.fn(),
  clearTTLCacheMock: vi.fn(),
}));

vi.mock("@/lib/db", () => ({
  prisma: {
    config: {
      findUnique: findUniqueMock,
      findMany: findManyMock,
      upsert: upsertMock,
      delete: vi.fn(),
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

import { CredentialConfigurationError } from "@/lib/credential-settings";
import { GET, POST } from "./route";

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

  it("invalidates metadata, search snapshots, and TTL cache for cache.ttl.metadata", async () => {
    const res = await postSettings({ "cache.ttl.metadata": "3600" });
    expect(res.status).toBe(200);
    expect(clearSettingsCacheMock).toHaveBeenCalledTimes(1);
    expect(clearMetadataCachesMock).toHaveBeenCalledTimes(1);
    expect(clearSearchSnapshotsMock).toHaveBeenCalledTimes(1);
    expect(clearTTLCacheMock).toHaveBeenCalledTimes(1);
  });

  it("never returns 500 on CredentialConfigurationError for any secret and flags legacy non-JWT TMDB keys as invalid", async () => {
    getCredentialSettingMock.mockImplementation(async (key: string) => {
      if (key === "api.tvdb.key" || key === "download.proxyUrl") {
        throw new CredentialConfigurationError();
      }
      if (key === "api.tmdb.key") {
        return "0123456789abcdef0123456789abcdef"; // legacy v3 32-hex key (non-JWT)
      }
      return "";
    });

    const bulkRes = await GET(new NextRequest("http://localhost:3000/api/settings"));
    expect(bulkRes.status).toBe(200);
    const bulkBody = (await bulkRes.json()) as Record<string, string>;
    expect(bulkBody["api.tvdb.key"]).toBe("");
    expect(bulkBody["api.tmdb.key"]).toBe("");
    expect(bulkBody["download.proxyUrl"]).toBe("");
    const invalidHeader = (bulkRes.headers.get("X-Pingufunk-Invalid-Credentials") ?? "")
      .split(",")
      .sort();
    expect(invalidHeader).toEqual(["api.tmdb.key", "api.tvdb.key", "download.proxyUrl"]);

    const singleTvdb = await GET(
      new NextRequest("http://localhost:3000/api/settings?key=api.tvdb.key")
    );
    expect(singleTvdb.status).toBe(200);
    expect(await singleTvdb.json()).toEqual({ key: "api.tvdb.key", value: "" });
    expect(singleTvdb.headers.get("X-Pingufunk-Invalid-Credentials")).toBe("api.tvdb.key");

    const singleTmdb = await GET(
      new NextRequest("http://localhost:3000/api/settings?key=api.tmdb.key")
    );
    expect(singleTmdb.status).toBe(200);
    expect(await singleTmdb.json()).toEqual({ key: "api.tmdb.key", value: "" });
    expect(singleTmdb.headers.get("X-Pingufunk-Invalid-Credentials")).toBe("api.tmdb.key");
  });

  it("validates streaming proxy URL syntax (including per-broadcaster ORF/SRF overrides) in credentialPresence", async () => {
    getCredentialSettingMock.mockImplementation(async (key: string) => {
      if (key === "download.proxyUrl") return "socks5h://user:secret@proxy.example:1080";
      if (key === "download.proxyUrl.orf") return "file:///etc/passwd";
      if (key === "download.proxyUrl.srf") return "http://ch-proxy.example:8080";
      return "";
    });

    const bulkRes = await GET(new NextRequest("http://localhost:3000/api/settings"));
    expect(bulkRes.status).toBe(200);
    const bulkBody = (await bulkRes.json()) as Record<string, string>;
    expect(bulkBody["download.proxyUrl"]).toBe("••••••••");
    expect(bulkBody["download.proxyUrl.orf"]).toBe("");
    expect(bulkBody["download.proxyUrl.srf"]).toBe("••••••••");
    expect(bulkRes.headers.get("X-Pingufunk-Invalid-Credentials")).toBe("download.proxyUrl.orf");
  });
});

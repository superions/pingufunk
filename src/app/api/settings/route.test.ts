import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { setHostLookupImplementationForTests } from "@/lib/ip-safety";
import { resolveSettingInvalidations } from "@/lib/settings-schema";

const {
  upsertMock,
  clearSettingsCacheMock,
  clearMetadataCachesMock,
  clearSearchSnapshotsMock,
  clearTTLCacheMock,
} = vi.hoisted(() => ({
  upsertMock: vi.fn(),
  clearSettingsCacheMock: vi.fn(),
  clearMetadataCachesMock: vi.fn(),
  clearSearchSnapshotsMock: vi.fn(),
  clearTTLCacheMock: vi.fn(),
}));

vi.mock("@/lib/db", () => ({
  prisma: {
    config: {
      findUnique: vi.fn(),
      findMany: vi.fn(),
      upsert: upsertMock,
      delete: vi.fn(),
    },
  },
  writeTransaction: async (fn: (tx: { config: { upsert: typeof upsertMock } }) => unknown) =>
    fn({ config: { upsert: upsertMock } }),
}));

vi.mock("@/lib/settings", () => ({
  clearSettingsCache: clearSettingsCacheMock,
  getCredentialSetting: vi.fn().mockResolvedValue(""),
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

import { POST } from "./route";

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
  });
});

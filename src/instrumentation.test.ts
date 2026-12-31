import { afterEach, beforeEach, expect, it, vi } from "vitest";

const {
  initCacheTTL,
  hydrateQueuePausedFromDb,
  recoverInterruptedDownloads,
  startDownloadProcessing,
  installWorkerShutdownHandlers,
  startHistoryRetentionScheduler,
  stopHistoryRetentionScheduler,
} = vi.hoisted(() => ({
  initCacheTTL: vi.fn().mockResolvedValue(undefined),
  hydrateQueuePausedFromDb: vi.fn().mockResolvedValue(false),
  recoverInterruptedDownloads: vi.fn().mockResolvedValue(0),
  startDownloadProcessing: vi.fn().mockResolvedValue(undefined),
  installWorkerShutdownHandlers: vi.fn(),
  startHistoryRetentionScheduler: vi.fn(),
  stopHistoryRetentionScheduler: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("@/lib/cache", () => ({ initCacheTTL }));
const catalogue = vi.hoisted(() => ({
  startYoutubeCatalogueRefresh: vi.fn(),
  stopYoutubeCatalogueRefresh: vi.fn(),
}));
vi.mock("@/orchestration/youtube/registry-refresh", () => catalogue);
const inventory = vi.hoisted(() => ({
  startInventorySync: vi.fn(),
  stopInventorySync: vi.fn(),
}));
vi.mock("@/inventory/sync", () => inventory);
const localCatalogue = vi.hoisted(() => ({
  startCatalogueSync: vi.fn(),
  stopCatalogueSync: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("@/catalogue/sync", () => localCatalogue);
const enrichment = vi.hoisted(() => ({
  startEnrichmentWorker: vi.fn(),
  stopEnrichmentWorker: vi.fn(),
}));
vi.mock("@/server/enrichment-worker", () => enrichment);
const dbMaintenance = vi.hoisted(() => ({
  startDbMaintenanceScheduler: vi.fn(),
  stopDbMaintenanceScheduler: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("@/server/db-maintenance", () => dbMaintenance);
const activityStore = vi.hoisted(() => ({
  registerActivityPersistence: vi.fn(),
  flushActivityPersistence: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("@/server/activity-store", () => activityStore);
const readiness = vi.hoisted(() => ({
  getSchemaReadiness: vi.fn().mockResolvedValue({ ready: true, state: "compatible" }),
}));
vi.mock("@/server/runtime-readiness", () => readiness);
vi.mock("@/server/download-manager", () => ({
  hydrateQueuePausedFromDb,
  recoverInterruptedDownloads,
  startDownloadProcessing,
  installWorkerShutdownHandlers,
  startHistoryRetentionScheduler,
  stopHistoryRetentionScheduler,
}));

import { register } from "./instrumentation";

beforeEach(() => {
  vi.clearAllMocks();
});

afterEach(() => vi.unstubAllEnvs());

it("does not mutate download rows outside the booted single-worker runtime", async () => {
  vi.stubEnv("NEXT_RUNTIME", "nodejs");
  vi.stubEnv("PINGUFUNK_BOOT_QUEUE", "0");
  await register();
  expect(recoverInterruptedDownloads).not.toHaveBeenCalled();
});

it("does not boot the queue when the legacy boot flag is set during maintenance", async () => {
  vi.stubEnv("NEXT_RUNTIME", "nodejs");
  vi.stubEnv("PINGUFUNK_BOOT_QUEUE", "1");
  vi.stubEnv("PINGUFUNK_WRITES_ENABLED", "0");
  await register();
  expect(recoverInterruptedDownloads).not.toHaveBeenCalled();
  expect(startDownloadProcessing).not.toHaveBeenCalled();
});

it("rolls back already-started schedulers in reverse order when hydrateQueuePausedFromDb fails and allows a clean retry", async () => {
  vi.stubEnv("NEXT_RUNTIME", "nodejs");
  vi.stubEnv("PINGUFUNK_BOOT_QUEUE", "1");
  vi.stubEnv("PINGUFUNK_WRITES_ENABLED", "1");
  hydrateQueuePausedFromDb.mockRejectedValueOnce(new Error("transient db failure"));

  await expect(register()).rejects.toThrow("Download worker failed during server startup");

  expect(startHistoryRetentionScheduler).toHaveBeenCalledOnce();
  expect(dbMaintenance.startDbMaintenanceScheduler).toHaveBeenCalledOnce();
  expect(catalogue.startYoutubeCatalogueRefresh).toHaveBeenCalledOnce();
  expect(inventory.startInventorySync).toHaveBeenCalledOnce();
  expect(localCatalogue.startCatalogueSync).toHaveBeenCalledOnce();
  expect(enrichment.startEnrichmentWorker).toHaveBeenCalledOnce();

  expect(enrichment.stopEnrichmentWorker).toHaveBeenCalledOnce();
  expect(localCatalogue.stopCatalogueSync).toHaveBeenCalledOnce();
  expect(inventory.stopInventorySync).toHaveBeenCalledOnce();
  expect(catalogue.stopYoutubeCatalogueRefresh).toHaveBeenCalledOnce();
  expect(dbMaintenance.stopDbMaintenanceScheduler).toHaveBeenCalledOnce();
  expect(activityStore.registerActivityPersistence).toHaveBeenCalled();
  expect(activityStore.flushActivityPersistence).toHaveBeenCalledOnce();
  expect(stopHistoryRetentionScheduler).toHaveBeenCalledOnce();
  expect(enrichment.stopEnrichmentWorker.mock.invocationCallOrder[0]).toBeLessThan(
    stopHistoryRetentionScheduler.mock.invocationCallOrder[0]
  );
  expect(installWorkerShutdownHandlers).not.toHaveBeenCalled();
  expect(startDownloadProcessing).not.toHaveBeenCalled();
});

it("boots the worker once and leaves recovery behind its exclusive acquisition", async () => {
  vi.stubEnv("NEXT_RUNTIME", "nodejs");
  vi.stubEnv("PINGUFUNK_BOOT_QUEUE", "1");
  vi.stubEnv("PINGUFUNK_WRITES_ENABLED", "1");
  await register();
  await register();
  expect(recoverInterruptedDownloads).not.toHaveBeenCalled();
  expect(hydrateQueuePausedFromDb).toHaveBeenCalledTimes(1);
  expect(startDownloadProcessing).toHaveBeenCalledTimes(1);
  expect(hydrateQueuePausedFromDb.mock.invocationCallOrder[0]).toBeLessThan(
    startDownloadProcessing.mock.invocationCallOrder[0]
  );
  expect(startHistoryRetentionScheduler).toHaveBeenCalledOnce();
  expect(dbMaintenance.startDbMaintenanceScheduler).toHaveBeenCalledOnce();
  expect(catalogue.startYoutubeCatalogueRefresh).toHaveBeenCalledOnce();
  expect(inventory.startInventorySync).toHaveBeenCalledOnce();
  expect(localCatalogue.startCatalogueSync).toHaveBeenCalledOnce();
  expect(enrichment.startEnrichmentWorker).toHaveBeenCalledOnce();
  expect(installWorkerShutdownHandlers).toHaveBeenCalledOnce();
  const shutdownHook = installWorkerShutdownHandlers.mock.calls[0]?.[0];
  expect(typeof shutdownHook).toBe("function");
  await shutdownHook();
  expect(stopHistoryRetentionScheduler).toHaveBeenCalledOnce();
  expect(dbMaintenance.stopDbMaintenanceScheduler).toHaveBeenCalledOnce();
  expect(activityStore.registerActivityPersistence).toHaveBeenCalled();
  expect(activityStore.flushActivityPersistence).toHaveBeenCalledOnce();
  expect(enrichment.stopEnrichmentWorker).toHaveBeenCalledOnce();
  expect(catalogue.stopYoutubeCatalogueRefresh).toHaveBeenCalledOnce();
  expect(inventory.stopInventorySync).toHaveBeenCalledOnce();
  expect(localCatalogue.stopCatalogueSync).toHaveBeenCalledOnce();
  expect(installWorkerShutdownHandlers.mock.invocationCallOrder[0]).toBeLessThan(
    startDownloadProcessing.mock.invocationCallOrder[0]
  );
});

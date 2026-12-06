let bootQueueStarted = false;

export async function register() {
  // Only run on server
  if (process.env.NEXT_RUNTIME === "nodejs") {
    const { initCacheTTL } = await import("@/lib/cache");
    await import("@/inventory/arr-metadata-bridge");
    await initCacheTTL();
    console.log("Cache TTL initialized from database");
    if (
      process.env.PINGUFUNK_BOOT_QUEUE === "1" &&
      process.env.PINGUFUNK_WRITES_ENABLED === "1" &&
      !bootQueueStarted
    ) {
      bootQueueStarted = true;
      try {
        const {
          hydrateQueuePausedFromDb,
          startDownloadProcessing,
          installWorkerShutdownHandlers,
          startHistoryRetentionScheduler,
          stopHistoryRetentionScheduler,
        } = await import("@/server/download-manager");
        const { startYoutubeCatalogueRefresh, stopYoutubeCatalogueRefresh } =
          await import("@/orchestration/youtube/registry-store");
        const { startInventorySync, stopInventorySync } = await import("@/inventory/sync");
        const { startCatalogueSync, stopCatalogueSync } = await import("@/catalogue/sync");
        const { startEnrichmentWorker, stopEnrichmentWorker } =
          await import("@/server/enrichment-worker");
        installWorkerShutdownHandlers(async () => {
          await stopHistoryRetentionScheduler();
          await stopEnrichmentWorker();
          stopInventorySync();
          await stopCatalogueSync();
          await stopYoutubeCatalogueRefresh();
        });
        startHistoryRetentionScheduler();
        startYoutubeCatalogueRefresh();
        startInventorySync();
        startCatalogueSync();
        startEnrichmentWorker();
        await hydrateQueuePausedFromDb();
        // Recovery happens inside the exclusive lease, never before acquisition.
        void startDownloadProcessing().catch(() => {
          console.error("[Download] Queue startup failed; a later enqueue can retry it");
        });
      } catch {
        bootQueueStarted = false;
        throw new Error("Download worker failed during server startup");
      }
    }
  }
}

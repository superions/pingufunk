import { createProcessSingleton } from "@/lib/process-singleton";
import { describeError, logger } from "@/lib/logger";

const bootState = createProcessSingleton("instrumentation.boot", () => ({ started: false }));

export async function register() {
  // Only run on server
  if (process.env.NEXT_RUNTIME === "nodejs") {
    const { initCacheTTL } = await import("@/lib/cache");
    const { registerActivityPersistence, flushActivityPersistence } =
      await import("@/server/activity-store");
    registerActivityPersistence();
    await import("@/inventory/arr-metadata-bridge");
    await initCacheTTL();
    logger.info("Startup", "Cache TTL initialized from database");

    // Warm schema readiness once at boot so ongoing /api/health?mode=ready probes avoid spawning child processes.
    void import("@/server/runtime-readiness")
      .then(({ getSchemaReadiness }) => getSchemaReadiness())
      .catch(() => {});

    // Warn once per boot when Web-UI auth or Forward-Auth is enabled without an Arr API key:
    // `/api`, `/api/download`, and `/api/newznab*` stay accessible without UI cookies/Forward-Auth.
    try {
      const [{ getForwardAuthStatus, getUiAuthStatus }, { externalCredential }] = await Promise.all(
        [import("@/lib/ui-auth"), import("@/lib/credential-settings")]
      );
      const [uiStatus, forwardAuthStatus, apiKey] = await Promise.all([
        getUiAuthStatus(),
        getForwardAuthStatus(),
        externalCredential("PINGUFUNK_API_KEY").catch(() => ({ configured: true, value: null })),
      ]);
      if ((uiStatus === "present" || forwardAuthStatus === "present") && !apiKey.configured) {
        logger.warn(
          "Security",
          "Web UI authentication is active without PINGUFUNK_API_KEY; external Arr endpoints (/api, /api/download, /api/newznab*) remain accessible without API key"
        );
      }
    } catch {
      /* Startup warning must never block application boot. */
    }
    if (
      process.env.PINGUFUNK_BOOT_QUEUE === "1" &&
      process.env.PINGUFUNK_WRITES_ENABLED === "1" &&
      !bootState.started
    ) {
      bootState.started = true;
      const startedStops: Array<() => void | Promise<void>> = [];
      const startWithRollback = (start: () => void, stop: () => void | Promise<void>) => {
        start();
        startedStops.push(stop);
      };
      try {
        const {
          hydrateQueuePausedFromDb,
          startDownloadProcessing,
          installWorkerShutdownHandlers,
          startHistoryRetentionScheduler,
          stopHistoryRetentionScheduler,
        } = await import("@/server/download-manager");
        const { startYoutubeCatalogueRefresh, stopYoutubeCatalogueRefresh } =
          await import("@/orchestration/youtube/registry-refresh");
        const { startInventorySync, stopInventorySync } = await import("@/inventory/sync");
        const { startCatalogueSync, stopCatalogueSync } = await import("@/catalogue/sync");
        const { startEnrichmentWorker, stopEnrichmentWorker } =
          await import("@/server/enrichment-worker");
        const { startDbMaintenanceScheduler, stopDbMaintenanceScheduler } =
          await import("@/server/db-maintenance");
        startWithRollback(startHistoryRetentionScheduler, stopHistoryRetentionScheduler);
        startWithRollback(startDbMaintenanceScheduler, stopDbMaintenanceScheduler);
        startWithRollback(startYoutubeCatalogueRefresh, stopYoutubeCatalogueRefresh);
        startWithRollback(startInventorySync, stopInventorySync);
        startWithRollback(startCatalogueSync, stopCatalogueSync);
        startWithRollback(startEnrichmentWorker, stopEnrichmentWorker);
        startedStops.push(flushActivityPersistence);
        await hydrateQueuePausedFromDb();
        installWorkerShutdownHandlers(async () => {
          for (let i = startedStops.length - 1; i >= 0; i--) {
            await startedStops[i]();
          }
        });
        // Recovery happens inside the exclusive lease, never before acquisition.
        void startDownloadProcessing().catch((error) => {
          logger.error(
            "Download",
            "Queue startup failed; a later enqueue can retry it",
            describeError(error)
          );
        });
      } catch {
        for (let i = startedStops.length - 1; i >= 0; i--) {
          try {
            await startedStops[i]();
          } catch {
            /* Best-effort rollback of already-started background schedulers. */
          }
        }
        bootState.started = false;
        throw new Error("Download worker failed during server startup");
      }
    }
  }
}

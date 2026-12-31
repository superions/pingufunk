import type { ToolCapabilities } from "./tool-capabilities-types";

type SystemDatabaseProvider = "sqlite" | "postgresql";

interface SystemCatalogueSummary {
  itemCount: number;
  backend: string;
  lastFullSyncAt: string | null;
  lastDiffSyncAt: string | null;
  lastError: string | null;
}

interface SystemInventoryAppSummary {
  enabled: boolean;
  count: number;
  missingCount: number;
  stale: boolean;
}

interface SystemInventorySummary {
  sonarr: SystemInventoryAppSummary;
  radarr: SystemInventoryAppSummary;
}

interface SystemEnrichmentSummary {
  running: boolean;
  demandQueueSize: number;
  lastWarmRunAt: string | null;
  lastWarmCandidateCount: number;
  lastWarmEnrichedCount: number;
  lastError: string | null;
}

export interface SystemInformation {
  version: {
    app?: string;
    node: string;
    ffmpeg: string | null;
    ffprobe: string | null;
    ytdlp: string | null;
  };
  capabilities: ToolCapabilities;
  database: {
    provider: SystemDatabaseProvider;
    sizeBytes: number;
    shows: number;
    episodes: number;
    configEntries: number;
    historicalMetadata: true;
  };
  downloads: { completed: number; inQueue: number; failed: number };
  runtime: {
    liveness: "alive";
    schema: { ready: true; state: "compatible" };
    writesEnabled: boolean;
    worker: {
      state: "disabled" | "idle" | "draining" | "paused";
      configuredConcurrency: number;
      exclusiveOwnership: "unverified" | "idle" | "waiting" | "held" | "lost";
    };
  };
  catalogue?: SystemCatalogueSummary;
  inventory?: SystemInventorySummary;
  enrichment?: SystemEnrichmentSummary;
  publicUrl?: string | null;
  uptime: number;
}

function isNonNegativeSafeInt(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function parseOptionalNullableString(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function parseOptionalCatalogue(raw: unknown): SystemCatalogueSummary | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const rec = raw as Record<string, unknown>;
  if (!isNonNegativeSafeInt(rec.itemCount) || typeof rec.backend !== "string" || !rec.backend) {
    return undefined;
  }
  return {
    itemCount: rec.itemCount,
    backend: rec.backend,
    lastFullSyncAt: parseOptionalNullableString(rec.lastFullSyncAt),
    lastDiffSyncAt: parseOptionalNullableString(rec.lastDiffSyncAt),
    lastError: parseOptionalNullableString(rec.lastError),
  };
}

function parseInventoryApp(raw: unknown): SystemInventoryAppSummary | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const rec = raw as Record<string, unknown>;
  if (
    typeof rec.enabled !== "boolean" ||
    !isNonNegativeSafeInt(rec.count) ||
    !isNonNegativeSafeInt(rec.missingCount) ||
    typeof rec.stale !== "boolean"
  ) {
    return null;
  }
  return {
    enabled: rec.enabled,
    count: rec.count,
    missingCount: rec.missingCount,
    stale: rec.stale,
  };
}

function parseOptionalInventory(raw: unknown): SystemInventorySummary | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const rec = raw as Record<string, unknown>;
  const sonarr = parseInventoryApp(rec.sonarr);
  const radarr = parseInventoryApp(rec.radarr);
  if (!sonarr || !radarr) return undefined;
  return { sonarr, radarr };
}

function parseOptionalEnrichment(raw: unknown): SystemEnrichmentSummary | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const rec = raw as Record<string, unknown>;
  if (
    typeof rec.running !== "boolean" ||
    !isNonNegativeSafeInt(rec.demandQueueSize) ||
    !isNonNegativeSafeInt(rec.lastWarmCandidateCount) ||
    !isNonNegativeSafeInt(rec.lastWarmEnrichedCount)
  ) {
    return undefined;
  }
  return {
    running: rec.running,
    demandQueueSize: rec.demandQueueSize,
    lastWarmRunAt: parseOptionalNullableString(rec.lastWarmRunAt),
    lastWarmCandidateCount: rec.lastWarmCandidateCount,
    lastWarmEnrichedCount: rec.lastWarmEnrichedCount,
    lastError: parseOptionalNullableString(rec.lastError),
  };
}

function parseOptionalPublicUrl(raw: unknown): string | null | undefined {
  if (raw === undefined) return undefined;
  if (raw === null) return null;
  if (typeof raw !== "string" || !/^https?:\/\//i.test(raw)) return undefined;
  return raw;
}

/** Confirm the closed transport shape before replacing an acknowledged desktop snapshot. */
export function parseSystemInformation(input: unknown): SystemInformation | null {
  if (!input || typeof input !== "object" || Array.isArray(input)) return null;
  const data = input as SystemInformation;
  const appVersion =
    data.version?.app === undefined
      ? undefined
      : typeof data.version.app === "string" &&
          /^\d+\.\d+\.\d+(?:-[a-z\d._-]{1,32})?$/i.test(data.version.app)
        ? data.version.app
        : null;
  const provider = data.database?.provider;
  if (
    !data.version ||
    appVersion === null ||
    !/^v\d+\.\d+\.\d+(?:-[a-z\d._-]{1,32})?$/i.test(data.version.node ?? "") ||
    !data.database ||
    (provider !== "sqlite" && provider !== "postgresql") ||
    ![
      data.database.sizeBytes,
      data.database.shows,
      data.database.episodes,
      data.database.configEntries,
    ].every(isNonNegativeSafeInt) ||
    data.database.historicalMetadata !== true ||
    !data.downloads ||
    ![data.downloads.completed, data.downloads.inQueue, data.downloads.failed].every(
      isNonNegativeSafeInt
    ) ||
    !data.runtime ||
    data.runtime.liveness !== "alive" ||
    data.runtime.schema?.ready !== true ||
    data.runtime.schema.state !== "compatible" ||
    typeof data.runtime.writesEnabled !== "boolean" ||
    !data.runtime.worker ||
    !["disabled", "idle", "draining", "paused"].includes(data.runtime.worker.state) ||
    !Number.isSafeInteger(data.runtime.worker.configuredConcurrency) ||
    data.runtime.worker.configuredConcurrency < 1 ||
    data.runtime.worker.configuredConcurrency > 48 ||
    !["unverified", "idle", "waiting", "held", "lost"].includes(
      data.runtime.worker.exclusiveOwnership
    ) ||
    (!data.runtime.writesEnabled && data.runtime.worker.state !== "disabled") ||
    typeof data.uptime !== "number" ||
    !Number.isFinite(data.uptime) ||
    data.uptime < 0
  )
    return null;
  const capabilities = {} as ToolCapabilities;
  for (const tool of ["ffmpeg", "ffprobe", "ytdlp"] as const) {
    const value = data.capabilities?.[tool];
    if (
      !value ||
      !["ok", "missing", "timeout", "invalid_response", "failed"].includes(value.state) ||
      value.version !== data.version[tool] ||
      (value.state === "ok"
        ? typeof value.version !== "string" ||
          !/^(?:n?\d|N-\d)[a-z\d.+_-]{0,79}$/i.test(value.version)
        : value.version !== null)
    )
      return null;
    capabilities[tool] = { state: value.state, version: value.version };
  }
  const catalogue = parseOptionalCatalogue((data as { catalogue?: unknown }).catalogue);
  const inventory = parseOptionalInventory((data as { inventory?: unknown }).inventory);
  const enrichment = parseOptionalEnrichment((data as { enrichment?: unknown }).enrichment);
  const publicUrl = parseOptionalPublicUrl((data as { publicUrl?: unknown }).publicUrl);
  return {
    version: {
      ...(appVersion !== undefined ? { app: appVersion } : {}),
      node: data.version.node,
      ffmpeg: capabilities.ffmpeg.version,
      ffprobe: capabilities.ffprobe.version,
      ytdlp: capabilities.ytdlp.version,
    },
    capabilities,
    database: {
      provider,
      sizeBytes: data.database.sizeBytes,
      shows: data.database.shows,
      episodes: data.database.episodes,
      configEntries: data.database.configEntries,
      historicalMetadata: true,
    },
    downloads: {
      completed: data.downloads.completed,
      inQueue: data.downloads.inQueue,
      failed: data.downloads.failed,
    },
    runtime: {
      liveness: "alive",
      schema: { ready: true, state: "compatible" },
      writesEnabled: data.runtime.writesEnabled,
      worker: {
        state: data.runtime.worker.state,
        configuredConcurrency: data.runtime.worker.configuredConcurrency,
        exclusiveOwnership: data.runtime.worker.exclusiveOwnership,
      },
    },
    ...(catalogue ? { catalogue } : {}),
    ...(inventory ? { inventory } : {}),
    ...(enrichment ? { enrichment } : {}),
    ...(publicUrl !== undefined ? { publicUrl } : {}),
    uptime: data.uptime,
  };
}

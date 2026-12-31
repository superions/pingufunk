import { parseArrBaseUrl } from "./arr-base-url";
import { parseArrTagFilterSetting } from "./arr-tag-filter";
import { isDownloadPathInput, parseCategoryListSetting } from "./download-path-input";
import { PingufunkError } from "./errors";
import { MAX_PROVIDER_RESPONSE_BYTES } from "./bounded-provider-json";
import {
  decodeLanguagePolicy,
  DEFAULT_LANGUAGE_POLICY,
  serializeLanguagePolicy,
} from "./language-policy";
import { isValidTelegramChatId, NOTIFICATION_FORMATS } from "./notification-format-meta";

type Definition = {
  defaultValue: string;
  kind:
    | "boolean"
    | "integer"
    | "decimal"
    | "enum"
    | "path"
    | "arr-url"
    | "language-policy"
    | "category-list"
    | "tag-list"
    | "time-hhmm"
    | "telegram-chat-id";
  unit?: "percent" | "years" | "days" | "seconds" | "minutes" | "MiB" | "KB/s";
  min?: number;
  max?: number;
  choices?: readonly string[];
  invalidatesMetadataCache?: boolean;
  invalidatesSearchSnapshots?: boolean;
  invalidatesTtlCache?: boolean;
};
type InvalidationFlags = Pick<
  Definition,
  "invalidatesMetadataCache" | "invalidatesSearchSnapshots" | "invalidatesTtlCache"
>;
const METADATA_AND_SEARCH: InvalidationFlags = {
  invalidatesMetadataCache: true,
  invalidatesSearchSnapshots: true,
};
const bool = (defaultValue: boolean, flags?: InvalidationFlags) => ({
  kind: "boolean" as const,
  defaultValue: String(defaultValue),
  ...flags,
});
const integer = (
  defaultValue: number,
  min: number,
  max: number,
  unit: Definition["unit"],
  flags?: InvalidationFlags
) => ({
  kind: "integer" as const,
  defaultValue: String(defaultValue),
  min,
  max,
  unit,
  ...flags,
});

/** Public, nonsecret product settings. Unknown historical DB keys remain readable only. */
export const SETTING_DEFINITIONS = {
  "download.path": { kind: "path", defaultValue: "/downloads" },
  "download.quality": {
    kind: "enum",
    defaultValue: "all",
    choices: ["all", "best", "1080p", "720p", "480p"],
    invalidatesSearchSnapshots: true,
  },
  "download.convertToMkv": bool(true),
  "download.includeSubtitles": bool(true),
  "download.includeOriginalAudio": bool(false),
  "download.preferSurroundAudio": bool(false),
  "download.includeAdditionalAudioTracks": bool(false),
  "download.embedCoverArt": bool(false),
  "download.writeNfo": bool(false),
  "download.parallel.mp4": integer(4, 1, 16, undefined),
  "download.parallel.hls": integer(1, 1, 16, undefined),
  "download.parallel.youtube": integer(1, 1, 16, undefined),
  "download.categories": { kind: "category-list", defaultValue: "" },
  "download.historyRetentionDays": integer(0, 0, 365, "days"),
  "download.failedRetentionDays": integer(0, 0, 365, "days"),
  "download.historyMaxEntries": integer(0, 0, 10000, undefined),
  "download.autoCleanOrphans": bool(false),
  "download.autoRetryMaxAttempts": integer(2, 0, 5, undefined),
  "download.resumeAcrossRestarts": bool(true),
  "download.speedLimitKbps": integer(0, 0, 1_000_000, "KB/s"),
  "download.schedule.enabled": bool(false),
  "download.schedule.startTime": { kind: "time-hhmm", defaultValue: "07:00" },
  "download.schedule.endTime": { kind: "time-hhmm", defaultValue: "23:00" },
  "download.schedule.speedLimitKbps": integer(0, 0, 1_000_000, "KB/s"),
  "provider.mediathekview.enabled": bool(true, METADATA_AND_SEARCH),
  "provider.orf.enabled": bool(false, METADATA_AND_SEARCH),
  // SRF still requires its configured provider credentials.
  "provider.srf.enabled": bool(true, METADATA_AND_SEARCH),
  "provider.youtube.enabled": bool(false, METADATA_AND_SEARCH),
  "youtube.allowAgeRestricted": bool(false, METADATA_AND_SEARCH),
  "youtube.sponsorblock.mode": {
    kind: "enum",
    defaultValue: "off",
    choices: ["off", "chapters", "remove"],
  },
  "youtube.maxEntriesPerSource": integer(1000, 100, 5000, undefined),
  "matching.strategy": {
    kind: "enum",
    defaultValue: "fuzzy",
    choices: ["fuzzy", "strict"],
    ...METADATA_AND_SEARCH,
  },
  "matching.threshold": {
    kind: "decimal",
    defaultValue: "0.7",
    min: 0,
    max: 1,
    ...METADATA_AND_SEARCH,
  },
  "matching.minDuration": integer(300, 0, Number.MAX_SAFE_INTEGER, "seconds", METADATA_AND_SEARCH),
  "matching.movie.tolerancePercent": integer(10, 0, 25, "percent", METADATA_AND_SEARCH),
  "matching.sonarr.tolerancePercent": integer(10, 0, 25, "percent", METADATA_AND_SEARCH),
  "matching.movie.yearTolerance": integer(1, 1, 5, "years", METADATA_AND_SEARCH),
  "matching.languagePolicy": {
    kind: "language-policy",
    defaultValue: serializeLanguagePolicy(DEFAULT_LANGUAGE_POLICY),
    ...METADATA_AND_SEARCH,
  },
  "integration.sonarr.enabled": bool(false, METADATA_AND_SEARCH),
  "integration.sonarr.url": { kind: "arr-url", defaultValue: "", ...METADATA_AND_SEARCH },
  "integration.sonarr.windowDays": integer(14, 1, 90, "days", METADATA_AND_SEARCH),
  "integration.sonarr.inventoryMaxMiB": integer(
    16,
    1,
    MAX_PROVIDER_RESPONSE_BYTES / (1024 * 1024),
    "MiB",
    METADATA_AND_SEARCH
  ),
  "integration.sonarr.tagFilter": { kind: "tag-list", defaultValue: "", ...METADATA_AND_SEARCH },
  "integration.radarr.enabled": bool(false, METADATA_AND_SEARCH),
  "integration.radarr.url": { kind: "arr-url", defaultValue: "", ...METADATA_AND_SEARCH },
  "integration.radarr.inventoryMaxMiB": integer(
    10,
    1,
    MAX_PROVIDER_RESPONSE_BYTES / (1024 * 1024),
    "MiB",
    METADATA_AND_SEARCH
  ),
  "integration.radarr.tagFilter": { kind: "tag-list", defaultValue: "", ...METADATA_AND_SEARCH },
  "inventory.syncIntervalMinutes": integer(15, 1, 1440, "minutes"),
  "inventory.includeCutoffUnmet": bool(false, METADATA_AND_SEARCH),
  "catalogue.minDurationSeconds": integer(120, 0, 7200, "seconds", {
    invalidatesSearchSnapshots: true,
  }),
  "cache.ttl.metadata": integer(86400, 0, 604800, "seconds", {
    ...METADATA_AND_SEARCH,
    invalidatesTtlCache: true,
  }),
  "notifications.format": {
    kind: "enum",
    defaultValue: "generic",
    choices: NOTIFICATION_FORMATS,
  },
  "notifications.telegramChatId": { kind: "telegram-chat-id", defaultValue: "" },
  "notifications.onDownloadCompleted": bool(false),
  "notifications.onDownloadFailed": bool(false),
  "notifications.onExpiringSoon": bool(false),
  "notifications.onSyncFailed": bool(false),
  "notifications.onWorkerAlert": bool(false),
  "notifications.onDiskLow": bool(false),
  "notifications.onAuthLockout": bool(false),
  "notifications.expiringDays": integer(3, 1, 14, "days"),
  "notifications.diskLowThresholdMiB": integer(2048, 256, 1_048_576, "MiB"),
  "system.setupComplete": bool(false),
} as const satisfies Record<string, Definition>;
export type WritableSettingKey = keyof typeof SETTING_DEFINITIONS;
export type BooleanSettingKey = {
  [K in WritableSettingKey]: (typeof SETTING_DEFINITIONS)[K]["kind"] extends "boolean" ? K : never;
}[WritableSettingKey];
export type NumericSettingKey = {
  [K in WritableSettingKey]: (typeof SETTING_DEFINITIONS)[K]["kind"] extends "integer" | "decimal"
    ? K
    : never;
}[WritableSettingKey];
export type EnumSettingKey = {
  [K in WritableSettingKey]: (typeof SETTING_DEFINITIONS)[K]["kind"] extends "enum" ? K : never;
}[WritableSettingKey];
export type EnumSettingValue<K extends EnumSettingKey> =
  (typeof SETTING_DEFINITIONS)[K]["choices"][number];

export const DOWNLOAD_WORKER_SETTINGS = {
  mp4: "download.parallel.mp4",
  hls: "download.parallel.hls",
  youtube: "download.parallel.youtube",
} as const satisfies Record<string, WritableSettingKey>;

/** Client-safe transport lane metadata shared by Settings UI and TRANSPORT_REGISTRY. */
export const DOWNLOAD_TRANSPORT_META = [
  { id: "mp4", label: "MP4", parallelSettingKey: DOWNLOAD_WORKER_SETTINGS.mp4 },
  { id: "hls", label: "HLS", parallelSettingKey: DOWNLOAD_WORKER_SETTINGS.hls },
  { id: "youtube", label: "YouTube", parallelSettingKey: DOWNLOAD_WORKER_SETTINGS.youtube },
] as const;

export function isWritableSettingKey(key: string): key is WritableSettingKey {
  return Object.hasOwn(SETTING_DEFINITIONS, key);
}

export interface SettingInvalidationPlan {
  metadataCache: boolean;
  searchSnapshots: boolean;
  ttlCache: boolean;
}

/** Resolve declarative cache invalidation targets for changed product setting keys. */
export function resolveSettingInvalidations(keys: readonly string[]): SettingInvalidationPlan {
  let metadataCache = false;
  let searchSnapshots = false;
  let ttlCache = false;
  for (const key of keys) {
    if (!isWritableSettingKey(key)) continue;
    const def: Definition = SETTING_DEFINITIONS[key];
    if (def.invalidatesMetadataCache) metadataCache = true;
    if (def.invalidatesSearchSnapshots) searchSnapshots = true;
    if (def.invalidatesTtlCache) ttlCache = true;
  }
  return { metadataCache, searchSnapshots, ttlCache };
}

export const DEFAULT_PRODUCT_SETTINGS: Record<WritableSettingKey, string> = Object.fromEntries(
  Object.entries(SETTING_DEFINITIONS).map(([key, definition]) => [key, definition.defaultValue])
) as Record<WritableSettingKey, string>;

export class SettingConfigurationError extends PingufunkError {
  constructor(key: WritableSettingKey) {
    super(`Invalid stored setting: ${key}`, {
      code: "SETTING_CONFIG_ERROR",
      httpStatus: 500,
    });
  }
}

/** Missing selects the product default; invalid stored values never select a fallback. */
export function configuredSetting(key: WritableSettingKey, value: string | null): string {
  if (value === null) return DEFAULT_PRODUCT_SETTINGS[key];
  const normalized = normalizeSetting(key, value);
  if (normalized === null || normalized === undefined) throw new SettingConfigurationError(key);
  return normalized;
}

/** Undefined denotes another/legacy owner; null rejects a malformed known setting. */
export function normalizeSetting(key: string, value: unknown): string | null | undefined {
  if (!isWritableSettingKey(key)) return undefined;
  if (typeof value !== "string") return null;
  const definition: Definition = SETTING_DEFINITIONS[key];
  switch (definition.kind) {
    case "boolean":
      return value === "true" || value === "false" ? value : null;
    case "enum":
      return definition.choices?.includes(value) ? value : null;
    case "integer": {
      if (!/^\d+$/.test(value)) return null;
      const number = Number(value);
      return Number.isSafeInteger(number) && number >= definition.min! && number <= definition.max!
        ? String(number)
        : null;
    }
    case "decimal": {
      // Comma decimals are a retained historical input contract, not parseFloat prefixes.
      if (!/^\d+(?:[.,]\d+)?$/.test(value)) return null;
      const number = Number(value.replace(",", "."));
      return Number.isFinite(number) && number >= definition.min! && number <= definition.max!
        ? String(number)
        : null;
    }
    case "path":
      return value === "" || isDownloadPathInput(value) ? value : null;
    case "arr-url": {
      if (value.length > 4096) return null;
      if (value.trim() === "") return "";
      try {
        parseArrBaseUrl(value.trim());
        return value.trim();
      } catch {
        return null;
      }
    }
    case "language-policy": {
      const policy = decodeLanguagePolicy(value);
      return policy ? serializeLanguagePolicy(policy) : null;
    }
    case "category-list": {
      const parsed = parseCategoryListSetting(value);
      return parsed ? parsed.join(",") : null;
    }
    case "tag-list": {
      const parsed = parseArrTagFilterSetting(value);
      return parsed ? parsed.join(",") : null;
    }
    case "time-hhmm":
      return /^([01]\d|2[0-3]):[0-5]\d$/.test(value) ? value : null;
    case "telegram-chat-id": {
      const trimmed = value.trim();
      if (trimmed === "") return "";
      return isValidTelegramChatId(trimmed) ? trimmed : null;
    }
  }
}

/** Preserve corrupt stored values for explicit repair; never silently persist defaults. */
export function invalidSettingKeys(settings: Record<string, string>): WritableSettingKey[] {
  return Object.keys(settings)
    .filter(isWritableSettingKey)
    .filter((key) => normalizeSetting(key, settings[key]) === null);
}

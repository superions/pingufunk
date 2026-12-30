import { prisma } from "@/lib/db";
import { credentialOverride } from "@/lib/credential-settings";
import {
  LANGUAGE_POLICY_SETTING_KEY,
  readLanguagePolicy,
  type LanguagePolicy,
} from "@/lib/language-policy";
import {
  DEFAULT_PRODUCT_SETTINGS,
  configuredSetting,
  isWritableSettingKey,
  type BooleanSettingKey,
  type EnumSettingKey,
  type EnumSettingValue,
  type NumericSettingKey,
  type WritableSettingKey,
} from "./settings-schema";
import { isCredentialSettingKey, type CredentialSettingKey } from "./settings-redaction";
import { registerRuntimeSecret } from "./logger";
import { productSettingsContext } from "./product-settings-context";
import { getDatabaseCacheScope } from "./database-identity";
import { createProcessSingleton } from "./process-singleton";

interface SettingEntry {
  value: string | null;
  expiry: number;
}

const MAX_SETTINGS_CACHE = 256;
const POSITIVE_TTL_MS = 60_000;
const NEGATIVE_TTL_MS = 5_000;

function getSettingsState() {
  const currentDbScope = getDatabaseCacheScope();
  const state = createProcessSingleton("settings", () => ({
    databaseIdentity: currentDbScope,
    settingsCache: new Map<string, SettingEntry>(),
    inFlight: new Map<string, Promise<string | null>>(),
    cacheEpoch: 0,
  }));
  if (state.databaseIdentity !== currentDbScope) {
    state.databaseIdentity = currentDbScope;
    state.cacheEpoch++;
    state.settingsCache.clear();
    state.inFlight.clear();
  }
  return state;
}

function cachedSetting(key: string): SettingEntry | undefined {
  const { settingsCache } = getSettingsState();
  const entry = settingsCache.get(key);
  if (!entry) return undefined;
  if (Date.now() >= entry.expiry) {
    settingsCache.delete(key);
    return undefined;
  }
  settingsCache.delete(key);
  settingsCache.set(key, entry);
  return entry;
}

function putSetting(key: string, value: string | null): void {
  const { settingsCache } = getSettingsState();
  settingsCache.delete(key);
  settingsCache.set(key, {
    value,
    expiry: Date.now() + (value === null ? NEGATIVE_TTL_MS : POSITIVE_TTL_MS),
  });
  if (settingsCache.size > MAX_SETTINGS_CACHE) {
    settingsCache.delete(settingsCache.keys().next().value!);
  }
}

async function readSettingRaw(key: string): Promise<string | null> {
  const snapshot = productSettingsContext.getStore();
  if (snapshot && isWritableSettingKey(key)) return snapshot.values[key];
  const external = await credentialOverride(key);
  if (external.configured) return external.value;
  const cached = cachedSetting(key);
  if (cached) {
    if (cached.value && isCredentialSettingKey(key)) {
      registerRuntimeSecret(cached.value);
    }
    return cached.value;
  }
  const state = getSettingsState();
  const pending = state.inFlight.get(key);
  if (pending) return pending;
  const epoch = state.cacheEpoch;
  let lookup!: Promise<string | null>;
  lookup = (async () => {
    try {
      const config = await prisma.config.findUnique({ where: { key } });
      const value = config?.value ?? null;
      if (value && isCredentialSettingKey(key)) {
        // Legacy DB credentials must receive the same automatic redaction as env/*_FILE secrets.
        registerRuntimeSecret(value);
      }
      if (epoch === state.cacheEpoch) putSetting(key, value);
      return value;
    } finally {
      if (state.inFlight.get(key) === lookup) state.inFlight.delete(key);
    }
  })();
  state.inFlight.set(key, lookup);
  return lookup;
}

/** Coalesce lookups for nonsecret product settings; invalidation beats late reads. */
export async function getSetting<K extends WritableSettingKey>(key: K): Promise<string | null> {
  return readSettingRaw(key);
}

/** Read-only lookup for deprecated DB keys ignored after server-only cutovers. */
export async function readLegacySettingRaw(key: string): Promise<string | null> {
  return readSettingRaw(key);
}

/** Coalesce lookups for server-only credential settings (external env/file wins over legacy DB). */
export async function getCredentialSetting(key: CredentialSettingKey): Promise<string | null> {
  return readSettingRaw(key);
}

export async function getSettings<K extends WritableSettingKey | CredentialSettingKey>(
  keys: readonly K[]
): Promise<Record<K, string | null>> {
  const entries = await Promise.all(
    [...new Set(keys)].map(async (key) => [key, await readSettingRaw(key)] as const)
  );
  return Object.fromEntries(entries) as Record<K, string | null>;
}

/** Fail-closed boolean setting reader backed by `SETTING_DEFINITIONS` defaults. */
export async function getBooleanSetting(key: BooleanSettingKey): Promise<boolean> {
  return configuredSetting(key, await getSetting(key)) === "true";
}

/** Fail-closed numeric setting reader backed by `SETTING_DEFINITIONS` defaults and bounds. */
export async function getNumberSetting(key: NumericSettingKey): Promise<number> {
  return Number(configuredSetting(key, await getSetting(key)));
}

/** Fail-closed enum setting reader backed by `SETTING_DEFINITIONS` defaults and choices. */
export async function getEnumSetting<K extends EnumSettingKey>(
  key: K
): Promise<EnumSettingValue<K>> {
  return configuredSetting(key, await getSetting(key)) as EnumSettingValue<K>;
}

export async function getMinDurationSeconds(): Promise<number> {
  return getNumberSetting("matching.minDuration");
}

/** One database statement captures the nonsecret policy for an entire search.
 * Nested owners reuse it; old operations cannot publish after invalidation.
 * Credentials stay with their existing server-only owners, outside this scope.
 */
export async function withSettingsSnapshot<T>(operation: () => Promise<T>): Promise<T> {
  if (productSettingsContext.getStore()) return operation();
  const state = getSettingsState();
  const epoch = state.cacheEpoch;
  const rows = await prisma.config.findMany({
    where: { key: { in: Object.keys(DEFAULT_PRODUCT_SETTINGS) } },
    select: { key: true, value: true },
  });
  const values = { ...DEFAULT_PRODUCT_SETTINGS };
  for (const row of rows) {
    if (!isWritableSettingKey(row.key)) continue;
    // Search never treats malformed matching, rendition or provider settings as
    // implicit defaults. Paths remain owned by download enqueue validation.
    values[row.key] =
      (row.key.startsWith("download.") && row.key.endsWith("Path")) || row.key === "download.path"
        ? row.value
        : configuredSetting(row.key, row.value);
  }
  const isCurrent = () => epoch === state.cacheEpoch;
  if (!isCurrent()) throw new Error("Settings changed during search");
  return productSettingsContext.run({ values: Object.freeze(values), isCurrent }, async () => {
    const result = await operation();
    if (!isCurrent()) throw new Error("Settings changed during search");
    return result;
  });
}

export async function isMkvConversionEnabled(): Promise<boolean> {
  return getBooleanSetting("download.convertToMkv");
}

export async function isSubtitlesEnabled(): Promise<boolean> {
  return getBooleanSetting("download.includeSubtitles");
}

export async function isOriginalAudioEnabled(): Promise<boolean> {
  return getBooleanSetting("download.includeOriginalAudio");
}

export async function getConfiguredLanguagePolicy(): Promise<LanguagePolicy> {
  return readLanguagePolicy(await getSetting(LANGUAGE_POLICY_SETTING_KEY));
}

export function clearSettingsCache(): void {
  const state = getSettingsState();
  state.cacheEpoch++;
  state.settingsCache.clear();
  state.inFlight.clear();
}

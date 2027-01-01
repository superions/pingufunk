import { z } from "zod";
import { MAX_REGEX_LENGTH, validateSafeRegex } from "./safe-regex";
import {
  DEFAULT_PRODUCT_SETTINGS,
  isWritableSettingKey,
  normalizeSetting,
  type WritableSettingKey,
} from "./settings-schema";
import { isCredentialSettingKey } from "./settings-redaction";
import {
  parsePersistedYoutubeRegistry,
  YOUTUBE_REGISTRY_KEY,
  youtubeRegistrySchema,
  type YoutubeRegistry,
} from "./youtube-catalogue";

export const CONFIG_BACKUP_SCHEMA = "pingufunk_config_v1" as const;
export const MAX_CONFIG_BACKUP_BYTES = 2 * 1024 * 1024;

/** Deprecated non-secret keys accepted and dropped when importing older backups. */
const LEGACY_IGNORED_SETTING_KEYS: ReadonlySet<string> = new Set<string>([
  "download.ytdlpPath",
  "download.enableHLS",
]);

const FORBIDDEN_SECRET_KEY_PATTERN =
  /(?:^internal\.|database_url|secret|password|token|api_?key|proxyurl)/i;

const optionalSafeBackupRegex = z
  .string()
  .max(MAX_REGEX_LENGTH)
  .superRefine((value, ctx) => {
    if (value === "") return;
    const check = validateSafeRegex(value);
    if (!check.ok) {
      ctx.addIssue({ code: "custom", message: check.error });
    }
  });

const rulesetFiltersJsonString = z
  .string()
  .max(64 * 1024)
  .superRefine((raw, ctx) => {
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      ctx.addIssue({ code: "custom", message: "Ruleset-Feld muss ein gültiges JSON-Array sein." });
      return;
    }
    if (!Array.isArray(parsed)) {
      ctx.addIssue({ code: "custom", message: "Ruleset-Feld muss ein gültiges JSON-Array sein." });
      return;
    }
    for (const entry of parsed) {
      const filterType = entry && typeof entry === "object" ? Reflect.get(entry, "type") : null;
      if (filterType === "Regex" || filterType === "NotRegex") {
        const value = Reflect.get(entry, "value");
        const check = validateSafeRegex(typeof value === "string" ? value : String(value ?? ""));
        if (!check.ok) {
          ctx.addIssue({ code: "custom", message: check.error });
          return;
        }
      }
    }
  });

const rulesetTitleRegexJsonString = z
  .string()
  .max(64 * 1024)
  .superRefine((raw, ctx) => {
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      ctx.addIssue({ code: "custom", message: "Ruleset-Feld muss ein gültiges JSON-Array sein." });
      return;
    }
    if (!Array.isArray(parsed)) {
      ctx.addIssue({ code: "custom", message: "Ruleset-Feld muss ein gültiges JSON-Array sein." });
      return;
    }
    for (const entry of parsed) {
      if (entry && typeof entry === "object" && Reflect.get(entry, "type") === "regex") {
        const pattern = Reflect.get(entry, "pattern");
        if (typeof pattern !== "string" || pattern.length === 0) {
          ctx.addIssue({ code: "custom", message: "Ungültiges Regex-Muster in titleRegexRules." });
          return;
        }
        const check = validateSafeRegex(pattern);
        if (!check.ok) {
          ctx.addIssue({ code: "custom", message: check.error });
          return;
        }
      }
    }
  });

const configBackupRulesetSchema = z
  .object({
    topic: z.string().trim().min(1).max(300),
    tvdbId: z.number().int().positive(),
    showName: z.string().trim().min(1).max(300),
    germanName: z.string().max(300).nullable(),
    matchingStrategy: z
      .enum([
        "SeasonAndEpisodeNumber",
        "ItemTitleExact",
        "ItemTitleIncludes",
        "ItemTitleEqualsAirdate",
        "ByAbsoluteEpisodeNumber",
        "ByAirDate",
      ])
      .transform((value) => (value === "ByAirDate" ? "ItemTitleEqualsAirdate" : value)),
    filters: rulesetFiltersJsonString,
    episodeRegex: optionalSafeBackupRegex,
    seasonRegex: optionalSafeBackupRegex,
    titleRegexRules: rulesetTitleRegexJsonString,
  })
  .strict();

export type ConfigBackupRuleset = z.infer<typeof configBackupRulesetSchema>;

const configBackupEnvelopeSchema = z
  .object({
    schema: z.literal(CONFIG_BACKUP_SCHEMA),
    exportedAt: z.string().datetime(),
    settings: z.record(z.string(), z.string()),
    rulesets: z.array(configBackupRulesetSchema).max(1000),
    youtube: youtubeRegistrySchema.nullable(),
  })
  .strict();

export interface ConfigBackupV1 {
  schema: typeof CONFIG_BACKUP_SCHEMA;
  exportedAt: string;
  settings: Partial<Record<WritableSettingKey, string>>;
  rulesets: ConfigBackupRuleset[];
  youtube: YoutubeRegistry | null;
  ignoredLegacyKeys?: string[];
}

export type ConfigBackupImportMode = "merge" | "replace";

export interface ConfigBackupDiff {
  mode: ConfigBackupImportMode;
  settingsChanged: Array<{ key: string; before: string | null; after: string }>;
  settingsUnchanged: number;
  settingsReset: string[];
  ignoredLegacyKeys?: string[];
  rulesetsAdded: number;
  rulesetsUpdated: number;
  rulesetsUnchanged: number;
  rulesetsDeleted: number;
  youtubeChanged: boolean;
  youtubeChannels: number;
  youtubeMappings: number;
}

export function isExportableSettingKey(key: string): key is WritableSettingKey {
  if (key.startsWith("internal.")) return false;
  if (isCredentialSettingKey(key)) return false;
  if (FORBIDDEN_SECRET_KEY_PATTERN.test(key)) return false;
  return isWritableSettingKey(key);
}

/**
 * Strictly validate an imported `pingufunk_config_v1` backup payload.
 * Rejects any unknown, internal, secret, or out-of-range setting value fail-closed.
 */
export function parseConfigBackup(
  raw: unknown
): { ok: true; data: ConfigBackupV1 } | { ok: false; error: string } {
  const envelope = configBackupEnvelopeSchema.safeParse(raw);
  if (!envelope.success) {
    const issue = envelope.error.issues[0];
    return {
      ok: false,
      error: issue
        ? `Ungültiges Backup-Format (${issue.path.join(".") || "root"}): ${issue.message}`
        : "Ungültiges Backup-Format.",
    };
  }

  const normalizedSettings: Partial<Record<WritableSettingKey, string>> = {};
  const ignoredLegacyKeys: string[] = [];
  for (const [key, value] of Object.entries(envelope.data.settings)) {
    if (
      key.startsWith("internal.") ||
      isCredentialSettingKey(key) ||
      FORBIDDEN_SECRET_KEY_PATTERN.test(key)
    ) {
      return {
        ok: false,
        error: `Geheimer oder interner Schlüssel ist im Import nicht erlaubt: ${key}`,
      };
    }
    if (LEGACY_IGNORED_SETTING_KEYS.has(key)) {
      ignoredLegacyKeys.push(key);
      continue;
    }
    if (!isWritableSettingKey(key)) {
      return {
        ok: false,
        error: `Unbekannter Einstellungsschlüssel im Backup: ${key}`,
      };
    }
    const normalized = normalizeSetting(key, value);
    if (normalized === null) {
      return {
        ok: false,
        error: `Ungültiger Wert für Einstellung "${key}".`,
      };
    }
    normalizedSettings[key] = normalized;
  }

  const seenRulesets = new Set<string>();
  for (const ruleset of envelope.data.rulesets) {
    const pairKey = `${ruleset.tvdbId}\u0000${ruleset.topic}`;
    if (seenRulesets.has(pairKey)) {
      return {
        ok: false,
        error: `Doppeltes Ruleset im Backup für TVDB ${ruleset.tvdbId} / "${ruleset.topic}".`,
      };
    }
    seenRulesets.add(pairKey);
  }

  return {
    ok: true,
    data: {
      schema: CONFIG_BACKUP_SCHEMA,
      exportedAt: envelope.data.exportedAt,
      settings: normalizedSettings,
      rulesets: envelope.data.rulesets,
      youtube: envelope.data.youtube,
      ...(ignoredLegacyKeys.length > 0 ? { ignoredLegacyKeys: ignoredLegacyKeys.sort() } : {}),
    },
  };
}

/**
 * Build a sanitized `pingufunk_config_v1` export strictly omitting all credentials,
 * `internal.*` state keys, and database URLs.
 */
export function buildConfigBackupExport(input: {
  configRows: Array<{ key: string; value: string }>;
  rulesets: ConfigBackupRuleset[];
  now?: Date;
}): ConfigBackupV1 {
  const settings: Partial<Record<WritableSettingKey, string>> = {};
  let youtube: YoutubeRegistry | null = null;

  for (const row of [...input.configRows].sort((a, b) => a.key.localeCompare(b.key))) {
    if (row.key === YOUTUBE_REGISTRY_KEY) {
      const parsed = parsePersistedYoutubeRegistry(row.value);
      if (parsed) youtube = parsed;
      continue;
    }
    if (!isExportableSettingKey(row.key)) continue;
    const normalized = normalizeSetting(row.key, row.value);
    if (normalized !== null) {
      settings[row.key] = normalized;
    }
  }

  const rulesets = [...input.rulesets].sort((a, b) =>
    a.tvdbId !== b.tvdbId ? a.tvdbId - b.tvdbId : a.topic.localeCompare(b.topic)
  );

  return {
    schema: CONFIG_BACKUP_SCHEMA,
    exportedAt: (input.now ?? new Date()).toISOString(),
    settings,
    rulesets,
    youtube,
  };
}

function rulesetFingerprint(r: ConfigBackupRuleset): string {
  return JSON.stringify([
    r.showName,
    r.germanName ?? null,
    r.matchingStrategy,
    r.filters,
    r.episodeRegex,
    r.seasonRegex,
    r.titleRegexRules,
  ]);
}

/** Compute a human-readable dry-run diff between current DB state and an incoming backup. */
export function computeConfigBackupDiff(
  current: {
    configRows: Array<{ key: string; value: string }>;
    rulesets: ConfigBackupRuleset[];
  },
  incoming: ConfigBackupV1,
  mode: ConfigBackupImportMode = "merge"
): ConfigBackupDiff {
  const currentMap = new Map(current.configRows.map((row) => [row.key, row.value]));
  const settingsChanged: Array<{ key: string; before: string | null; after: string }> = [];
  let settingsUnchanged = 0;

  for (const [key, after] of Object.entries(incoming.settings)) {
    if (after === undefined) continue;
    const rawCurrent = currentMap.get(key) ?? null;
    const effectiveCurrent =
      rawCurrent ?? (isWritableSettingKey(key) ? DEFAULT_PRODUCT_SETTINGS[key] : null);
    if (effectiveCurrent === after && rawCurrent !== null) {
      settingsUnchanged++;
    } else if (rawCurrent === after) {
      settingsUnchanged++;
    } else {
      settingsChanged.push({ key, before: rawCurrent, after });
    }
  }

  const settingsReset =
    mode === "replace"
      ? current.configRows
          .map((row) => row.key)
          .filter((key) => isExportableSettingKey(key) && !Object.hasOwn(incoming.settings, key))
          .sort()
      : [];

  const currentRulesetMap = new Map(
    current.rulesets.map((r) => [`${r.tvdbId}\u0000${r.topic}`, rulesetFingerprint(r)])
  );
  const incomingRulesetKeys = new Set<string>();
  let rulesetsAdded = 0;
  let rulesetsUpdated = 0;
  let rulesetsUnchanged = 0;
  for (const incomingRule of incoming.rulesets) {
    const key = `${incomingRule.tvdbId}\u0000${incomingRule.topic}`;
    incomingRulesetKeys.add(key);
    const existingFp = currentRulesetMap.get(key);
    if (existingFp === undefined) {
      rulesetsAdded++;
    } else if (existingFp === rulesetFingerprint(incomingRule)) {
      rulesetsUnchanged++;
    } else {
      rulesetsUpdated++;
    }
  }

  const rulesetsDeleted =
    mode === "replace"
      ? [...currentRulesetMap.keys()].filter((key) => !incomingRulesetKeys.has(key)).length
      : 0;

  const currentYoutubeRaw = currentMap.get(YOUTUBE_REGISTRY_KEY) ?? null;
  const currentYoutube = currentYoutubeRaw
    ? parsePersistedYoutubeRegistry(currentYoutubeRaw)
    : null;
  const youtubeChanged =
    incoming.youtube !== null
      ? JSON.stringify(currentYoutube) !== JSON.stringify(incoming.youtube)
      : mode === "replace" && currentYoutubeRaw !== null;

  return {
    mode,
    settingsChanged,
    settingsUnchanged,
    settingsReset,
    ...(incoming.ignoredLegacyKeys?.length
      ? { ignoredLegacyKeys: [...incoming.ignoredLegacyKeys] }
      : {}),
    rulesetsAdded,
    rulesetsUpdated,
    rulesetsUnchanged,
    rulesetsDeleted,
    youtubeChanged,
    youtubeChannels: incoming.youtube?.channels.length ?? 0,
    youtubeMappings: incoming.youtube?.programMappings.length ?? 0,
  };
}

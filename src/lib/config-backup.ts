import { z } from "zod";
import { MAX_REGEX_LENGTH, validateSafeRegex } from "./safe-regex";

// Prevent Zod v4's browser JIT probe (`new Function`) from triggering strict CSP `script-src: eval` violations.
if (typeof window !== "undefined") {
  z.config({ jitless: true });
}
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

const CONTROL_CHAR_PATTERN = /[\u0000-\u001f\u007f-\u009f]/;

const BACKUP_EXTRACT_FIELDS = ["title", "description", "topic", "url_website"] as const;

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
      if (!entry || typeof entry !== "object") continue;
      const type = Reflect.get(entry, "type");
      if (type === "Regex" || type === "NotRegex") {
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
      if (!entry || typeof entry !== "object") continue;
      const type = Reflect.get(entry, "type");
      if (type === "regex" || type === "replace") {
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
        if (type === "replace") {
          const replacement = Reflect.get(entry, "replacement");
          if (typeof replacement !== "string" || replacement.length > 256) {
            ctx.addIssue({
              code: "custom",
              message: "Ungültiger Ersatzwert in titleRegexRules (replace).",
            });
            return;
          }
        }
      }
    }
  });

const rulesetSeasonMapJsonString = z
  .string()
  .max(16 * 1024)
  .superRefine((raw, ctx) => {
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      ctx.addIssue({
        code: "custom",
        message: "seasonMapJson muss ein gültiges JSON-Objekt sein.",
      });
      return;
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      ctx.addIssue({
        code: "custom",
        message: "seasonMapJson muss ein gültiges JSON-Objekt sein.",
      });
      return;
    }
    const entries = Object.entries(parsed);
    if (entries.length > 128) {
      ctx.addIssue({
        code: "custom",
        message: "seasonMapJson darf höchstens 128 Einträge enthalten.",
      });
      return;
    }
    for (const [key, value] of entries) {
      if (
        !key.trim() ||
        key.length > 32 ||
        typeof value !== "number" ||
        !Number.isInteger(value) ||
        value < 0 ||
        value > 9999
      ) {
        ctx.addIssue({
          code: "custom",
          message: `Ungültiger seasonMapJson-Eintrag für "${key}".`,
        });
        return;
      }
    }
  });

const configBackupRulesetSchema = z
  .object({
    id: z
      .string()
      .trim()
      .min(1)
      .max(128)
      .refine((value) => !CONTROL_CHAR_PATTERN.test(value), {
        message: "Ruleset-ID enthält unzulässige Steuerzeichen.",
      })
      .optional(),
    topic: z.string().trim().min(1).max(300),
    tvdbId: z.number().int().positive(),
    showName: z.string().trim().min(1).max(300),
    germanName: z.string().max(300).nullable(),
    priority: z.number().int().min(-1000).max(1000).optional().default(0),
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
    seasonOffset: z.number().int().min(-1000).max(1000).optional().default(0),
    episodeOffset: z.number().int().min(-10000).max(10000).optional().default(0),
    staticSeason: z.number().int().min(0).max(9999).nullable().optional().default(null),
    seasonMapJson: rulesetSeasonMapJsonString.optional().default("{}"),
    extractField: z.enum(BACKUP_EXTRACT_FIELDS).optional().default("title"),
    titleRegexRules: rulesetTitleRegexJsonString,
  })
  .strict();

export type ConfigBackupRuleset = z.infer<typeof configBackupRulesetSchema>;
export type ConfigBackupRulesetInput = z.input<typeof configBackupRulesetSchema>;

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

interface RemovedRulesetDiffEntry {
  id: string;
  tvdbId: number;
  topic: string;
  showName: string;
}

export interface ConfigBackupDiff {
  mode: ConfigBackupImportMode;
  settingsChanged: Array<{ key: string; before: string | null; after: string }>;
  settingsRemoved: Array<{ key: string; before: string }>;
  settingsUnchanged: number;
  ignoredLegacyKeys?: string[];
  rulesetsAdded: number;
  rulesetsUpdated: number;
  rulesetsRemoved: RemovedRulesetDiffEntry[];
  rulesetsUnchanged: number;
  youtubeChanged: boolean;
  youtubeChannels: number;
  youtubeMappings: number;
}

export type PlannedRulesetImportEntry =
  | { action: "create"; incoming: ConfigBackupRuleset }
  | { action: "update"; existingId: string; incoming: ConfigBackupRuleset }
  | { action: "unchanged"; existingId: string; incoming: ConfigBackupRuleset };

function isExportableSettingKey(key: string): key is WritableSettingKey {
  if (key.startsWith("internal.")) return false;
  if (isCredentialSettingKey(key)) return false;
  if (FORBIDDEN_SECRET_KEY_PATTERN.test(key)) return false;
  return isWritableSettingKey(key);
}

function normalizeRulesetForBackup(rule: ConfigBackupRulesetInput): ConfigBackupRuleset {
  const strategy =
    rule.matchingStrategy === "ByAirDate" ? "ItemTitleEqualsAirdate" : rule.matchingStrategy;
  return {
    ...(rule.id ? { id: rule.id } : {}),
    topic: rule.topic,
    tvdbId: rule.tvdbId,
    showName: rule.showName,
    germanName: rule.germanName,
    priority: rule.priority ?? 0,
    matchingStrategy: strategy,
    filters: rule.filters,
    episodeRegex: rule.episodeRegex,
    seasonRegex: rule.seasonRegex,
    seasonOffset: rule.seasonOffset ?? 0,
    episodeOffset: rule.episodeOffset ?? 0,
    staticSeason: rule.staticSeason ?? null,
    seasonMapJson: rule.seasonMapJson ?? "{}",
    extractField: rule.extractField ?? "title",
    titleRegexRules: rule.titleRegexRules,
  };
}

function rulesetContentFingerprint(r: ConfigBackupRuleset): string {
  return JSON.stringify([
    r.tvdbId,
    r.topic,
    r.showName,
    r.germanName ?? null,
    r.priority,
    r.matchingStrategy,
    r.filters,
    r.episodeRegex,
    r.seasonRegex,
    r.seasonOffset,
    r.episodeOffset,
    r.staticSeason ?? null,
    r.seasonMapJson,
    r.extractField,
    r.titleRegexRules,
  ]);
}

function rulesetNaturalIdentityKey(r: ConfigBackupRuleset): string {
  return JSON.stringify([
    r.tvdbId,
    r.topic,
    r.priority,
    r.matchingStrategy,
    r.filters,
    r.extractField,
    r.staticSeason ?? null,
  ]);
}

/**
 * Deterministic 4-pass matcher shared by dry-run diff and atomic DB import so both agree 100%
 * when multiple rulesets coexist on the same `(tvdbId, topic)` or when importing legacy backups.
 */
export function planRulesetBackupImport(
  currentRulesets: ReadonlyArray<ConfigBackupRulesetInput>,
  incomingRulesets: ReadonlyArray<ConfigBackupRuleset>
): PlannedRulesetImportEntry[] {
  const normalizedCurrent = currentRulesets.map((rule, index) => ({
    id: rule.id ?? `__existing_${index}`,
    hasRealId: Boolean(rule.id),
    rule: normalizeRulesetForBackup(rule),
  }));
  const currentFingerprints = normalizedCurrent.map((c) => rulesetContentFingerprint(c.rule));
  const currentNaturalKeys = normalizedCurrent.map((c) => rulesetNaturalIdentityKey(c.rule));

  const usedCurrent = new Set<number>();
  const matchedByIncoming = new Map<number, { currentIdx: number; unchanged: boolean }>();

  // Pass 1: Match by preserved database ID.
  for (let i = 0; i < incomingRulesets.length; i++) {
    const incoming = incomingRulesets[i];
    if (!incoming.id) continue;
    const idx = normalizedCurrent.findIndex(
      (c, cIdx) => !usedCurrent.has(cIdx) && c.hasRealId && c.id === incoming.id
    );
    if (idx >= 0) {
      usedCurrent.add(idx);
      const unchanged = currentFingerprints[idx] === rulesetContentFingerprint(incoming);
      matchedByIncoming.set(i, { currentIdx: idx, unchanged });
    }
  }

  // Pass 2: Match identical full-content twins (handles id-less re-imports with zero drift).
  for (let i = 0; i < incomingRulesets.length; i++) {
    if (matchedByIncoming.has(i)) continue;
    const incomingFp = rulesetContentFingerprint(incomingRulesets[i]);
    const idx = normalizedCurrent.findIndex(
      (_, cIdx) => !usedCurrent.has(cIdx) && currentFingerprints[cIdx] === incomingFp
    );
    if (idx >= 0) {
      usedCurrent.add(idx);
      matchedByIncoming.set(i, { currentIdx: idx, unchanged: true });
    }
  }

  // Pass 3: Match by natural structural identity (tvdbId, topic, priority, strategy, filters, extractField, staticSeason).
  for (let i = 0; i < incomingRulesets.length; i++) {
    if (matchedByIncoming.has(i)) continue;
    const incomingKey = rulesetNaturalIdentityKey(incomingRulesets[i]);
    const idx = normalizedCurrent.findIndex(
      (_, cIdx) => !usedCurrent.has(cIdx) && currentNaturalKeys[cIdx] === incomingKey
    );
    if (idx >= 0) {
      usedCurrent.add(idx);
      matchedByIncoming.set(i, { currentIdx: idx, unchanged: false });
    }
  }

  // Pass 4: Legacy single-rule-per-(tvdbId, topic) compatibility when exactly 1 unmatched rule exists on each side.
  const remainingIncomingByPair = new Map<string, number[]>();
  for (let i = 0; i < incomingRulesets.length; i++) {
    if (matchedByIncoming.has(i)) continue;
    const pair = `${incomingRulesets[i].tvdbId}\u0000${incomingRulesets[i].topic}`;
    const list = remainingIncomingByPair.get(pair) ?? [];
    list.push(i);
    remainingIncomingByPair.set(pair, list);
  }
  const remainingCurrentByPair = new Map<string, number[]>();
  for (let cIdx = 0; cIdx < normalizedCurrent.length; cIdx++) {
    if (usedCurrent.has(cIdx)) continue;
    const pair = `${normalizedCurrent[cIdx].rule.tvdbId}\u0000${normalizedCurrent[cIdx].rule.topic}`;
    const list = remainingCurrentByPair.get(pair) ?? [];
    list.push(cIdx);
    remainingCurrentByPair.set(pair, list);
  }
  for (const [pair, incomingIndices] of remainingIncomingByPair) {
    const currentIndices = remainingCurrentByPair.get(pair);
    if (incomingIndices.length !== 1 || currentIndices?.length !== 1) continue;
    const incIdx = incomingIndices[0];
    const curIdx = currentIndices[0];
    const incomingId = incomingRulesets[incIdx].id;
    const current = normalizedCurrent[curIdx];
    if (incomingId && current.hasRealId && incomingId !== current.id) continue;
    usedCurrent.add(curIdx);
    matchedByIncoming.set(incIdx, { currentIdx: curIdx, unchanged: false });
  }

  return incomingRulesets.map((incoming, i) => {
    const match = matchedByIncoming.get(i);
    if (!match) return { action: "create", incoming };
    const existingId = normalizedCurrent[match.currentIdx].id;
    return match.unchanged
      ? { action: "unchanged", existingId, incoming }
      : { action: "update", existingId, incoming };
  });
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

  const seenIds = new Set<string>();
  const seenFingerprints = new Set<string>();
  for (const ruleset of envelope.data.rulesets) {
    if (ruleset.id) {
      if (seenIds.has(ruleset.id)) {
        return {
          ok: false,
          error: `Doppelte Ruleset-ID im Backup: "${ruleset.id}".`,
        };
      }
      seenIds.add(ruleset.id);
    }
    const fp = rulesetContentFingerprint(ruleset);
    if (seenFingerprints.has(fp)) {
      return {
        ok: false,
        error: `Identisches doppeltes Ruleset im Backup für TVDB ${ruleset.tvdbId} / "${ruleset.topic}".`,
      };
    }
    seenFingerprints.add(fp);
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
  rulesets: ConfigBackupRulesetInput[];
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

  const rulesets = input.rulesets
    .map(normalizeRulesetForBackup)
    .sort((a, b) =>
      a.tvdbId !== b.tvdbId
        ? a.tvdbId - b.tvdbId
        : a.topic !== b.topic
          ? a.topic.localeCompare(b.topic)
          : a.priority !== b.priority
            ? a.priority - b.priority
            : (a.id ?? "").localeCompare(b.id ?? "")
    );

  return {
    schema: CONFIG_BACKUP_SCHEMA,
    exportedAt: (input.now ?? new Date()).toISOString(),
    settings,
    rulesets,
    youtube,
  };
}

/**
 * Identify existing persisted rulesets NOT matched by `planRulesetBackupImport`, used exclusively
 * by `mode=replace` so dry-run preview and atomic transaction deletions agree 100%.
 */
function planRulesetBackupDeletions(
  currentRulesets: ReadonlyArray<ConfigBackupRulesetInput>,
  plan: ReadonlyArray<PlannedRulesetImportEntry>
): RemovedRulesetDiffEntry[] {
  const matchedIds = new Set<string>();
  for (const entry of plan) {
    if (entry.action === "update" || entry.action === "unchanged") {
      matchedIds.add(entry.existingId);
    }
  }
  const removals: RemovedRulesetDiffEntry[] = [];
  for (let index = 0; index < currentRulesets.length; index++) {
    const rule = currentRulesets[index];
    const effectiveId = rule.id ?? `__existing_${index}`;
    if (!matchedIds.has(effectiveId)) {
      removals.push({
        id: effectiveId,
        tvdbId: rule.tvdbId,
        topic: rule.topic,
        showName: rule.showName,
      });
    }
  }
  return removals;
}

/** Compute a human-readable dry-run diff between current DB state and an incoming backup. */
export function computeConfigBackupDiff(
  current: {
    configRows: Array<{ key: string; value: string }>;
    rulesets: ConfigBackupRulesetInput[];
  },
  incoming: ConfigBackupV1,
  options?: { mode?: ConfigBackupImportMode }
): ConfigBackupDiff {
  const mode: ConfigBackupImportMode = options?.mode ?? "merge";
  const currentMap = new Map(current.configRows.map((row) => [row.key, row.value]));
  const settingsChanged: Array<{ key: string; before: string | null; after: string }> = [];
  const settingsRemoved: Array<{ key: string; before: string }> = [];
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

  if (mode === "replace") {
    for (const row of [...current.configRows].sort((a, b) => a.key.localeCompare(b.key))) {
      if (!isExportableSettingKey(row.key)) continue;
      if (!Object.hasOwn(incoming.settings, row.key)) {
        settingsRemoved.push({ key: row.key, before: row.value });
      }
    }
  }

  const plan = planRulesetBackupImport(current.rulesets, incoming.rulesets);
  let rulesetsAdded = 0;
  let rulesetsUpdated = 0;
  let rulesetsUnchanged = 0;
  for (const entry of plan) {
    if (entry.action === "create") rulesetsAdded++;
    else if (entry.action === "update") rulesetsUpdated++;
    else rulesetsUnchanged++;
  }
  const rulesetsRemoved =
    mode === "replace" ? planRulesetBackupDeletions(current.rulesets, plan) : [];

  const currentYoutubeRaw = currentMap.get(YOUTUBE_REGISTRY_KEY) ?? null;
  const currentYoutube = currentYoutubeRaw
    ? parsePersistedYoutubeRegistry(currentYoutubeRaw)
    : null;
  const youtubeChanged =
    incoming.youtube !== null &&
    JSON.stringify(currentYoutube) !== JSON.stringify(incoming.youtube);

  return {
    mode,
    settingsChanged,
    settingsRemoved,
    settingsUnchanged,
    ...(incoming.ignoredLegacyKeys?.length
      ? { ignoredLegacyKeys: [...incoming.ignoredLegacyKeys] }
      : {}),
    rulesetsAdded,
    rulesetsUpdated,
    rulesetsRemoved,
    rulesetsUnchanged,
    youtubeChanged,
    youtubeChannels: incoming.youtube?.channels.length ?? 0,
    youtubeMappings: incoming.youtube?.programMappings.length ?? 0,
  };
}

import { describe, expect, it } from "vitest";
import { isPrivateOrLoopbackHostname } from "./ip-safety";
import { validateSafeRegex } from "./safe-regex";
import {
  buildConfigBackupExport,
  computeConfigBackupDiff,
  CONFIG_BACKUP_SCHEMA,
  parseConfigBackup,
} from "./config-backup";
import { CREDENTIAL_ENV } from "./settings-redaction";
import { YOUTUBE_REGISTRY_KEY } from "./youtube-catalogue";

describe("config-backup (pingufunk_config_v1)", () => {
  it("strips all credential keys, internal.* keys and DB URLs from export", () => {
    const configRows = [
      { key: "download.quality", value: "1080p" },
      { key: "download.includeSubtitles", value: "true" },
      { key: "internal.queue.paused", value: "true" },
      { key: "internal.catalogue.lastSync", value: "2026-12-05T00:00:00Z" },
      { key: "DATABASE_URL", value: "postgresql://secret:pass@localhost/db" },
      ...Object.keys(CREDENTIAL_ENV).map((key) => ({ key, value: "super-secret-value" })),
      {
        key: YOUTUBE_REGISTRY_KEY,
        value: JSON.stringify({
          version: 1,
          generation: "11111111-1111-4111-8111-111111111111",
          registry: {
            version: 1,
            channels: [{ id: "UC1234567890123456789012", name: "Test Channel", enabled: true }],
            programMappings: [
              {
                kind: "movie",
                channelId: "UC1234567890123456789012",
                sourceId: "dQw4w9WgXcQ",
                name: "Test Film",
                targetId: 550,
                enabled: true,
              },
            ],
          },
        }),
      },
    ];

    const exported = buildConfigBackupExport({ configRows, rulesets: [] });
    expect(exported.schema).toBe(CONFIG_BACKUP_SCHEMA);
    expect(exported.settings).toEqual({
      "download.quality": "1080p",
      "download.includeSubtitles": "true",
    });
    const serialized = JSON.stringify(exported);
    expect(serialized).not.toContain("super-secret-value");
    expect(serialized).not.toContain("postgresql://");
    expect(serialized).not.toContain("internal.queue.paused");
    expect(exported.youtube?.channels).toHaveLength(1);
    expect(exported.youtube?.programMappings).toHaveLength(1);
  });

  it("rejects secret keys, internal.* keys, unknown keys and out-of-range setting values", () => {
    const base = {
      schema: CONFIG_BACKUP_SCHEMA,
      exportedAt: "2026-12-05T12:00:00.000Z",
      settings: {},
      rulesets: [],
      youtube: null,
    };

    expect(parseConfigBackup({ ...base, settings: { "api.tvdb.key": "secret" } }).ok).toBe(false);
    expect(parseConfigBackup({ ...base, settings: { "internal.queue.paused": "true" } }).ok).toBe(
      false
    );
    expect(parseConfigBackup({ ...base, settings: { "unknown.setting.key": "1" } }).ok).toBe(false);
    expect(
      parseConfigBackup({ ...base, settings: { "matching.movie.tolerancePercent": "999" } }).ok
    ).toBe(false);

    // Deprecated keys in legacy exports are gracefully ignored without adopting their values
    const legacy = parseConfigBackup({
      ...base,
      settings: {
        "download.ytdlpPath": "/legacy/host/yt-dlp",
        "download.enableHLS": "false",
        "download.quality": "1080p",
      },
    });
    expect(legacy.ok).toBe(true);
    if (legacy.ok) {
      expect(legacy.data.settings).toEqual({ "download.quality": "1080p" });
      expect(legacy.data.ignoredLegacyKeys).toEqual(["download.enableHLS", "download.ytdlpPath"]);
      const legacyDiff = computeConfigBackupDiff({ configRows: [], rulesets: [] }, legacy.data);
      expect(legacyDiff.ignoredLegacyKeys).toEqual(["download.enableHLS", "download.ytdlpPath"]);
    }
  });

  it("computes accurate diff counts for settings, rulesets and youtube", () => {
    const incoming = parseConfigBackup({
      schema: CONFIG_BACKUP_SCHEMA,
      exportedAt: "2026-12-05T12:00:00.000Z",
      settings: {
        "download.quality": "1080p",
        "download.includeSubtitles": "false",
      },
      rulesets: [
        {
          topic: "Tatort",
          tvdbId: 83214,
          showName: "Tatort",
          germanName: "Tatort",
          matchingStrategy: "SeasonAndEpisodeNumber",
          filters: "[]",
          episodeRegex: "(\\d+)",
          seasonRegex: "(\\d+)",
          titleRegexRules: "[]",
        },
      ],
      youtube: null,
    });
    expect(incoming.ok).toBe(true);
    if (!incoming.ok) return;

    const diff = computeConfigBackupDiff(
      {
        configRows: [{ key: "download.quality", value: "1080p" }],
        rulesets: [],
      },
      incoming.data
    );
    expect(diff.settingsUnchanged).toBe(1);
    expect(diff.settingsChanged).toEqual([
      { key: "download.includeSubtitles", before: null, after: "false" },
    ]);
    expect(diff.rulesetsAdded).toBe(1);
    expect(diff.rulesetsUpdated).toBe(0);

    // Unchanged YouTube registry inside localRegistrySchema envelope reports youtubeChanged=false
    const ytRegistry = {
      version: 1 as const,
      channels: [{ id: "UC1234567890123456789012", name: "Test Channel", enabled: true }],
      programMappings: [],
    };
    const ytBackup = parseConfigBackup({
      schema: CONFIG_BACKUP_SCHEMA,
      exportedAt: "2026-12-05T12:00:00.000Z",
      settings: {},
      rulesets: [],
      youtube: ytRegistry,
    });
    expect(ytBackup.ok).toBe(true);
    if (!ytBackup.ok) return;
    const unchangedYtDiff = computeConfigBackupDiff(
      {
        configRows: [
          {
            key: YOUTUBE_REGISTRY_KEY,
            value: JSON.stringify({
              version: 1,
              generation: "22222222-2222-4222-8222-222222222222",
              registry: ytRegistry,
            }),
          },
        ],
        rulesets: [],
      },
      ytBackup.data
    );
    expect(unchangedYtDiff.youtubeChanged).toBe(false);
  });

  it("roundtrips all 5 canonical MatchingStrategy values and normalizes legacy ByAirDate", () => {
    const strategies = [
      "SeasonAndEpisodeNumber",
      "ItemTitleExact",
      "ItemTitleIncludes",
      "ItemTitleEqualsAirdate",
      "ByAbsoluteEpisodeNumber",
    ] as const;

    const exported = buildConfigBackupExport({
      configRows: [],
      rulesets: strategies.map((matchingStrategy, idx) => ({
        topic: `Topic ${idx + 1}`,
        tvdbId: 1000 + idx,
        showName: `Show ${idx + 1}`,
        germanName: null,
        matchingStrategy,
        filters: "[]",
        episodeRegex: "E(\\d+)",
        seasonRegex: "S(\\d+)",
        titleRegexRules: "[]",
      })),
    });

    const parsed = parseConfigBackup(exported);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.data.rulesets.map((r) => r.matchingStrategy)).toEqual([...strategies]);

    // Historical "ByAirDate" normalizes cleanly to "ItemTitleEqualsAirdate" on import
    const legacy = parseConfigBackup({
      schema: CONFIG_BACKUP_SCHEMA,
      exportedAt: "2026-12-05T12:00:00.000Z",
      settings: {},
      rulesets: [
        {
          topic: "Heute Show",
          tvdbId: 251351,
          showName: "heute-show",
          germanName: "heute-show",
          matchingStrategy: "ByAirDate",
          filters: "[]",
          episodeRegex: "",
          seasonRegex: "",
          titleRegexRules: "[]",
        },
      ],
      youtube: null,
    });
    expect(legacy.ok).toBe(true);
    if (legacy.ok) {
      expect(legacy.data.rulesets[0].matchingStrategy).toBe("ItemTitleEqualsAirdate");
    }
  });

  it("roundtrips bandwidth and schedule time-hhmm settings and rejects malformed times", () => {
    const exported = buildConfigBackupExport({
      configRows: [
        { key: "download.speedLimitKbps", value: "4096" },
        { key: "download.schedule.enabled", value: "true" },
        { key: "download.schedule.startTime", value: "23:00" },
        { key: "download.schedule.endTime", value: "07:00" },
        { key: "download.schedule.speedLimitKbps", value: "1024" },
      ],
      rulesets: [],
    });
    const parsed = parseConfigBackup(exported);
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(parsed.data.settings).toEqual({
        "download.speedLimitKbps": "4096",
        "download.schedule.enabled": "true",
        "download.schedule.startTime": "23:00",
        "download.schedule.endTime": "07:00",
        "download.schedule.speedLimitKbps": "1024",
      });
    }

    expect(
      parseConfigBackup({
        ...exported,
        settings: { "download.schedule.startTime": "25:00" },
      }).ok
    ).toBe(false);
  });

  it("roundtrips extended webhook formats and notifications.telegramChatId and rejects malformed chat IDs (F4.5)", () => {
    const exported = buildConfigBackupExport({
      configRows: [
        { key: "notifications.format", value: "telegram" },
        { key: "notifications.telegramChatId", value: "-1001234567890" },
      ],
      rulesets: [],
    });
    const parsed = parseConfigBackup(exported);
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(parsed.data.settings).toEqual({
        "notifications.format": "telegram",
        "notifications.telegramChatId": "-1001234567890",
      });
    }

    expect(
      parseConfigBackup({
        ...exported,
        settings: {
          "notifications.format": "pushover",
          "notifications.telegramChatId": "@pingufunk_alerts",
        },
      }).ok
    ).toBe(true);

    expect(
      parseConfigBackup({
        ...exported,
        settings: { "notifications.telegramChatId": "invalid chat id" },
      }).ok
    ).toBe(false);
    expect(
      parseConfigBackup({
        ...exported,
        settings: { "notifications.telegramChatId": "@ab" },
      }).ok
    ).toBe(false);
  });

  it("validates ReDoS safety accurately without rejecting benign optional groups and blocks private hostnames", () => {
    // Benign optional groups and character classes with literal '+' must be accepted
    expect(validateSafeRegex("(?:Staffel\\s+\\d+)?\\s*Folge\\s+(\\d+)").ok).toBe(true);
    expect(validateSafeRegex("(\\d+)\\s*(?:\\(\\d+\\/\\d+\\))?").ok).toBe(true);
    expect(validateSafeRegex("([a+])+").ok).toBe(true);
    expect(validateSafeRegex("^(?:Folge|Episode)\\s+(\\d+)").ok).toBe(true);
    expect(validateSafeRegex("(?:(?:S|Staffel)\\s*\\d+)?").ok).toBe(true);

    // Multi-level nested quantifiers and repeated/nested alternations must be rejected
    expect(validateSafeRegex("(a+)+").ok).toBe(false);
    expect(validateSafeRegex("((a+))+").ok).toBe(false);
    expect(validateSafeRegex("(a|aa)+").ok).toBe(false);
    expect(validateSafeRegex("((a|aa))+").ok).toBe(false);
    expect(validateSafeRegex("((?:a|ab)?)+").ok).toBe(false);
    expect(validateSafeRegex("([a-z]+){2,}").ok).toBe(false);
    expect(validateSafeRegex("(.*a)+").ok).toBe(false);

    // Backup import must reject ReDoS regexes across seasonRegex, episodeRegex, filters and titleRegexRules
    const makeBackupWithRule = (overrides: Record<string, unknown>) => ({
      schema: CONFIG_BACKUP_SCHEMA,
      exportedAt: "2026-12-05T12:00:00.000Z",
      settings: {},
      rulesets: [
        {
          topic: "Tatort",
          tvdbId: 83214,
          showName: "Tatort",
          germanName: "Tatort",
          matchingStrategy: "SeasonAndEpisodeNumber",
          filters: "[]",
          episodeRegex: "(\\d+)",
          seasonRegex: "(\\d+)",
          titleRegexRules: "[]",
          ...overrides,
        },
      ],
      youtube: null,
    });
    expect(parseConfigBackup(makeBackupWithRule({ episodeRegex: "((a|aa))+" })).ok).toBe(false);
    expect(parseConfigBackup(makeBackupWithRule({ seasonRegex: "(a+)+" })).ok).toBe(false);
    expect(
      parseConfigBackup(
        makeBackupWithRule({
          filters: JSON.stringify([{ attribute: "title", type: "Regex", value: "(a+)+" }]),
        })
      ).ok
    ).toBe(false);
    expect(
      parseConfigBackup(
        makeBackupWithRule({
          titleRegexRules: JSON.stringify([{ type: "regex", field: "title", pattern: "((a+))+" }]),
        })
      ).ok
    ).toBe(false);
    expect(
      parseConfigBackup(
        makeBackupWithRule({
          filters: JSON.stringify([{ attribute: "title", type: "NotRegex", value: "(a+)+" }]),
        })
      ).ok
    ).toBe(false);
    expect(
      parseConfigBackup(
        makeBackupWithRule({
          titleRegexRules: JSON.stringify([
            { type: "replace", field: "title", pattern: "(a+)+", replacement: "" },
          ]),
        })
      ).ok
    ).toBe(false);
    expect(
      parseConfigBackup(
        makeBackupWithRule({
          episodeRegex: "(?:Staffel\\s+\\d+)?\\s*Folge\\s+(\\d+)",
          filters: JSON.stringify([
            { attribute: "title", type: "Regex", value: "^Tatort\\s+\\d+" },
            { attribute: "title", type: "NotRegex", value: "Making of", caseInsensitive: true },
          ]),
          titleRegexRules: JSON.stringify([
            { type: "replace", field: "title", pattern: "^Tatort:\\s*", replacement: "" },
          ]),
        })
      ).ok
    ).toBe(true);

    // SSRF private/loopback hostname guard
    expect(isPrivateOrLoopbackHostname("localhost")).toBe(true);
    expect(isPrivateOrLoopbackHostname("foo.localhost")).toBe(true);
    expect(isPrivateOrLoopbackHostname("127.0.0.1")).toBe(true);
    expect(isPrivateOrLoopbackHostname("169.254.169.254")).toBe(true);
    expect(isPrivateOrLoopbackHostname("[::1]")).toBe(true);
    expect(isPrivateOrLoopbackHostname("10.0.0.5")).toBe(true);
    expect(isPrivateOrLoopbackHostname("cdn.ardmediathek.de")).toBe(false);
  });

  it("supports multiple rulesets on the same (tvdbId, topic), preserves new power fields, and stays backwards-compatible with legacy backups (R3.1b)", () => {
    const exported = buildConfigBackupExport({
      configRows: [],
      rulesets: [
        {
          id: "rule-ard-main",
          topic: "Feuer & Flamme",
          tvdbId: 329324,
          showName: "Feuer & Flamme",
          germanName: "Feuer & Flamme",
          priority: 0,
          matchingStrategy: "SeasonAndEpisodeNumber",
          filters: JSON.stringify([
            { attribute: "title", type: "NotContains", value: "Making of" },
          ]),
          episodeRegex: "Folge\\s*(\\d+)",
          seasonRegex: "Staffel\\s*(\\d{4})",
          seasonOffset: 0,
          episodeOffset: 0,
          staticSeason: null,
          seasonMapJson: JSON.stringify({ "2024": 8 }),
          extractField: "description",
          titleRegexRules: "[]",
        },
        {
          id: "rule-ard-fallback",
          topic: "Feuer & Flamme",
          tvdbId: 329324,
          showName: "Feuer & Flamme",
          germanName: "Feuer & Flamme",
          priority: 10,
          matchingStrategy: "ItemTitleExact",
          filters: "[]",
          episodeRegex: "",
          seasonRegex: "",
          seasonOffset: 0,
          episodeOffset: 0,
          staticSeason: 8,
          seasonMapJson: "{}",
          extractField: "title",
          titleRegexRules: JSON.stringify([
            { type: "replace", field: "title", pattern: "^Feuer & Flamme:\\s*", replacement: "" },
          ]),
        },
      ],
    });

    const parsed = parseConfigBackup(exported);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.data.rulesets).toHaveLength(2);
    expect(parsed.data.rulesets[0]).toMatchObject({
      id: "rule-ard-main",
      priority: 0,
      seasonMapJson: '{"2024":8}',
      extractField: "description",
    });

    // Diff against empty DB -> 2 added; against identical DB -> 2 unchanged; after editing 1 -> 1 updated, 1 unchanged
    expect(computeConfigBackupDiff({ configRows: [], rulesets: [] }, parsed.data)).toMatchObject({
      rulesetsAdded: 2,
      rulesetsUpdated: 0,
      rulesetsUnchanged: 0,
    });
    expect(
      computeConfigBackupDiff({ configRows: [], rulesets: parsed.data.rulesets }, parsed.data)
    ).toMatchObject({
      rulesetsAdded: 0,
      rulesetsUpdated: 0,
      rulesetsUnchanged: 2,
    });
    const edited = structuredClone(parsed.data);
    edited.rulesets[1].episodeOffset = 2;
    expect(
      computeConfigBackupDiff({ configRows: [], rulesets: parsed.data.rulesets }, edited)
    ).toMatchObject({
      rulesetsAdded: 0,
      rulesetsUpdated: 1,
      rulesetsUnchanged: 1,
    });

    // Reject duplicate IDs and identical duplicate rulesets
    expect(
      parseConfigBackup({
        ...exported,
        rulesets: [exported.rulesets[0], exported.rulesets[0]],
      }).ok
    ).toBe(false);

    // Legacy v1 backup without id/priority/offsets/seasonMapJson/extractField still imports with defaults
    const legacyParsed = parseConfigBackup({
      schema: CONFIG_BACKUP_SCHEMA,
      exportedAt: "2026-12-05T12:00:00.000Z",
      settings: {},
      rulesets: [
        {
          topic: "Tatort",
          tvdbId: 83214,
          showName: "Tatort",
          germanName: "Tatort",
          matchingStrategy: "SeasonAndEpisodeNumber",
          filters: "[]",
          episodeRegex: "E(\\d+)",
          seasonRegex: "S(\\d+)",
          titleRegexRules: "[]",
        },
      ],
      youtube: null,
    });
    expect(legacyParsed.ok).toBe(true);
    if (legacyParsed.ok) {
      expect(legacyParsed.data.rulesets[0]).toMatchObject({
        priority: 0,
        seasonOffset: 0,
        episodeOffset: 0,
        staticSeason: null,
        seasonMapJson: "{}",
        extractField: "title",
      });
    }
  });

  it("computes mode=replace deletions for unmatched exportable settings and rulesets while protecting internal.* and secrets (R7.3)", () => {
    const incoming = parseConfigBackup({
      schema: CONFIG_BACKUP_SCHEMA,
      exportedAt: "2026-12-05T12:00:00.000Z",
      settings: {
        "download.quality": "1080p",
      },
      rulesets: [
        {
          id: "rule-keep",
          topic: "Feuer & Flamme",
          tvdbId: 329324,
          showName: "Feuer & Flamme",
          germanName: "Feuer & Flamme",
          priority: 0,
          matchingStrategy: "SeasonAndEpisodeNumber",
          filters: "[]",
          episodeRegex: "Folge\\s*(\\d+)",
          seasonRegex: "Staffel\\s*(\\d+)",
          titleRegexRules: "[]",
        },
      ],
      youtube: null,
    });
    expect(incoming.ok).toBe(true);
    if (!incoming.ok) return;

    const currentState = {
      configRows: [
        { key: "download.quality", value: "all" },
        { key: "download.categories", value: "dokus" },
        { key: "matching.strategy", value: "fuzzy" },
        { key: "internal.queue.paused", value: "true" },
        { key: "internal.workerLease.v1", value: "{}" },
        { key: "api.tvdb.key", value: "legacy-secret-do-not-delete" },
        { key: YOUTUBE_REGISTRY_KEY, value: "{}" },
      ],
      rulesets: [
        {
          id: "rule-keep",
          topic: "Feuer & Flamme",
          tvdbId: 329324,
          showName: "Feuer & Flamme",
          germanName: "Feuer & Flamme",
          priority: 0,
          matchingStrategy: "SeasonAndEpisodeNumber" as const,
          filters: "[]",
          episodeRegex: "Folge\\s*(\\d+)",
          seasonRegex: "Staffel\\s*(\\d+)",
          titleRegexRules: "[]",
        },
        {
          id: "rule-drop-sibling",
          topic: "Feuer & Flamme",
          tvdbId: 329324,
          showName: "Feuer & Flamme",
          germanName: "Feuer & Flamme",
          priority: 20,
          matchingStrategy: "ItemTitleExact" as const,
          filters: "[]",
          episodeRegex: "",
          seasonRegex: "",
          titleRegexRules: "[]",
        },
        {
          id: "rule-drop-other",
          topic: "Tatort",
          tvdbId: 83214,
          showName: "Tatort",
          germanName: "Tatort",
          priority: 0,
          matchingStrategy: "ItemTitleExact" as const,
          filters: "[]",
          episodeRegex: "",
          seasonRegex: "",
          titleRegexRules: "[]",
        },
      ],
    };

    const mergeDiff = computeConfigBackupDiff(currentState, incoming.data);
    expect(mergeDiff.mode).toBe("merge");
    expect(mergeDiff.settingsRemoved).toEqual([]);
    expect(mergeDiff.rulesetsRemoved).toEqual([]);

    const replaceDiff = computeConfigBackupDiff(currentState, incoming.data, { mode: "replace" });
    expect(replaceDiff.mode).toBe("replace");
    expect(replaceDiff.settingsChanged).toEqual([
      { key: "download.quality", before: "all", after: "1080p" },
    ]);
    expect(replaceDiff.settingsRemoved).toEqual([
      { key: "download.categories", before: "dokus" },
      { key: "matching.strategy", before: "fuzzy" },
    ]);
    expect(replaceDiff.rulesetsUnchanged).toBe(1);
    expect(replaceDiff.rulesetsRemoved).toEqual([
      {
        id: "rule-drop-sibling",
        tvdbId: 329324,
        topic: "Feuer & Flamme",
        showName: "Feuer & Flamme",
      },
      {
        id: "rule-drop-other",
        tvdbId: 83214,
        topic: "Tatort",
        showName: "Tatort",
      },
    ]);
  });
});

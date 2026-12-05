import { describe, expect, it } from "vitest";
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
  });
});

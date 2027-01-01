import { NextRequest, NextResponse } from "next/server";
import { withApiHandler } from "@/lib/api-handler";
import { clearMetadataCaches, clearSearchSnapshots, clearTTLCache } from "@/lib/cache";
import { prisma, writeTransaction } from "@/lib/db";
import { writesEnabled } from "@/lib/write-gate";
import { clearSettingsCache } from "@/lib/settings";
import {
  computeConfigBackupDiff,
  isExportableSettingKey,
  MAX_CONFIG_BACKUP_BYTES,
  parseConfigBackup,
  type ConfigBackupImportMode,
  type ConfigBackupRuleset,
} from "@/lib/config-backup";
import { describeError, logger } from "@/lib/logger";
import { warmNotificationSettingsSnapshot } from "@/lib/notifications";
import {
  parsePersistedYoutubeRegistry,
  YOUTUBE_REGISTRY_BYTES,
  YOUTUBE_REGISTRY_KEY,
} from "@/lib/youtube-catalogue";
import { clearRulesetsMemoryCache, loadGeneratedRulesets } from "@/matching/rulesets";
import {
  serializePersistedYoutubeRegistry,
  youtubeCatalogueRuntime,
} from "@/orchestration/youtube/registry-store";
import { clearEnrichmentMemoryState } from "@/sources/enrichment-store";

export const dynamic = "force-dynamic";

class BodyTooLargeError extends Error {
  constructor() {
    super("Backup-Datei überschreitet das Limit von 2 MiB.");
  }
}

/** Stream-read request body with hard byte cap so oversized payloads cannot exhaust RAM. */
async function readBoundedText(request: NextRequest, maxBytes: number): Promise<string> {
  const declaredLength = Number(request.headers.get("content-length") ?? "");
  if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
    throw new BodyTooLargeError();
  }
  if (!request.body) {
    const text = await request.text();
    if (Buffer.byteLength(text, "utf8") > maxBytes) throw new BodyTooLargeError();
    return text;
  }
  const reader = request.body.getReader();
  const chunks: Buffer[] = [];
  let totalBytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      totalBytes += value.byteLength;
      if (totalBytes > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new BodyTooLargeError();
      }
      chunks.push(Buffer.from(value));
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, totalBytes).toString("utf8");
}

function hasValidPersistedYoutubeRegistry(
  configRows: ReadonlyArray<{ key: string; value: string }>
): boolean {
  const row = configRows.find((entry) => entry.key === YOUTUBE_REGISTRY_KEY);
  if (!row) return false;
  return parsePersistedYoutubeRegistry(row.value) !== null;
}

export const POST = withApiHandler(
  {
    scope: "Settings",
    csrf: true,
    errorMessage: "Konfigurations-Import fehlgeschlagen; keine Änderungen wurden übernommen.",
  },
  async ({ request }) => {
    const dryRunParam = request.nextUrl.searchParams.get("dryRun");
    const dryRun = dryRunParam === "1" || dryRunParam === "true";
    const rawMode = request.nextUrl.searchParams.get("mode") ?? "merge";
    if (rawMode !== "merge" && rawMode !== "replace") {
      return NextResponse.json(
        { error: 'Ungültiger Import-Modus (erwartet "merge" oder "replace").' },
        { status: 400 }
      );
    }
    const mode: ConfigBackupImportMode = rawMode;

    if (!dryRun && !writesEnabled()) {
      return NextResponse.json(
        {
          error:
            "Wartungsmodus aktiv: Schreibvorgänge sind deaktiviert (PINGUFUNK_WRITES_ENABLED=0).",
        },
        { status: 503 }
      );
    }

    let rawText: string;
    try {
      rawText = await readBoundedText(request, MAX_CONFIG_BACKUP_BYTES);
    } catch (error) {
      if (error instanceof BodyTooLargeError) {
        return NextResponse.json({ error: error.message }, { status: 413 });
      }
      return NextResponse.json(
        { error: "Import-Body konnte nicht gelesen werden." },
        { status: 400 }
      );
    }

    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(rawText);
    } catch {
      return NextResponse.json({ error: "Ungültiges JSON-Dokument." }, { status: 400 });
    }

    const validated = parseConfigBackup(parsedJson);
    if (!validated.ok) {
      return NextResponse.json({ error: validated.error }, { status: 400 });
    }

    const [configRows, rulesetRows] = await Promise.all([
      prisma.config.findMany({ select: { key: true, value: true } }),
      prisma.generatedRuleset.findMany(),
    ]);

    if (
      validated.data.settings["provider.youtube.enabled"] === "true" &&
      validated.data.youtube === null &&
      (mode === "replace" || !hasValidPersistedYoutubeRegistry(configRows))
    ) {
      return NextResponse.json(
        {
          error:
            mode === "replace"
              ? 'Im Modus "replace" erfordert provider.youtube.enabled="true" eine gültige YouTube-Registry im Backup.'
              : 'provider.youtube.enabled="true" erfordert eine gültige YouTube-Registry im Backup oder in der Datenbank.',
        },
        { status: 400 }
      );
    }

    const currentRulesets: ConfigBackupRuleset[] = rulesetRows.map((row) => ({
      topic: row.topic,
      tvdbId: row.tvdbId,
      showName: row.showName,
      germanName: row.germanName,
      matchingStrategy: row.matchingStrategy as ConfigBackupRuleset["matchingStrategy"],
      filters: row.filters,
      episodeRegex: row.episodeRegex,
      seasonRegex: row.seasonRegex,
      titleRegexRules: row.titleRegexRules,
    }));

    // Pre-validate merged YouTube registry against schema cardinality and the 1 MiB persistence cap
    // BEFORE `dryRun` so dry-runs and commits fail closed identically and never brick `loadRegistry()`.
    let serializedYoutube: string | null = null;
    if (validated.data.youtube !== null) {
      try {
        serializedYoutube = serializePersistedYoutubeRegistry(validated.data.youtube);
      } catch {
        return NextResponse.json(
          {
            error:
              "YouTube-Registry überschreitet nach Zusammenführung mit den Vorgaben das zulässige Limit (max. 64 Kanäle / 256 Zuordnungen).",
          },
          { status: 400 }
        );
      }
      if (Buffer.byteLength(serializedYoutube, "utf8") > YOUTUBE_REGISTRY_BYTES) {
        return NextResponse.json(
          { error: "YouTube-Registry im Backup überschreitet das Limit von 1 MiB." },
          { status: 413 }
        );
      }
    }

    const diff = computeConfigBackupDiff(
      { configRows, rulesets: currentRulesets },
      validated.data,
      mode
    );

    if (dryRun) {
      return NextResponse.json({ ok: true, dryRun: true, mode, diff });
    }

    const incomingRulesetKeys = new Set(
      validated.data.rulesets.map((r) => `${r.tvdbId}\u0000${r.topic}`)
    );
    const rulesetIdsToDelete =
      mode === "replace"
        ? rulesetRows
            .filter((row) => !incomingRulesetKeys.has(`${row.tvdbId}\u0000${row.topic}`))
            .map((row) => row.id)
        : [];
    const settingKeysToReset =
      mode === "replace" ? diff.settingsReset.filter((key) => isExportableSettingKey(key)) : [];
    const shouldDeleteYoutube =
      mode === "replace" &&
      serializedYoutube === null &&
      configRows.some((row) => row.key === YOUTUBE_REGISTRY_KEY);

    await writeTransaction(
      async (tx) => {
        if (settingKeysToReset.length > 0) {
          await tx.config.deleteMany({
            where: { key: { in: settingKeysToReset } },
          });
        }

        for (const [key, value] of Object.entries(validated.data.settings)) {
          if (value === undefined) continue;
          await tx.config.upsert({
            where: { key },
            create: { key, value },
            update: { value },
          });
        }

        if (rulesetIdsToDelete.length > 0) {
          await tx.generatedRuleset.deleteMany({
            where: { id: { in: rulesetIdsToDelete } },
          });
        }

        for (const ruleset of validated.data.rulesets) {
          await tx.generatedRuleset.upsert({
            where: {
              tvdbId_topic: {
                tvdbId: ruleset.tvdbId,
                topic: ruleset.topic,
              },
            },
            create: {
              topic: ruleset.topic,
              tvdbId: ruleset.tvdbId,
              showName: ruleset.showName,
              germanName: ruleset.germanName,
              matchingStrategy: ruleset.matchingStrategy,
              filters: ruleset.filters,
              episodeRegex: ruleset.episodeRegex,
              seasonRegex: ruleset.seasonRegex,
              titleRegexRules: ruleset.titleRegexRules,
            },
            update: {
              showName: ruleset.showName,
              germanName: ruleset.germanName,
              matchingStrategy: ruleset.matchingStrategy,
              filters: ruleset.filters,
              episodeRegex: ruleset.episodeRegex,
              seasonRegex: ruleset.seasonRegex,
              titleRegexRules: ruleset.titleRegexRules,
            },
          });
        }

        if (serializedYoutube !== null) {
          await tx.config.upsert({
            where: { key: YOUTUBE_REGISTRY_KEY },
            create: { key: YOUTUBE_REGISTRY_KEY, value: serializedYoutube },
            update: { value: serializedYoutube },
          });
        } else if (shouldDeleteYoutube) {
          await tx.config.deleteMany({
            where: { key: YOUTUBE_REGISTRY_KEY },
          });
        }
      },
      { timeout: 30_000 }
    );

    clearSettingsCache();
    clearTTLCache();
    clearMetadataCaches();
    clearSearchSnapshots();
    void warmNotificationSettingsSnapshot();
    if (
      serializedYoutube !== null ||
      shouldDeleteYoutube ||
      validated.data.settings["provider.youtube.enabled"] === "false"
    ) {
      youtubeCatalogueRuntime.controller?.abort();
      clearEnrichmentMemoryState();
    }
    if (validated.data.rulesets.length > 0 || rulesetIdsToDelete.length > 0) {
      try {
        await loadGeneratedRulesets();
      } catch (error) {
        clearRulesetsMemoryCache();
        logger.warn(
          "Settings",
          "Backup committed, but post-commit ruleset reload failed; cache invalidated",
          describeError(error)
        );
      }
    }
    return NextResponse.json({ ok: true, dryRun: false, mode, diff });
  }
);

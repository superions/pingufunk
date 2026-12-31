import { NextRequest, NextResponse } from "next/server";
import { withApiHandler } from "@/lib/api-handler";
import { clearMetadataCaches, clearSearchSnapshots, clearTTLCache } from "@/lib/cache";
import { prisma, writeTransaction } from "@/lib/db";
import { writesEnabled } from "@/lib/write-gate";
import { clearSettingsCache } from "@/lib/settings";
import {
  computeConfigBackupDiff,
  MAX_CONFIG_BACKUP_BYTES,
  parseConfigBackup,
  planRulesetBackupImport,
  type ConfigBackupImportMode,
  type ConfigBackupRuleset,
} from "@/lib/config-backup";
import { describeError, logger } from "@/lib/logger";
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

    const rawMode = request.nextUrl.searchParams.get("mode");
    let mode: ConfigBackupImportMode = "merge";
    if (rawMode !== null && rawMode !== "") {
      if (rawMode !== "merge" && rawMode !== "replace") {
        return NextResponse.json(
          { error: 'Ungültiger Import-Modus (erlaubt: "merge" oder "replace").' },
          { status: 400 }
        );
      }
      mode = rawMode;
    }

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
      !hasValidPersistedYoutubeRegistry(configRows)
    ) {
      return NextResponse.json(
        {
          error:
            'provider.youtube.enabled="true" erfordert eine gültige YouTube-Registry im Backup oder in der Datenbank.',
        },
        { status: 400 }
      );
    }

    const currentRulesets: ConfigBackupRuleset[] = rulesetRows.map((row) => ({
      id: row.id,
      topic: row.topic,
      tvdbId: row.tvdbId,
      showName: row.showName,
      germanName: row.germanName,
      priority: row.priority,
      matchingStrategy: row.matchingStrategy as ConfigBackupRuleset["matchingStrategy"],
      filters: row.filters,
      episodeRegex: row.episodeRegex,
      seasonRegex: row.seasonRegex,
      seasonOffset: row.seasonOffset,
      episodeOffset: row.episodeOffset,
      staticSeason: row.staticSeason,
      seasonMapJson: row.seasonMapJson,
      extractField: row.extractField as ConfigBackupRuleset["extractField"],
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
      {
        mode,
      }
    );

    if (dryRun) {
      return NextResponse.json({ ok: true, dryRun: true, mode, diff });
    }

    await writeTransaction(
      async (tx) => {
        if (mode === "replace") {
          const settingsToDelete = diff.settingsRemoved.map((entry) => entry.key);
          if (settingsToDelete.length > 0) {
            await tx.config.deleteMany({ where: { key: { in: settingsToDelete } } });
          }
          const rulesetIdsToDelete = diff.rulesetsRemoved.map((entry) => entry.id);
          if (rulesetIdsToDelete.length > 0) {
            await tx.generatedRuleset.deleteMany({ where: { id: { in: rulesetIdsToDelete } } });
          }
        }

        for (const [key, value] of Object.entries(validated.data.settings)) {
          if (value === undefined) continue;
          await tx.config.upsert({
            where: { key },
            create: { key, value },
            update: { value },
          });
        }

        const rulesetPlan = planRulesetBackupImport(currentRulesets, validated.data.rulesets);
        for (const step of rulesetPlan) {
          if (step.action === "unchanged") continue;
          const ruleset = step.incoming;
          const payload = {
            topic: ruleset.topic,
            tvdbId: ruleset.tvdbId,
            showName: ruleset.showName,
            germanName: ruleset.germanName,
            priority: ruleset.priority,
            matchingStrategy: ruleset.matchingStrategy,
            filters: ruleset.filters,
            episodeRegex: ruleset.episodeRegex,
            seasonRegex: ruleset.seasonRegex,
            seasonOffset: ruleset.seasonOffset,
            episodeOffset: ruleset.episodeOffset,
            staticSeason: ruleset.staticSeason,
            seasonMapJson: ruleset.seasonMapJson,
            extractField: ruleset.extractField,
            titleRegexRules: ruleset.titleRegexRules,
          };
          if (step.action === "update") {
            await tx.generatedRuleset.update({
              where: { id: step.existingId },
              data: payload,
            });
          } else {
            await tx.generatedRuleset.create({
              data: {
                ...(ruleset.id ? { id: ruleset.id } : {}),
                ...payload,
              },
            });
          }
        }

        if (serializedYoutube !== null) {
          await tx.config.upsert({
            where: { key: YOUTUBE_REGISTRY_KEY },
            create: { key: YOUTUBE_REGISTRY_KEY, value: serializedYoutube },
            update: { value: serializedYoutube },
          });
        }
      },
      { timeout: 30_000 }
    );

    clearSettingsCache();
    clearTTLCache();
    clearMetadataCaches();
    clearSearchSnapshots();
    if (
      serializedYoutube !== null ||
      validated.data.settings["provider.youtube.enabled"] === "false"
    ) {
      youtubeCatalogueRuntime.controller?.abort();
      clearEnrichmentMemoryState();
    }
    if (validated.data.rulesets.length > 0 || diff.rulesetsRemoved.length > 0) {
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

import { NextRequest, NextResponse } from "next/server";
import { clearMetadataCaches, rulesetsCache } from "@/lib/cache";
import { prisma, writeTransaction } from "@/lib/db";
import { checkCsrfOrigin } from "@/lib/csrf-guard";
import { writesEnabled } from "@/lib/write-gate";
import { clearSettingsCache } from "@/lib/settings";
import {
  computeConfigBackupDiff,
  MAX_CONFIG_BACKUP_BYTES,
  parseConfigBackup,
  type ConfigBackupRuleset,
} from "@/lib/config-backup";
import { YOUTUBE_REGISTRY_KEY } from "@/lib/youtube-catalogue";
import { describeError, logger } from "@/lib/logger";
import { loadGeneratedRulesets } from "@/matching/rulesets";

export const dynamic = "force-dynamic";

export async function POST(request: NextRequest): Promise<NextResponse> {
  const csrfBlocked = checkCsrfOrigin(request);
  if (csrfBlocked) return csrfBlocked;

  const dryRunParam = request.nextUrl.searchParams.get("dryRun");
  const dryRun = dryRunParam === "1" || dryRunParam === "true";

  if (!dryRun && !writesEnabled()) {
    return NextResponse.json(
      {
        error:
          "Wartungsmodus aktiv: Schreibvorgänge sind deaktiviert (PINGUFUNK_WRITES_ENABLED=0).",
      },
      { status: 503, headers: { "Cache-Control": "no-store" } }
    );
  }

  let rawText: string;
  try {
    rawText = await request.text();
  } catch {
    return NextResponse.json(
      { error: "Import-Body konnte nicht gelesen werden." },
      { status: 400 }
    );
  }

  if (Buffer.byteLength(rawText, "utf8") > MAX_CONFIG_BACKUP_BYTES) {
    return NextResponse.json(
      { error: "Backup-Datei überschreitet das Limit von 2 MiB." },
      { status: 413 }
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

  try {
    const [configRows, rulesetRows] = await Promise.all([
      prisma.config.findMany({ select: { key: true, value: true } }),
      prisma.generatedRuleset.findMany(),
    ]);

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

    const diff = computeConfigBackupDiff({ configRows, rulesets: currentRulesets }, validated.data);

    if (dryRun) {
      return NextResponse.json(
        { ok: true, dryRun: true, diff },
        { headers: { "Cache-Control": "no-store" } }
      );
    }

    await writeTransaction(async (tx) => {
      for (const [key, value] of Object.entries(validated.data.settings)) {
        if (value === undefined) continue;
        await tx.config.upsert({
          where: { key },
          create: { key, value },
          update: { value },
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

      if (validated.data.youtube !== null) {
        const serialized = JSON.stringify(validated.data.youtube);
        await tx.config.upsert({
          where: { key: YOUTUBE_REGISTRY_KEY },
          create: { key: YOUTUBE_REGISTRY_KEY, value: serialized },
          update: { value: serialized },
        });
      }
    });

    clearSettingsCache();
    if (validated.data.rulesets.length > 0) {
      await loadGeneratedRulesets();
      rulesetsCache.clear();
      clearMetadataCaches();
    }
    return NextResponse.json(
      { ok: true, dryRun: false, diff },
      { headers: { "Cache-Control": "no-store" } }
    );
  } catch (error) {
    logger.error("Settings", "Config import failed", { ...describeError(error) });
    return NextResponse.json(
      { error: "Konfigurations-Import fehlgeschlagen; keine Änderungen wurden übernommen." },
      { status: 500, headers: { "Cache-Control": "no-store" } }
    );
  }
}

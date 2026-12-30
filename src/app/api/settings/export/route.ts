import { NextResponse } from "next/server";
import { withApiHandler } from "@/lib/api-handler";
import { prisma } from "@/lib/db";
import { buildConfigBackupExport, type ConfigBackupRuleset } from "@/lib/config-backup";

export const dynamic = "force-dynamic";

export const GET = withApiHandler(
  { scope: "Settings", errorMessage: "Konfigurations-Export fehlgeschlagen." },
  async () => {
    const [configRows, rulesetRows] = await Promise.all([
      prisma.config.findMany({ select: { key: true, value: true } }),
      prisma.generatedRuleset.findMany(),
    ]);

    const rulesets: ConfigBackupRuleset[] = rulesetRows.map((row) => ({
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

    const payload = buildConfigBackupExport({ configRows, rulesets });
    return new NextResponse(JSON.stringify(payload, null, 2), {
      status: 200,
      headers: {
        "Content-Type": "application/json; charset=utf-8",
        "Content-Disposition": 'attachment; filename="pingufunk-config-v1.json"',
      },
    });
  }
);

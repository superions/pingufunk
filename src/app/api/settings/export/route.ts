import { NextResponse } from "next/server";
import { prisma } from "@/lib/db";
import { buildConfigBackupExport, type ConfigBackupRuleset } from "@/lib/config-backup";
import { describeError, logger } from "@/lib/logger";

export const dynamic = "force-dynamic";

export async function GET(): Promise<NextResponse> {
  try {
    const [configRows, rulesetRows] = await Promise.all([
      prisma.config.findMany({ select: { key: true, value: true } }),
      prisma.generatedRuleset.findMany(),
    ]);

    const rulesets: ConfigBackupRuleset[] = rulesetRows.map((row) => ({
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

    const payload = buildConfigBackupExport({ configRows, rulesets });
    return new NextResponse(JSON.stringify(payload, null, 2), {
      status: 200,
      headers: {
        "Content-Type": "application/json; charset=utf-8",
        "Content-Disposition": 'attachment; filename="pingufunk-config-v1.json"',
        "Cache-Control": "no-store",
      },
    });
  } catch (error) {
    logger.error("Settings", "Config export failed", { ...describeError(error) });
    return NextResponse.json(
      { error: "Konfigurations-Export fehlgeschlagen." },
      { status: 500, headers: { "Cache-Control": "no-store" } }
    );
  }
}

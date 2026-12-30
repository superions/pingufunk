import { NextResponse } from "next/server";
import { withApiHandler } from "@/lib/api-handler";
import { prisma } from "@/lib/db";
import { clearMetadataCaches } from "@/lib/cache";
import { isPrismaErrorCode } from "@/lib/errors";
import { rulesetSaveSchema } from "@/matching/ruleset-eval";
import {
  ensureRulesetsLoaded,
  getBundledRulesets,
  loadGeneratedRulesets,
} from "@/matching/rulesets";

const BUNDLED_ID_PREFIX = "bundled:";

async function refreshRulesetCaches(): Promise<void> {
  await loadGeneratedRulesets();
  clearMetadataCaches();
}

// GET /api/rulesets - Fetch persisted custom rulesets (and optional read-only bundled rulesets)
export const GET = withApiHandler(
  { scope: "Rulesets", errorMessage: "Rulesets konnten nicht geladen werden." },
  async ({ request }) => {
    const includeBundledParam = request?.url
      ? new URL(request.url).searchParams.get("includeBundled")
      : null;
    const includeBundled = includeBundledParam === "1" || includeBundledParam === "true";

    const rows = await prisma.generatedRuleset.findMany({
      orderBy: [{ priority: "asc" }, { updatedAt: "desc" }],
    });
    const userRulesets = rows.map((row) => ({
      ...row,
      source: "user" as const,
      readOnly: false,
    }));

    if (!includeBundled) {
      return NextResponse.json(userRulesets);
    }

    await ensureRulesetsLoaded();
    const bundledRulesets = getBundledRulesets().map((rule) => ({
      id: `${BUNDLED_ID_PREFIX}${rule.id}`,
      topic: rule.topic,
      tvdbId: rule.media?.media_tvdbId ?? rule.mediaId,
      showName: rule.media?.media_name ?? rule.topic,
      germanName: null,
      priority: rule.priority,
      matchingStrategy: rule.matchingStrategy,
      filters: rule.filters,
      episodeRegex: rule.episodeRegex ?? "",
      seasonRegex: rule.seasonRegex ?? "",
      seasonOffset: rule.seasonOffset ?? 0,
      episodeOffset: rule.episodeOffset ?? 0,
      staticSeason: rule.staticSeason ?? null,
      seasonMapJson: JSON.stringify(rule.seasonMap ?? {}),
      extractField: rule.extractField ?? "title",
      titleRegexRules: rule.titleRegexRules,
      createdAt: null,
      updatedAt: null,
      source: "bundled" as const,
      readOnly: true,
    }));

    return NextResponse.json([...userRulesets, ...bundledRulesets]);
  }
);

// POST /api/rulesets - Create or update a ruleset with strict Zod + ReDoS validation
export const POST = withApiHandler(
  {
    scope: "Rulesets",
    csrf: true,
    requireWrites: true,
    bodySchema: rulesetSaveSchema,
    errorMessage: "Ruleset konnte nicht gespeichert werden.",
  },
  async ({ body }) => {
    const {
      id,
      topic,
      tvdbId,
      showName,
      germanName,
      priority,
      matchingStrategy,
      filters,
      episodeRegex,
      seasonRegex,
      seasonOffset,
      episodeOffset,
      staticSeason,
      seasonMap,
      extractField,
      titleRegexRules,
    } = body;

    if (id?.startsWith(BUNDLED_ID_PREFIX)) {
      return NextResponse.json(
        { error: "Gebündelte Rulesets sind schreibgeschützt." },
        { status: 403 }
      );
    }

    const data = {
      topic,
      tvdbId,
      showName,
      germanName,
      priority,
      matchingStrategy,
      filters: JSON.stringify(filters),
      episodeRegex,
      seasonRegex,
      seasonOffset,
      episodeOffset,
      staticSeason,
      seasonMapJson: JSON.stringify(seasonMap),
      extractField,
      titleRegexRules: JSON.stringify(titleRegexRules),
    };

    try {
      const ruleset = id
        ? await prisma.generatedRuleset.update({ where: { id }, data })
        : await prisma.generatedRuleset.create({ data });

      await refreshRulesetCaches();
      return NextResponse.json(
        { ...ruleset, source: "user" as const, readOnly: false },
        { status: id ? 200 : 201 }
      );
    } catch (error) {
      if (isPrismaErrorCode(error, "P2025")) {
        return NextResponse.json({ error: "Ruleset nicht gefunden." }, { status: 404 });
      }
      throw error;
    }
  }
);

// DELETE /api/rulesets - Delete a ruleset by ID
export const DELETE = withApiHandler(
  {
    scope: "Rulesets",
    csrf: true,
    requireWrites: true,
    errorMessage: "Ruleset konnte nicht gelöscht werden.",
  },
  async ({ request }) => {
    const { searchParams } = new URL(request.url);
    const id = searchParams.get("id")?.trim();

    if (!id) {
      return NextResponse.json({ error: "Parameter 'id' erforderlich." }, { status: 400 });
    }
    if (id.startsWith(BUNDLED_ID_PREFIX)) {
      return NextResponse.json(
        { error: "Gebündelte Rulesets sind schreibgeschützt." },
        { status: 403 }
      );
    }

    try {
      await prisma.generatedRuleset.delete({ where: { id } });
      await refreshRulesetCaches();
      return NextResponse.json({ success: true });
    } catch (error) {
      if (isPrismaErrorCode(error, "P2025")) {
        return NextResponse.json({ error: "Ruleset nicht gefunden." }, { status: 404 });
      }
      throw error;
    }
  }
);

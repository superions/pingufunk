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
  resolveRulesetTvdbId,
} from "@/matching/rulesets";

async function refreshRulesetCaches(): Promise<void> {
  await loadGeneratedRulesets();
  clearMetadataCaches();
}

// GET /api/rulesets - Fetch custom rulesets (or { custom, bundled } when ?includeBundled=1)
export const GET = withApiHandler(
  { scope: "Rulesets", errorMessage: "Rulesets konnten nicht geladen werden." },
  async ({ request }) => {
    const includeBundled = request?.nextUrl?.searchParams.get("includeBundled") === "1";
    const rulesets = await prisma.generatedRuleset.findMany({
      orderBy: { updatedAt: "desc" },
    });
    if (!includeBundled) {
      return NextResponse.json(rulesets);
    }
    await ensureRulesetsLoaded();
    const bundled = getBundledRulesets().map((rs) => ({
      id: rs.id,
      topic: rs.topic,
      tvdbId: resolveRulesetTvdbId(rs),
      showName: rs.media?.media_name ?? rs.topic,
      matchingStrategy: rs.matchingStrategy,
      priority: rs.priority,
      filters: rs.filters,
      episodeRegex: rs.episodeRegex ?? "",
      seasonRegex: rs.seasonRegex ?? "",
      titleRegexRules: rs.titleRegexRules,
    }));
    return NextResponse.json({ custom: rulesets, bundled });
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
      matchingStrategy,
      filters,
      episodeRegex,
      seasonRegex,
      titleRegexRules,
    } = body;

    const data = {
      topic,
      tvdbId,
      showName,
      germanName,
      matchingStrategy,
      filters: JSON.stringify(filters),
      episodeRegex,
      seasonRegex,
      titleRegexRules: JSON.stringify(titleRegexRules),
    };

    try {
      const ruleset = id
        ? await prisma.generatedRuleset.update({ where: { id }, data })
        : await prisma.generatedRuleset.create({ data });

      await refreshRulesetCaches();
      return NextResponse.json(ruleset, { status: id ? 200 : 201 });
    } catch (error) {
      if (isPrismaErrorCode(error, "P2002")) {
        return NextResponse.json(
          { error: `Für TVDB ${tvdbId} und Topic "${topic}" existiert bereits ein Ruleset.` },
          { status: 409 }
        );
      }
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

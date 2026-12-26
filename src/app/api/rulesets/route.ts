import { NextResponse } from "next/server";
import { withApiHandler } from "@/lib/api-handler";
import { prisma } from "@/lib/db";
import { clearMetadataCaches, rulesetsCache } from "@/lib/cache";
import { isPrismaErrorCode } from "@/lib/errors";
import { rulesetSaveSchema } from "@/matching/ruleset-eval";
import { loadGeneratedRulesets } from "@/matching/rulesets";

async function refreshRulesetCaches(): Promise<void> {
  await loadGeneratedRulesets();
  rulesetsCache.clear();
  clearMetadataCaches();
}

// GET /api/rulesets - Fetch all persisted custom/generated rulesets
export const GET = withApiHandler(
  { scope: "Rulesets", errorMessage: "Failed to fetch rulesets" },
  async () => {
    const rulesets = await prisma.generatedRuleset.findMany({
      orderBy: { updatedAt: "desc" },
    });
    return NextResponse.json(rulesets);
  }
);

// POST /api/rulesets - Create or update a ruleset with strict Zod + ReDoS validation
export const POST = withApiHandler(
  {
    scope: "Rulesets",
    csrf: true,
    requireWrites: true,
    bodySchema: rulesetSaveSchema,
    maintenanceMessage: "Maintenance: writes disabled",
    errorMessage: "Failed to save ruleset",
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
    maintenanceMessage: "Maintenance: writes disabled",
    errorMessage: "Failed to delete ruleset",
  },
  async ({ request }) => {
    const { searchParams } = new URL(request.url);
    const id = searchParams.get("id")?.trim();

    if (!id) {
      return NextResponse.json({ error: "ID parameter required" }, { status: 400 });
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

import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/db";
import { clearMetadataCaches, rulesetsCache } from "@/lib/cache";
import { checkCsrfOrigin } from "@/lib/csrf-guard";
import { describeError, logger } from "@/lib/logger";
import { writesEnabled } from "@/lib/write-gate";
import { rulesetSaveSchema } from "@/matching/ruleset-eval";
import { loadGeneratedRulesets } from "@/matching/rulesets";

function prismaErrorCode(error: unknown): string | null {
  if (!error || typeof error !== "object") return null;
  const code = Reflect.get(error, "code");
  return typeof code === "string" ? code : null;
}

async function refreshRulesetCaches(): Promise<void> {
  await loadGeneratedRulesets();
  rulesetsCache.clear();
  clearMetadataCaches();
}

// GET /api/rulesets - Fetch all persisted custom/generated rulesets
export async function GET() {
  try {
    const rulesets = await prisma.generatedRuleset.findMany({
      orderBy: { updatedAt: "desc" },
    });
    return NextResponse.json(rulesets, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    logger.warn("Rulesets", "Failed to fetch rulesets", { ...describeError(error) });
    return NextResponse.json({ error: "Failed to fetch rulesets" }, { status: 500 });
  }
}

// POST /api/rulesets - Create or update a ruleset with strict Zod + ReDoS validation
export async function POST(request: NextRequest) {
  const csrfBlocked = checkCsrfOrigin(request);
  if (csrfBlocked) return csrfBlocked;
  if (!writesEnabled()) {
    return NextResponse.json({ error: "Maintenance: writes disabled" }, { status: 503 });
  }

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "Ungültiger JSON-Body." }, { status: 400 });
  }

  const parsed = rulesetSaveSchema.safeParse(body);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const pathLabel = issue?.path.length ? `${issue.path.join(".")}: ` : "";
    return NextResponse.json(
      { error: `${pathLabel}${issue?.message ?? "Ungültiges Ruleset."}` },
      { status: 400 }
    );
  }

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
  } = parsed.data;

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
    return NextResponse.json(ruleset, {
      status: id ? 200 : 201,
      headers: { "Cache-Control": "no-store" },
    });
  } catch (error) {
    const code = prismaErrorCode(error);
    if (code === "P2002") {
      return NextResponse.json(
        { error: `Für TVDB ${tvdbId} und Topic "${topic}" existiert bereits ein Ruleset.` },
        { status: 409 }
      );
    }
    if (code === "P2025") {
      return NextResponse.json({ error: "Ruleset nicht gefunden." }, { status: 404 });
    }
    logger.warn("Rulesets", "Failed to save ruleset", { ...describeError(error) });
    return NextResponse.json({ error: "Failed to save ruleset" }, { status: 500 });
  }
}

// DELETE /api/rulesets - Delete a ruleset by ID
export async function DELETE(request: NextRequest) {
  const csrfBlocked = checkCsrfOrigin(request);
  if (csrfBlocked) return csrfBlocked;
  if (!writesEnabled()) {
    return NextResponse.json({ error: "Maintenance: writes disabled" }, { status: 503 });
  }
  const { searchParams } = new URL(request.url);
  const id = searchParams.get("id")?.trim();

  if (!id) {
    return NextResponse.json({ error: "ID parameter required" }, { status: 400 });
  }

  try {
    await prisma.generatedRuleset.delete({ where: { id } });
    await refreshRulesetCaches();
    return NextResponse.json({ success: true }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    if (prismaErrorCode(error) === "P2025") {
      return NextResponse.json({ error: "Ruleset nicht gefunden." }, { status: 404 });
    }
    logger.warn("Rulesets", "Failed to delete ruleset", { ...describeError(error) });
    return NextResponse.json({ error: "Failed to delete ruleset" }, { status: 500 });
  }
}

import { NextRequest, NextResponse } from "next/server";
import { getCatalogueStore } from "@/catalogue/store";
import { catalogueEntryToApiItem } from "@/catalogue/types";
import { checkCsrfOrigin } from "@/lib/csrf-guard";
import { describeError, logger } from "@/lib/logger";
import { evaluateRulesetDraftAgainstItem, rulesetTestSchema } from "@/matching/ruleset-eval";

const MAX_DRY_RUN_CANDIDATES = 25;

/**
 * Zero-write ruleset dry-run against up to 25 local CatalogueStore entries.
 * Protected by CSRF guard and src/proxy.ts auth; runs cleanly even in maintenance mode.
 */
export async function POST(request: NextRequest) {
  const csrfBlocked = checkCsrfOrigin(request);
  if (csrfBlocked) return csrfBlocked;

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "Ungültiger JSON-Body." }, { status: 400 });
  }

  const parsed = rulesetTestSchema.safeParse(body);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const pathLabel = issue?.path.length ? `${issue.path.join(".")}: ` : "";
    return NextResponse.json(
      { error: `${pathLabel}${issue?.message ?? "Ungültiger Ruleset-Entwurf."}` },
      { status: 400 }
    );
  }

  try {
    const draft = parsed.data;
    const entries = await getCatalogueStore().search({
      queries: [{ fields: ["topic"], query: draft.topic }],
      limit: MAX_DRY_RUN_CANDIDATES,
      sortBy: "broadcastAt",
      sortOrder: "desc",
    });

    const candidates = entries.map((entry) =>
      evaluateRulesetDraftAgainstItem(catalogueEntryToApiItem(entry), draft)
    );
    const matchedCount = candidates.filter((c) => c.matched).length;

    return NextResponse.json(
      {
        topic: draft.topic,
        totalEvaluated: candidates.length,
        matchedCount,
        rejectedCount: candidates.length - matchedCount,
        candidates,
      },
      { headers: { "Cache-Control": "no-store" } }
    );
  } catch (error) {
    logger.warn("Rulesets", "Dry-run evaluation failed", { ...describeError(error) });
    return NextResponse.json(
      { error: "Katalog-Test konnte nicht ausgeführt werden." },
      { status: 500 }
    );
  }
}

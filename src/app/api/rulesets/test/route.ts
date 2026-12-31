import { NextResponse } from "next/server";
import { withApiHandler } from "@/lib/api-handler";
import { getCatalogueStore } from "@/catalogue/store";
import { catalogueEntryToApiItem } from "@/catalogue/types";
import { evaluateRulesetDraftAgainstItem, rulesetTestSchema } from "@/matching/ruleset-eval";

const MAX_DRY_RUN_CANDIDATES = 25;

/**
 * Zero-write ruleset dry-run against up to 25 local CatalogueStore entries.
 * Protected by CSRF guard and src/proxy.ts auth; runs cleanly even in maintenance mode.
 */
export const POST = withApiHandler(
  {
    scope: "Rulesets",
    csrf: true,
    bodySchema: rulesetTestSchema,
    errorMessage: "Katalog-Test konnte nicht ausgeführt werden.",
  },
  async ({ body: draft }) => {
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

    return NextResponse.json({
      topic: draft.topic,
      totalEvaluated: candidates.length,
      matchedCount,
      rejectedCount: candidates.length - matchedCount,
      candidates,
    });
  }
);

import { NextResponse } from "next/server";
import { withApiHandler } from "@/lib/api-handler";
import { HttpRequestBudget } from "@/lib/fetch-retry";
import { describeError, logger } from "@/lib/logger";
import { getCatalogueStore } from "@/catalogue/store";
import { catalogueEntryToApiItem } from "@/catalogue/types";
import { resolveSeries } from "@/metadata";
import { evaluateRulesetDraftBatch } from "@/matching/ruleset-dry-run";
import { rulesetTestSchema } from "@/matching/ruleset-eval";
import type { TvdbData } from "@/types";

const MAX_DRY_RUN_CANDIDATES = 25;

/**
 * Ruleset dry-run against up to 25 local CatalogueStore entries.
 * When `tvdbId` is provided, resolves target episodes against `resolveSeries` + the Stage-3
 * runtime guard (fail-soft to syntax extraction if external metadata is unavailable).
 * Protected by CSRF guard and src/proxy.ts auth; runs cleanly even in maintenance mode.
 */
export const POST = withApiHandler(
  {
    scope: "Rulesets",
    csrf: true,
    requireWrites: false,
    bodySchema: rulesetTestSchema,
    errorMessage: "Katalog-Test konnte nicht ausgeführt werden.",
  },
  async ({ body: draft }) => {
    const [entries, show] = await Promise.all([
      getCatalogueStore().search({
        queries: [{ fields: ["topic"], query: draft.topic }],
        limit: MAX_DRY_RUN_CANDIDATES,
        sortBy: "broadcastAt",
        sortOrder: "desc",
      }),
      (async (): Promise<TvdbData | null> => {
        if (!draft.tvdbId) return null;
        try {
          const budget = new HttpRequestBudget(6, 10_000);
          return await resolveSeries({ tvdbId: draft.tvdbId }, budget);
        } catch (error) {
          logger.warn(
            "Rulesets",
            "Series resolution unavailable during dry-run; falling back to extraction-only preview",
            describeError(error)
          );
          return null;
        }
      })(),
    ]);

    const items = entries.map(catalogueEntryToApiItem);
    const evaluation = await evaluateRulesetDraftBatch(items, draft, show);

    return NextResponse.json({
      topic: draft.topic,
      ...evaluation,
    });
  }
);

import { NextResponse } from "next/server";
import { z } from "zod";
import { withApiHandler } from "@/lib/api-handler";
import { explainMatch, type MatchExplainEnqueueCandidate } from "@/matching/explain";
import { createUiNzbDownloads, uiNzbFingerprints } from "@/protocol/ui-nzb";
import type { ApiResultItem, UiNzbDownloads } from "@/types";

export const dynamic = "force-dynamic";

const matchExplainSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("series"),
    tvdbId: z.number().int().positive(),
    // Year-based series (e.g. Tatort S2026E28) use 4-digit seasons.
    season: z.number().int().min(0).max(2999).optional(),
    episode: z.number().int().min(0).max(9999).optional(),
  }),
  z.object({
    kind: z.literal("movie"),
    tmdbId: z.number().int().positive(),
  }),
]);

function buildExplainEnqueueCandidate(
  item: ApiResultItem,
  releaseTitle: string,
  category: string
): MatchExplainEnqueueCandidate | null {
  const nzbDownloads = createUiNzbDownloads(item);
  const fingerprints = uiNzbFingerprints(nzbDownloads);
  const keys = Object.keys(nzbDownloads) as Array<keyof UiNzbDownloads>;
  for (const key of keys) {
    const nzb = nzbDownloads[key];
    const fingerprint = fingerprints[key];
    if (nzb && fingerprint) {
      return {
        nzb,
        fingerprint,
        quality: String(key),
        title: releaseTitle || item.title,
        category,
      };
    }
  }
  return null;
}

/**
 * Strictly zero-write, zero-grab dry-run endpoint for explaining matching decisions.
 * Intentionally works even when `PINGUFUNK_WRITES_ENABLED=0`.
 */
export const POST = withApiHandler(
  {
    scope: "Diagnostics",
    csrf: true,
    bodySchema: matchExplainSchema,
    invalidBodyMessage: "Ungültiger JSON-Body",
    errorMessage: "Match-Diagnose konnte nicht ausgeführt werden.",
  },
  async ({ body }) => {
    const category = body.kind === "series" ? "sonarr" : "radarr";
    const result = await explainMatch(body, {
      buildEnqueue: (item, releaseTitle) =>
        buildExplainEnqueueCandidate(item, releaseTitle, category),
    });
    return NextResponse.json(result);
  }
);

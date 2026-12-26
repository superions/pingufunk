import { NextResponse } from "next/server";
import { z } from "zod";
import { withApiHandler } from "@/lib/api-handler";
import { explainMatch } from "@/matching/explain";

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
    const result = await explainMatch(body);
    return NextResponse.json(result);
  }
);

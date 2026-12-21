import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { checkCsrfOrigin } from "@/lib/csrf-guard";
import { explainMatch } from "@/matching/explain";
import { describeError, logger } from "@/lib/logger";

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
export async function POST(request: NextRequest): Promise<NextResponse> {
  const csrfBlocked = checkCsrfOrigin(request);
  if (csrfBlocked) return csrfBlocked;

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "Ungültiger JSON-Body" }, { status: 400 });
  }

  const parsed = matchExplainSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json(
      { error: parsed.error.issues[0]?.message || "Ungültige Match-Diagnose-Anfrage" },
      { status: 400 }
    );
  }

  try {
    const result = await explainMatch(parsed.data);
    return NextResponse.json(result, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    logger.warn("Diagnostics", "Match explain failed", { ...describeError(error) });
    return NextResponse.json(
      { error: "Match-Diagnose konnte nicht ausgeführt werden." },
      { status: 500, headers: { "Cache-Control": "no-store" } }
    );
  }
}

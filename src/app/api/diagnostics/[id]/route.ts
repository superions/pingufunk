import { NextResponse } from "next/server";
import { withApiHandler } from "@/lib/api-handler";
import { readDecisionReport } from "@/lib/decision-diagnostics-runtime";

export const dynamic = "force-dynamic";

const UUID_RE = /^[a-f\d]{8}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{12}$/i;

/**
 * Retrieve a bounded, redacted categorical decision report by its correlation UUID.
 * Protected by `src/proxy.ts` Web-UI authentication when configured; never exposes search terms or URLs.
 */
export const GET = withApiHandler<{ params: Promise<{ id: string }> }>(
  {
    scope: "Diagnostics",
    errorMessage: "Decision report unavailable",
    errorStatus: 503,
  },
  async ({ request, context }) => {
    const { id } = await context.params;
    if (!UUID_RE.test(id) || [...request.nextUrl.searchParams].length > 0) {
      return NextResponse.json(
        { error: "Invalid decision report request" },
        { status: 400, headers: { "Cache-Control": "no-store" } }
      );
    }
    const report = readDecisionReport(id.toLowerCase());
    if (!report) {
      return NextResponse.json(
        { error: "Decision report not found or expired" },
        { status: 404, headers: { "Cache-Control": "no-store" } }
      );
    }
    return NextResponse.json(report, {
      status: 200,
      headers: { "Cache-Control": "no-store" },
    });
  }
);

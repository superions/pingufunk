import { NextResponse } from "next/server";
import { withApiHandler } from "@/lib/api-handler";
import { getJobDiagnosis } from "@/downloads/job-diagnostics";

/** Same read boundary as existing history, not authentication by UUID or route name. */
export const GET = withApiHandler<{ params: Promise<{ id: string }> }>(
  {
    scope: "JobDiagnostics",
    errorMessage: "Diagnose derzeit nicht verfügbar.",
    errorStatus: 503,
  },
  async ({ request, context }) => {
    const { id } = await context.params;
    if (
      !/^[a-f\d]{8}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{12}$/i.test(id) ||
      [...request.nextUrl.searchParams].length
    ) {
      return NextResponse.json({ error: "Ungültige Diagnose-Anfrage." }, { status: 400 });
    }
    const report = await getJobDiagnosis(id);
    return report
      ? NextResponse.json(report)
      : NextResponse.json({ error: "Auftrag nicht gefunden." }, { status: 404 });
  }
);

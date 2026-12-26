import { NextResponse } from "next/server";
import { withApiHandler } from "@/lib/api-handler";
import { getJobDiagnosis } from "@/downloads/job-diagnostics";

/** Same read boundary as existing history, not authentication by UUID or route name. */
export const GET = withApiHandler<{ params: Promise<{ id: string }> }>(
  {
    scope: "JobDiagnostics",
    errorMessage: "Diagnosis unavailable",
    errorStatus: 503,
  },
  async ({ request, context }) => {
    const { id } = await context.params;
    if (
      !/^[a-f\d]{8}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{12}$/i.test(id) ||
      [...request.nextUrl.searchParams].length
    ) {
      return NextResponse.json({ error: "Invalid diagnosis request" }, { status: 400 });
    }
    const report = await getJobDiagnosis(id);
    return report
      ? NextResponse.json(report)
      : NextResponse.json({ error: "Job unavailable" }, { status: 404 });
  }
);

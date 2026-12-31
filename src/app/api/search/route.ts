import { NextResponse } from "next/server";
import { withApiHandler } from "@/lib/api-handler";
import { recordDecision, withDecisionDiagnostics } from "@/lib/decision-diagnostics-runtime";
import { describeError, logger } from "@/lib/logger";
import { writesEnabled } from "@/lib/write-gate";
import { executeUiSearch, parseUiSearchParams } from "@/orchestration/ui-search";
import { createUiNzbDownloads, uiNzbFingerprints } from "@/protocol/ui-nzb";
import type { ApiResultItem } from "@/types";

function buildUiNzbPayload(item: ApiResultItem) {
  const nzbDownloads = createUiNzbDownloads(item);
  return { nzbDownloads, nzbFingerprints: uiNzbFingerprints(nzbDownloads) };
}

export const GET = withApiHandler({ scope: "Search" }, async ({ request }) => {
  const { result, report } = await withDecisionDiagnostics(async () => {
    const parsed = parseUiSearchParams(request.nextUrl.searchParams);
    if (!parsed.ok) {
      recordDecision("request", "request_invalid", "conflicting");
      return {
        status: parsed.status,
        body: { results: [], channels: [], error: parsed.error },
      };
    }
    try {
      return await executeUiSearch(parsed.params, buildUiNzbPayload);
    } catch (error) {
      logger.warn("Search", "UI search failed", describeError(error));
      recordDecision("request", "request_failed", "unavailable");
      return {
        status: 503,
        body: { results: [], error: "Suche derzeit nicht verfügbar." },
      };
    }
  });

  // Same operation/read boundary, never a lookup of another caller's report.
  return NextResponse.json(
    { ...result.body, writesEnabled: writesEnabled(), diagnostics: report },
    {
      status: result.status,
      headers: { "X-Pingufunk-Diagnostic-Id": report.correlationId },
    }
  );
});

import { performance } from "node:perf_hooks";
import { NextRequest, NextResponse } from "next/server";
import "@/inventory/arr-metadata-bridge";
import {
  buildDetailsRss,
  formatSearchDecisionDetail,
  getCapabilitiesXml,
  newznabErrorResponse,
  parseNewznabBaseParams,
  parseNewznabCategoryIds,
  parsePaginationParameter,
  summarizeSearchTarget,
} from "@/protocol/newznab";
import {
  decodeReleaseFromSearchParams,
  generateFakeNzb,
  nzbAttachmentFilename,
} from "@/protocol/nzb-release";
import { verifyApiKey } from "@/lib/api-key-auth";
import { CredentialConfigurationError } from "@/lib/credential-settings";
import { withIndexerApiKey, withIndexerUrl, withReleaseSigningKey } from "@/lib/indexer-url";
import { getReleaseSigningKey } from "@/lib/release-signing-key";
import { withSettingsSnapshot } from "@/lib/settings";
import {
  recordDecision,
  snapshotCurrentDecisions,
  withDecisionDiagnostics,
} from "@/lib/decision-diagnostics-runtime";
import { describeError, logger } from "@/lib/logger";
import { observeHttpRequest } from "@/lib/metrics";
import { recordActivity } from "@/lib/activity-log";
import { handleNewznabSearch, xmlResponse } from "./search-handlers";

export async function GET(request: NextRequest) {
  const startedAt = performance.now();
  const action = request.nextUrl.searchParams.get("t") ?? "unknown";
  const { result, report } = await withDecisionDiagnostics(() => handleIndexerRequest(request));
  result.headers.set("X-Pingufunk-Diagnostic-Id", report.correlationId);
  observeHttpRequest({
    surface: "newznab",
    action,
    status: result.status,
    durationMs: performance.now() - startedAt,
  });
  return result;
}

async function handleIndexerRequest(request: NextRequest) {
  try {
    return await withIndexerUrl(request.url, () => handleGet(request));
  } catch (error) {
    logger.error("Newznab", "Indexer configuration failed", {
      ...describeError(error),
    });
    recordDecision("request", "request_failed", "unavailable");
    const detail = formatSearchDecisionDetail(snapshotCurrentDecisions());
    recordActivity({
      category: "error",
      type: "newznab",
      target: summarizeSearchTarget(request.nextUrl.searchParams),
      outcome: "error",
      errorCode: describeError(error).errorName,
      ...(detail ? { detail } : {}),
    });
    return newznabErrorResponse(900, "Indexer configuration unavailable", 503);
  }
}

async function handleGet(request: NextRequest) {
  const searchParams = request.nextUrl.searchParams;
  const baseParams = parseNewznabBaseParams(searchParams);
  if (!baseParams.ok) {
    return newznabErrorResponse(201, baseParams.error, 200);
  }
  const t = baseParams.action;

  // Handle capabilities request (publicly readable per Newznab spec)
  if (t === "caps") {
    return xmlResponse(getCapabilitiesXml());
  }

  // Optional secret API-key guard; misconfigured credentials fail closed with HTTP 503 <error code="900"/>.
  const auth = await verifyApiKey(request);
  if (!auth.ok) {
    return auth.reason === "misconfigured"
      ? newznabErrorResponse(900, "API key configuration unavailable", 503)
      : newznabErrorResponse(100, "Incorrect user credentials", 200);
  }

  if (t === "music" || t === "book") {
    return newznabErrorResponse(203, "Function not available", 200);
  }

  // Resolve HMAC signing key for stateless v2 release tokens (fail closed on misconfigured secret).
  let signingKey: Buffer;
  try {
    signingKey = await getReleaseSigningKey();
  } catch (error) {
    if (error instanceof CredentialConfigurationError) {
      return newznabErrorResponse(900, "Release token configuration unavailable", 503);
    }
    throw error;
  }

  // Stateless signed NZB download (`t=get&id=<token>`) and single-item details (`t=details&id=<token>`).
  if (t === "get" || t === "details") {
    const decoded = decodeReleaseFromSearchParams(searchParams, signingKey);
    if (!decoded.ok) {
      return decoded.reason === "missing"
        ? newznabErrorResponse(200, "Missing parameter", 200)
        : newznabErrorResponse(300, "No such item", 200);
    }
    const { release } = decoded;
    if (t === "details") {
      const id = searchParams.get("id")?.trim() || searchParams.get("token")?.trim() || "details";
      const xml = withIndexerApiKey(auth.queryApiKey, () =>
        buildDetailsRss(release, id, signingKey)
      );
      return xmlResponse(xml, "no-store");
    }
    if (release.mediaExpectations?.programmeBinding) {
      try {
        const { validateReleaseSource } = await import("@/downloads/source-enqueue");
        await validateReleaseSource(release.url, release.mediaExpectations);
      } catch {
        return newznabErrorResponse(
          300,
          "Source binding changed; search and verify the source again",
          200
        );
      }
    }
    const nzbContent = generateFakeNzb(release);
    return new NextResponse(nzbContent, {
      status: 200,
      headers: {
        "Content-Type": "application/x-nzb",
        "Content-Disposition": `attachment; filename="${nzbAttachmentFilename()}"`,
        "Cache-Control": "no-store",
      },
    });
  }

  if (t !== "tvsearch" && t !== "movie" && t !== "search") {
    return newznabErrorResponse(202, "No such function", 200);
  }

  const limit = parsePaginationParameter(searchParams, "limit", 100, 1, 5000);
  const offset = parsePaginationParameter(searchParams, "offset", 0, 0, 2_147_483_647);
  if (limit === null || offset === null) {
    return newznabErrorResponse(201, "Invalid search pagination", 200);
  }

  const categoryIds = parseNewznabCategoryIds(searchParams.get("cat"));
  return withReleaseSigningKey(signingKey, () =>
    withIndexerApiKey(auth.queryApiKey, () =>
      withSettingsSnapshot(() => handleNewznabSearch(request, limit, offset, categoryIds))
    )
  );
}

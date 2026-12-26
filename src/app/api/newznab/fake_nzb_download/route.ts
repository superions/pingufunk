import { NextRequest, NextResponse } from "next/server";
import { verifyApiKey } from "@/lib/api-key-auth";
import {
  decodeReleaseFromSearchParams,
  generateFakeNzb,
  nzbAttachmentFilename,
} from "@/protocol/nzb-release";
import { newznabErrorResponse } from "@/protocol/newznab";

/**
 * Backward-compatible NZB download endpoint supporting both compact `?token=` / `?id=`
 * and legacy `?encodedUrl=...&encodedTitle=...&encodedExpectations=...` URLs.
 */
export async function GET(request: NextRequest) {
  const auth = await verifyApiKey(request);
  if (!auth.ok) {
    return auth.reason === "misconfigured"
      ? newznabErrorResponse(900, "API key configuration unavailable", 503)
      : newznabErrorResponse(100, "Incorrect user credentials", 200);
  }

  const decoded = decodeReleaseFromSearchParams(request.nextUrl.searchParams);
  if (!decoded.ok) {
    return decoded.reason === "missing"
      ? newznabErrorResponse(200, "Missing parameter", 200)
      : newznabErrorResponse(300, "No such item", 200);
  }

  const { release } = decoded;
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
  const fileName = nzbAttachmentFilename();

  return new NextResponse(nzbContent, {
    status: 200,
    headers: {
      "Content-Type": "application/x-nzb",
      "Content-Disposition": `attachment; filename="${fileName}"`,
      "Cache-Control": "no-store",
    },
  });
}

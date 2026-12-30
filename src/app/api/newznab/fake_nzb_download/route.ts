import { NextRequest, NextResponse } from "next/server";
import { verifyApiKey } from "@/lib/api-key-auth";
import { CredentialConfigurationError } from "@/lib/credential-settings";
import { getReleaseSigningKey } from "@/lib/release-signing-key";
import {
  decodeReleaseFromSearchParams,
  generateFakeNzb,
  nzbAttachmentFilename,
} from "@/protocol/nzb-release";
import { newznabErrorResponse } from "@/protocol/newznab";

/**
 * Backward-compatible NZB download endpoint accepting HMAC-signed `?id=` / `?token=`
 * release tokens (unsigned legacy `encodedUrl` query parameters are rejected fail-closed).
 */
export async function GET(request: NextRequest) {
  const auth = await verifyApiKey(request);
  if (!auth.ok) {
    return auth.reason === "misconfigured"
      ? newznabErrorResponse(900, "API key configuration unavailable", 503)
      : newznabErrorResponse(100, "Incorrect user credentials", 200);
  }

  let signingKey: Buffer;
  try {
    signingKey = await getReleaseSigningKey();
  } catch (error) {
    if (error instanceof CredentialConfigurationError) {
      return newznabErrorResponse(900, "Release token configuration unavailable", 503);
    }
    throw error;
  }

  const decoded = decodeReleaseFromSearchParams(request.nextUrl.searchParams, signingKey);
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

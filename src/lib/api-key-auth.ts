import { createHash, timingSafeEqual } from "node:crypto";
import type { NextRequest } from "next/server";
import { CredentialConfigurationError, credentialOverride } from "./credential-settings";
import { registerRuntimeSecret } from "./logger";
import { getCredentialSetting } from "./settings";

export type ApiKeyCheckResult =
  | { ok: true; configured: boolean; queryApiKey?: string }
  | { ok: false; reason: "unauthorized" | "misconfigured" };

function constantTimeEquals(left: string, right: string): boolean {
  const leftDigest = createHash("sha256").update(left, "utf8").digest();
  const rightDigest = createHash("sha256").update(right, "utf8").digest();
  return timingSafeEqual(leftDigest, rightDigest);
}

/**
 * Shared optional API-key guard for Newznab and SABnzbd endpoints.
 * - Unconfigured (`PINGUFUNK_API_KEY` / `PINGUFUNK_API_KEY_FILE` / `api.pingufunk.key` unset):
 *   open for full backward compatibility.
 * - Misconfigured secret file/env (`CredentialConfigurationError`): fails closed (`misconfigured`),
 *   never silently downgrades to open access.
 * - Configured: accepts query `apikey`, optional form `apikey`, or `X-Api-Key` header via
 *   constant-time comparison without ever logging the secret.
 */
export async function verifyApiKey(
  request: NextRequest,
  options?: { formApiKey?: string | null }
): Promise<ApiKeyCheckResult> {
  let expected: string | null;
  try {
    // External env/secret-file override takes strict precedence and fails closed on misconfiguration.
    const override = await credentialOverride("api.pingufunk.key");
    expected = override.configured
      ? override.value
      : await getCredentialSetting("api.pingufunk.key");
  } catch (error) {
    if (error instanceof CredentialConfigurationError) {
      return { ok: false, reason: "misconfigured" };
    }
    // Propagate transient DB/runtime failures so callers fail closed with their native outage contract
    // (HTTP 500 on SAB queue reads, HTTP 503 <error code="900"/> on Newznab).
    throw error;
  }

  const trimmedExpected = expected?.trim() ?? "";
  if (!trimmedExpected) {
    return { ok: true, configured: false };
  }
  registerRuntimeSecret(trimmedExpected);

  const queryKeys = request.nextUrl.searchParams.getAll("apikey");
  if (queryKeys.length > 1) {
    return { ok: false, reason: "unauthorized" };
  }

  const queryKey = queryKeys[0]?.trim() || null;
  const candidates = [
    request.headers.get("x-api-key")?.trim() || null,
    queryKey,
    options?.formApiKey?.trim() || null,
  ].filter((value): value is string => value !== null && value.length > 0);

  if (candidates.length === 0) {
    return { ok: false, reason: "unauthorized" };
  }

  // Every supplied credential channel must agree with the configured key (fail-closed on conflict).
  if (candidates.every((candidate) => constantTimeEquals(candidate, trimmedExpected))) {
    return queryKey
      ? { ok: true, configured: true, queryApiKey: queryKey }
      : { ok: true, configured: true };
  }
  return { ok: false, reason: "unauthorized" };
}

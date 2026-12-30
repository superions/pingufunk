import { createHash } from "node:crypto";
import { readBoundedProviderJson } from "@/lib/bounded-provider-json";
import { registerCacheClearHook } from "@/lib/cache";
import { fetchWithRetry, requestDeadline, type RetryOptions } from "@/lib/fetch-retry";
import { describeError, logger } from "@/lib/logger";
import { createProcessSingleton } from "@/lib/process-singleton";
import { getCredentialSetting } from "@/lib/settings";

const SRF_API_BASE_URL = "https://api.srgssr.ch";
export const SRF_VIDEO_API_BASE_URL = `${SRF_API_BASE_URL}/videometadata/v2`;
const TOKEN_EXPIRY_BUFFER_MS = 60_000;

export type SrfRequestOptions = RetryOptions & { signal?: AbortSignal };

interface SrfAuthCacheState {
  cachedToken: { token: string; expiresAt: number; credentialHash: string } | null;
  cachedStatus: {
    credentialHash: string;
    expiresAt: number;
    result: { configured: boolean; working: boolean; error?: string };
  } | null;
}

const srfAuthState = createProcessSingleton<SrfAuthCacheState>("sources.srfToken", () => ({
  cachedToken: null,
  cachedStatus: null,
}));

export async function getSrfApiCredentials(): Promise<{
  consumerKey: string;
  consumerSecret: string;
  credentialHash: string;
} | null> {
  const consumerKey = (await getCredentialSetting("api.srgssr.consumerKey"))?.trim();
  const consumerSecret = (await getCredentialSetting("api.srgssr.consumerSecret"))?.trim();
  if (!consumerKey || !consumerSecret) return null;
  const credentialHash = createHash("sha256")
    .update(JSON.stringify([consumerKey, consumerSecret]))
    .digest("hex");
  return { consumerKey, consumerSecret, credentialHash };
}

export function getCachedSrfStatus(credentialHash: string) {
  const entry = srfAuthState.cachedStatus;
  if (entry && entry.credentialHash === credentialHash && Date.now() < entry.expiresAt) {
    return entry.result;
  }
  return null;
}

export function setCachedSrfStatus(
  credentialHash: string,
  result: { configured: boolean; working: boolean; error?: string },
  ttlMs = 300_000
): void {
  srfAuthState.cachedStatus = {
    credentialHash,
    expiresAt: Date.now() + ttlMs,
    result,
  };
}

function buildSrfSignal(signal?: AbortSignal): AbortSignal {
  return signal
    ? AbortSignal.any([AbortSignal.timeout(15_000), signal])
    : AbortSignal.timeout(15_000);
}

/** Obtain (or reuse) an SRG-SSR OAuth2 client-credentials bearer token via the `srf` proxy scope. */
export async function getSrfAccessToken(options: SrfRequestOptions = {}): Promise<string | null> {
  if (options.signal?.aborted) return null;
  const credentials = await getSrfApiCredentials();
  if (!credentials) {
    logger.error("SRG-SSR", "No API credentials configured");
    return null;
  }
  if (srfAuthState.cachedToken?.credentialHash !== credentials.credentialHash) {
    srfAuthState.cachedToken = null;
  }
  if (
    srfAuthState.cachedToken &&
    Date.now() < srfAuthState.cachedToken.expiresAt - TOKEN_EXPIRY_BUFFER_MS
  ) {
    return srfAuthState.cachedToken.token;
  }

  try {
    const authHeader = Buffer.from(
      `${credentials.consumerKey}:${credentials.consumerSecret}`
    ).toString("base64");
    const deadlineAt = requestDeadline(options);
    const combinedSignal = buildSrfSignal(options.signal);
    const response = await fetchWithRetry(
      `${SRF_API_BASE_URL}/oauth/v1/accesstoken?grant_type=client_credentials`,
      {
        method: "POST",
        redirect: "error",
        signal: combinedSignal,
        headers: {
          Authorization: `Basic ${authHeader}`,
          "Content-Type": "application/x-www-form-urlencoded",
        },
      },
      { ...options, deadlineAt, maxRetries: options.requestBudget ? 2 : 0, proxyScope: "srf" }
    );

    if (!response.ok) {
      void response.body?.cancel().catch(() => {});
      logger.error("SRG-SSR", `Token request failed: ${response.status}`);
      return null;
    }

    const data = (await readBoundedProviderJson(
      response,
      deadlineAt,
      1024 * 1024,
      combinedSignal
    )) as { access_token?: unknown; expires_in?: unknown };

    if (!data || typeof data.access_token !== "string") {
      logger.error("SRG-SSR", "Token response missing access_token");
      return null;
    }

    const token = data.access_token;
    const expiresIn =
      typeof data.expires_in === "number" && Number.isFinite(data.expires_in) && data.expires_in > 0
        ? Math.min(data.expires_in, 86_400)
        : 3600;

    srfAuthState.cachedToken = {
      token,
      expiresAt: Date.now() + expiresIn * 1000,
      credentialHash: credentials.credentialHash,
    };
    logger.info("SRG-SSR", `Obtained access token, expires in ${expiresIn}s`);
    return token;
  } catch (error) {
    logger.error("SRG-SSR", "Token request failed", describeError(error));
    return null;
  }
}

/** Issue an authenticated SRG-SSR API GET request routed through the `srf` proxy scope. */
export async function srfApiRequest<T>(
  endpointOrUrl: string,
  baseUrl: string = SRF_VIDEO_API_BASE_URL,
  options: SrfRequestOptions = {}
): Promise<T | null> {
  if (options.signal?.aborted) return null;
  const deadlineAt = requestDeadline(options);
  const token = await getSrfAccessToken({ ...options, deadlineAt });
  if (!token) return null;

  try {
    const url = endpointOrUrl.startsWith("https://") ? endpointOrUrl : `${baseUrl}${endpointOrUrl}`;
    const parsed = new URL(url);
    if (parsed.protocol !== "https:" || parsed.hostname !== "api.srgssr.ch") {
      return null;
    }
    logger.info("SRG-SSR", "API request started");

    const combinedSignal = buildSrfSignal(options.signal);
    const response = await fetchWithRetry(
      url,
      {
        redirect: "error",
        signal: combinedSignal,
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: "application/json",
        },
      },
      { ...options, deadlineAt, maxRetries: options.requestBudget ? 2 : 0, proxyScope: "srf" }
    );

    if (!response.ok) {
      void response.body?.cancel().catch(() => {});
      logger.error("SRG-SSR", `API request failed: ${response.status}`);
      return null;
    }

    return (await readBoundedProviderJson(
      response,
      deadlineAt,
      8 * 1024 * 1024,
      combinedSignal
    )) as T;
  } catch (error) {
    logger.error("SRG-SSR", "API request failed", describeError(error));
    return null;
  }
}

function clearSrfAuthCache(): void {
  srfAuthState.cachedToken = null;
  srfAuthState.cachedStatus = null;
}

registerCacheClearHook(clearSrfAuthCache);

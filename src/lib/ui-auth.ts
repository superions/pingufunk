import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type { NextRequest } from "next/server";
import { CredentialConfigurationError, externalCredential } from "./credential-settings";
import { getPublicUrl } from "./env";
import { createProcessSingleton } from "./process-singleton";

export const UI_SESSION_COOKIE_NAME = "pingufunk_ui_session";
export const UI_SESSION_TTL_SECONDS = 7 * 24 * 60 * 60;

const TOKEN_VERSION_V1 = "v1";
const TOKEN_VERSION_V2 = "v2";
const MAX_CLOCK_SKEW_SECONDS = 60;
const EPOCH_TOKEN_RE = /^(?:0|[1-9]\d{0,11})$/;

// Bounded per-client login failure tracker with progressive backoff (no global admin DoS lockout).
const LOGIN_RATE_WINDOW_MS = 15 * 60 * 1000;
const LOGIN_BACKOFF_START_FAILURES = 5;
const LOGIN_BACKOFF_BASE_MS = 2_000;
const LOGIN_RATE_MAX_FAILURES = 10;
const LOGIN_RATE_MAX_KEYS = 1024;

interface RateEntry {
  count: number;
  windowStartMs: number;
  blockedUntilMs: number;
}

interface LoginRateState {
  perClient: Map<string, RateEntry>;
}

function getLoginRateState(): LoginRateState {
  return createProcessSingleton<LoginRateState>("auth.loginRateLimits", () => ({
    perClient: new Map<string, RateEntry>(),
  }));
}

export type UiAuthConfig =
  { state: "disabled" } | { state: "misconfigured" } | { state: "enabled"; password: string };

export type UiAuthStatus = "present" | "missing" | "invalid";

export function constantTimeEquals(left: string, right: string): boolean {
  const leftDigest = createHash("sha256").update(left, "utf8").digest();
  const rightDigest = createHash("sha256").update(right, "utf8").digest();
  return timingSafeEqual(leftDigest, rightDigest);
}

function deriveSigningKey(password: string): Buffer {
  return createHmac("sha256", password).update("pingufunk-ui-session-key-v1").digest();
}

/**
 * Resolve optional Web-UI authentication from PINGUFUNK_UI_PASSWORD / PINGUFUNK_UI_PASSWORD_FILE.
 * Missing config disables UI auth; conflicting, unreadable or empty config fails closed.
 */
export async function getUiAuthConfig(): Promise<UiAuthConfig> {
  try {
    const cred = await externalCredential("PINGUFUNK_UI_PASSWORD");
    if (!cred.configured || !cred.value) {
      return { state: "disabled" };
    }
    return { state: "enabled", password: cred.value };
  } catch (error) {
    if (error instanceof CredentialConfigurationError) {
      return { state: "misconfigured" };
    }
    throw error;
  }
}

export async function getUiAuthStatus(): Promise<UiAuthStatus> {
  const config = await getUiAuthConfig();
  if (config.state === "enabled") return "present";
  if (config.state === "misconfigured") return "invalid";
  return "missing";
}

export function verifyUiPassword(candidate: string, expected: string): boolean {
  if (!candidate || !expected) return false;
  return constantTimeEquals(candidate, expected);
}

/**
 * Create a stateless HMAC-SHA256 signed session cookie value bound to a monotonic
 * server-side revocation epoch (`v2.<epoch>.<expiresAtSec>.<nonce>.<sig>`).
 */
export function createUiSessionToken(password: string, nowMs = Date.now(), epoch = 0): string {
  if (!Number.isSafeInteger(epoch) || epoch < 0 || !EPOCH_TOKEN_RE.test(String(epoch))) {
    throw new RangeError("Invalid UI session epoch");
  }
  const expiresAtSec = Math.floor(nowMs / 1000) + UI_SESSION_TTL_SECONDS;
  const nonce = randomBytes(16).toString("hex");
  const payload = `${TOKEN_VERSION_V2}.${epoch}.${expiresAtSec}.${nonce}`;
  const signature = createHmac("sha256", deriveSigningKey(password))
    .update(payload)
    .digest("base64url");
  return `${payload}.${signature}`;
}

/**
 * Verify a signed UI session token against the current server-side revocation epoch.
 * - Legacy `v1` tokens remain valid strictly while `expectedEpoch === 0` (pre-revocation).
 * - `v2` tokens require an exact match on `expectedEpoch` (zero same-second relogin race).
 */
export function verifyUiSessionToken(
  token: string | undefined | null,
  password: string,
  nowMs = Date.now(),
  expectedEpoch = 0
): boolean {
  if (!token || !password) return false;
  if (!Number.isSafeInteger(expectedEpoch) || expectedEpoch < 0) return false;
  const parts = token.split(".");

  let payload: string;
  let expiresRaw: string;
  let nonce: string;
  let providedSignature: string;

  if (parts.length === 4 && parts[0] === TOKEN_VERSION_V1) {
    if (expectedEpoch !== 0) return false;
    [, expiresRaw, nonce, providedSignature] = parts;
    payload = `${TOKEN_VERSION_V1}.${expiresRaw}.${nonce}`;
  } else if (parts.length === 5 && parts[0] === TOKEN_VERSION_V2) {
    const [, epochRaw, exp, n, sig] = parts;
    if (!EPOCH_TOKEN_RE.test(epochRaw)) return false;
    if (Number(epochRaw) !== expectedEpoch) return false;
    expiresRaw = exp;
    nonce = n;
    providedSignature = sig;
    payload = `${TOKEN_VERSION_V2}.${epochRaw}.${expiresRaw}.${nonce}`;
  } else {
    return false;
  }

  if (!/^\d{9,12}$/.test(expiresRaw)) return false;
  if (!/^[a-f0-9]{32}$/.test(nonce)) return false;
  if (!/^[A-Za-z0-9_-]{32,64}$/.test(providedSignature)) return false;

  const expiresAtSec = Number(expiresRaw);
  const nowSec = Math.floor(nowMs / 1000);
  if (!Number.isSafeInteger(expiresAtSec) || expiresAtSec <= nowSec) return false;
  if (expiresAtSec > nowSec + UI_SESSION_TTL_SECONDS + MAX_CLOCK_SKEW_SECONDS) return false;

  const expectedSignature = createHmac("sha256", deriveSigningKey(password))
    .update(payload)
    .digest("base64url");
  return constantTimeEquals(providedSignature, expectedSignature);
}

function rightmostHeaderValue(value: string | null): string | null {
  if (!value) return null;
  const hops = value
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean);
  return hops[hops.length - 1] ?? null;
}

/**
 * Determine whether the incoming request is served over HTTPS.
 * Direct HTTPS URLs and HTTPS `PINGUFUNK_PUBLIC_URL` can never be downgraded by a spoofed
 * `X-Forwarded-Proto: http` header; proxy headers only upgrade internal HTTP hops using
 * the rightmost (immediate reverse proxy) value.
 */
export function isHttpsRequest(request: NextRequest): boolean {
  if (request.nextUrl.protocol === "https:") return true;
  if (getPublicUrl()?.protocol === "https:") return true;
  return rightmostHeaderValue(request.headers.get("x-forwarded-proto"))?.toLowerCase() === "https";
}

function parseOriginCandidate(proto: string, host: string): string | null {
  if (!host || /[\s/@\\]/.test(host)) return null;
  try {
    const parsed = new URL(`${proto}//${host}`);
    if (
      (parsed.protocol !== "http:" && parsed.protocol !== "https:") ||
      !parsed.hostname ||
      parsed.username ||
      parsed.password ||
      parsed.pathname !== "/" ||
      parsed.search ||
      parsed.hash
    ) {
      return null;
    }
    return parsed.origin;
  } catch {
    return null;
  }
}

/**
 * Resolve the external origin for browser redirects behind reverse proxies.
 * Priority: explicit `PINGUFUNK_PUBLIC_URL` -> rightmost `X-Forwarded-Proto` +
 * rightmost `X-Forwarded-Host` / `Host` -> `request.nextUrl.origin`.
 * Prevents redirecting clients to container bind addresses such as `http://0.0.0.0:6767`.
 */
export function resolveRequestPublicOrigin(request: NextRequest): string {
  const configuredPublic = getPublicUrl();
  if (configuredPublic) return configuredPublic.origin;

  const forwardedHost = rightmostHeaderValue(request.headers.get("x-forwarded-host"));
  const directHost = rightmostHeaderValue(request.headers.get("host"));
  const host = forwardedHost ?? directHost;
  if (host) {
    const forwardedProto = rightmostHeaderValue(
      request.headers.get("x-forwarded-proto")
    )?.toLowerCase();
    const proto = isHttpsRequest(request)
      ? "https:"
      : forwardedProto === "http"
        ? "http:"
        : request.nextUrl.protocol === "https:"
          ? "https:"
          : "http:";
    const origin = parseOriginCandidate(proto, host);
    if (origin) return origin;
  }

  return request.nextUrl.origin;
}

/**
 * Extract a bounded client identifier for login rate limiting.
 * Uses the rightmost `X-Forwarded-For` entry (appended by the immediate reverse proxy)
 * rather than the attacker-controllable leftmost entry.
 */
export function loginClientKey(request: NextRequest): string {
  const raw =
    rightmostHeaderValue(request.headers.get("x-forwarded-for")) ||
    request.headers.get("x-real-ip")?.trim() ||
    "local";
  return raw.slice(0, 128) || "local";
}

function pruneRateEntries(nowMs: number): void {
  const { perClient } = getLoginRateState();
  for (const [key, entry] of perClient) {
    if (nowMs - entry.windowStartMs >= LOGIN_RATE_WINDOW_MS) {
      perClient.delete(key);
    }
  }
  while (perClient.size >= LOGIN_RATE_MAX_KEYS) {
    const oldest = perClient.keys().next().value;
    if (!oldest) break;
    perClient.delete(oldest);
  }
}

function progressiveBackoffMs(failureCount: number): number {
  if (failureCount < LOGIN_BACKOFF_START_FAILURES) return 0;
  const exponent = Math.min(failureCount - LOGIN_BACKOFF_START_FAILURES, 5);
  return LOGIN_BACKOFF_BASE_MS * 2 ** exponent;
}

export function checkLoginRateLimit(
  clientKey: string,
  nowMs = Date.now()
): { allowed: true } | { allowed: false; retryAfterSeconds: number } {
  const state = getLoginRateState();
  const entry = state.perClient.get(clientKey);
  if (!entry) return { allowed: true };
  const elapsed = nowMs - entry.windowStartMs;
  if (elapsed >= LOGIN_RATE_WINDOW_MS) {
    state.perClient.delete(clientKey);
    return { allowed: true };
  }
  if (entry.count >= LOGIN_RATE_MAX_FAILURES) {
    const retryAfterSeconds = Math.max(1, Math.ceil((LOGIN_RATE_WINDOW_MS - elapsed) / 1000));
    return { allowed: false, retryAfterSeconds };
  }
  if (entry.blockedUntilMs > nowMs) {
    const retryAfterSeconds = Math.max(1, Math.ceil((entry.blockedUntilMs - nowMs) / 1000));
    return { allowed: false, retryAfterSeconds };
  }
  return { allowed: true };
}

export function recordLoginFailure(clientKey: string, nowMs = Date.now()): void {
  const state = getLoginRateState();
  const existing = state.perClient.get(clientKey);
  if (existing && nowMs - existing.windowStartMs < LOGIN_RATE_WINDOW_MS) {
    existing.count += 1;
    const backoff = progressiveBackoffMs(existing.count);
    existing.blockedUntilMs = backoff > 0 ? nowMs + backoff : 0;
    return;
  }
  pruneRateEntries(nowMs);
  state.perClient.set(clientKey, { count: 1, windowStartMs: nowMs, blockedUntilMs: 0 });
}

export function clearLoginFailures(clientKey: string): void {
  getLoginRateState().perClient.delete(clientKey);
}

export function resetLoginRateLimitsForTest(): void {
  getLoginRateState().perClient.clear();
}

export { sanitizeNextPath } from "./ui-redirect";

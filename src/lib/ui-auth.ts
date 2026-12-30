import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type { NextRequest } from "next/server";
import { CredentialConfigurationError, externalCredential } from "./credential-settings";
import { getPublicUrl } from "./env";
import { createProcessSingleton } from "./process-singleton";

export const UI_SESSION_COOKIE_NAME = "pingufunk_ui_session";
/** Absolute maximum lifetime of a Web-UI session (7 days, never extended by sliding refresh). */
export const UI_SESSION_TTL_SECONDS = 7 * 24 * 60 * 60;
/** Idle timeout for inactive Web-UI sessions (24 hours since last verified activity). */
export const UI_SESSION_IDLE_TTL_SECONDS = 24 * 60 * 60;
/** Minimum elapsed activity window before proxy re-issues a refreshed sliding session cookie. */
export const UI_SESSION_REFRESH_INTERVAL_SECONDS = 15 * 60;

export const FORWARD_AUTH_SECRET_HEADER = "x-pingufunk-proxy-secret";
export const FORWARD_AUTH_USER_HEADER = "remote-user";

const TOKEN_VERSION = "v2";
const MAX_CLOCK_SKEW_SECONDS = 60;
const MAX_FORWARD_AUTH_USER_LENGTH = 128;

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

export type ForwardAuthConfig =
  { state: "disabled" } | { state: "misconfigured" } | { state: "enabled"; secret: string };

export type UiAuthStatus = "present" | "missing" | "invalid";

export interface VerifiedUiSession {
  readonly valid: true;
  readonly issuedAtSec: number;
  readonly lastActiveAtSec: number;
  readonly expiresAtSec: number;
  readonly epoch: number;
  readonly nonce: string;
  readonly needsIdleRefresh: boolean;
}

export interface CreateUiSessionTokenOptions {
  readonly nowMs?: number;
  readonly epoch?: number;
}

export interface VerifyUiSessionTokenOptions {
  readonly nowMs?: number;
  readonly minEpoch?: number;
}

export interface ProxyTrustOptions {
  /**
   * Only set to `true` after verifying the incoming request against the configured
   * reverse-proxy trust anchor (`PINGUFUNK_FORWARD_AUTH_SECRET(_FILE)`).
   * Defaults to `false`, ignoring all spoofable `X-Forwarded-*` and `X-Real-IP` headers.
   */
  readonly trustProxy?: boolean;
}

export function constantTimeEquals(left: string, right: string): boolean {
  const leftDigest = createHash("sha256").update(left, "utf8").digest();
  const rightDigest = createHash("sha256").update(right, "utf8").digest();
  return timingSafeEqual(leftDigest, rightDigest);
}

function deriveSigningKey(password: string): Buffer {
  return createHmac("sha256", password).update("pingufunk-ui-session-key-v2").digest();
}

/**
 * Resolve optional Web-UI authentication from PINGUFUNK_UI_PASSWORD / PINGUFUNK_UI_PASSWORD_FILE.
 * Missing config disables password UI auth; conflicting, unreadable or empty config fails closed.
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

/**
 * Resolve the optional reverse-proxy shared-secret trust anchor from
 * `PINGUFUNK_FORWARD_AUTH_SECRET` / `PINGUFUNK_FORWARD_AUTH_SECRET_FILE`.
 * Missing config disables proxy header trust and Forward-Auth; invalid/conflicting config fails closed.
 */
export async function getForwardAuthConfig(): Promise<ForwardAuthConfig> {
  try {
    const cred = await externalCredential("PINGUFUNK_FORWARD_AUTH_SECRET");
    if (!cred.configured || !cred.value) {
      return { state: "disabled" };
    }
    return { state: "enabled", secret: cred.value };
  } catch (error) {
    if (error instanceof CredentialConfigurationError) {
      return { state: "misconfigured" };
    }
    throw error;
  }
}

export async function getForwardAuthStatus(): Promise<UiAuthStatus> {
  const config = await getForwardAuthConfig();
  if (config.state === "enabled") return "present";
  if (config.state === "misconfigured") return "invalid";
  return "missing";
}

/**
 * Verify that `request` carries the exact shared secret configured for a trusted reverse proxy.
 * Fails closed (`false`) whenever the secret is disabled, misconfigured, missing, or mismatched.
 */
export function isTrustedProxyRequest(request: NextRequest, config: ForwardAuthConfig): boolean {
  if (config.state !== "enabled") return false;
  const candidate = request.headers.get(FORWARD_AUTH_SECRET_HEADER)?.trim();
  if (!candidate) return false;
  return constantTimeEquals(candidate, config.secret);
}

/** Fast-path helper to check proxy trust directly from server environment / secret file. */
export async function isTrustedProxyRequestFromEnv(request: NextRequest): Promise<boolean> {
  if (
    process.env.PINGUFUNK_FORWARD_AUTH_SECRET === undefined &&
    process.env.PINGUFUNK_FORWARD_AUTH_SECRET_FILE === undefined
  ) {
    return false;
  }
  const config = await getForwardAuthConfig();
  return isTrustedProxyRequest(request, config);
}

/**
 * Extract a sanitized `Remote-User` identity strictly when the request is authenticated
 * by the configured reverse-proxy shared secret. Never trusts unverified `Remote-User` headers.
 */
export function extractTrustedForwardAuthUser(
  request: NextRequest,
  config: ForwardAuthConfig
): string | null {
  if (!isTrustedProxyRequest(request, config)) return null;
  const rawUser = request.headers.get(FORWARD_AUTH_USER_HEADER)?.trim();
  if (!rawUser || rawUser.length > MAX_FORWARD_AUTH_USER_LENGTH) return null;
  for (let i = 0; i < rawUser.length; i++) {
    const code = rawUser.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return null;
  }
  return rawUser;
}

export function verifyUiPassword(candidate: string, expected: string): boolean {
  if (!candidate || !expected) return false;
  return constantTimeEquals(candidate, expected);
}

function signSessionPayload(
  issuedAtSec: number,
  lastActiveAtSec: number,
  expiresAtSec: number,
  epoch: number,
  nonce: string,
  password: string
): string {
  const payload = `${TOKEN_VERSION}.${issuedAtSec}.${lastActiveAtSec}.${expiresAtSec}.${epoch}.${nonce}`;
  const signature = createHmac("sha256", deriveSigningKey(password))
    .update(payload)
    .digest("base64url");
  return `${payload}.${signature}`;
}

/**
 * Create a revocable HMAC-SHA256 signed `v2` session cookie value bound to an issuance time,
 * sliding last-activity timestamp, fixed 7-day absolute expiry, and server revocation epoch.
 */
export function createUiSessionToken(
  password: string,
  nowMsOrOptions: number | CreateUiSessionTokenOptions = Date.now()
): string {
  const nowMs =
    typeof nowMsOrOptions === "number" ? nowMsOrOptions : (nowMsOrOptions.nowMs ?? Date.now());
  const rawEpoch = typeof nowMsOrOptions === "number" ? 0 : (nowMsOrOptions.epoch ?? 0);
  const epoch = Number.isSafeInteger(rawEpoch) && rawEpoch >= 0 ? rawEpoch : 0;
  const issuedAtSec = Math.floor(nowMs / 1000);
  const expiresAtSec = issuedAtSec + UI_SESSION_TTL_SECONDS;
  const nonce = randomBytes(16).toString("hex");
  return signSessionPayload(issuedAtSec, issuedAtSec, expiresAtSec, epoch, nonce, password);
}

/**
 * Re-sign an already verified session with an updated `lastActiveAtSec` while preserving
 * `issuedAtSec`, the fixed absolute `expiresAtSec`, `epoch`, and `nonce`.
 */
export function refreshUiSessionToken(
  session: VerifiedUiSession,
  password: string,
  nowMs = Date.now()
): string {
  const nowSec = Math.floor(nowMs / 1000);
  const nextActiveSec = Math.max(session.lastActiveAtSec, Math.min(nowSec, session.expiresAtSec));
  return signSessionPayload(
    session.issuedAtSec,
    nextActiveSec,
    session.expiresAtSec,
    session.epoch,
    session.nonce,
    password
  );
}

/**
 * Validate structure, HMAC signature, absolute 7-day TTL, 24-hour idle timeout, and
 * optional server-side revocation epoch (`minEpoch`).
 */
export function parseAndVerifyUiSessionToken(
  token: string | undefined | null,
  password: string,
  nowMsOrOptions: number | VerifyUiSessionTokenOptions = Date.now()
): VerifiedUiSession | { readonly valid: false } {
  if (!token || !password) return { valid: false };
  const parts = token.split(".");
  if (parts.length !== 7) return { valid: false };
  const [version, issuedRaw, lastActiveRaw, expiresRaw, epochRaw, nonce, providedSignature] = parts;
  if (version !== TOKEN_VERSION) return { valid: false };
  if (!/^\d{9,12}$/.test(issuedRaw)) return { valid: false };
  if (!/^\d{9,12}$/.test(lastActiveRaw)) return { valid: false };
  if (!/^\d{9,12}$/.test(expiresRaw)) return { valid: false };
  if (!/^\d{1,12}$/.test(epochRaw)) return { valid: false };
  if (!/^[a-f0-9]{32}$/.test(nonce)) return { valid: false };
  if (!/^[A-Za-z0-9_-]{32,64}$/.test(providedSignature)) return { valid: false };

  const issuedAtSec = Number(issuedRaw);
  const lastActiveAtSec = Number(lastActiveRaw);
  const expiresAtSec = Number(expiresRaw);
  const epoch = Number(epochRaw);
  if (
    !Number.isSafeInteger(issuedAtSec) ||
    !Number.isSafeInteger(lastActiveAtSec) ||
    !Number.isSafeInteger(expiresAtSec) ||
    !Number.isSafeInteger(epoch) ||
    epoch < 0
  ) {
    return { valid: false };
  }

  const nowMs =
    typeof nowMsOrOptions === "number" ? nowMsOrOptions : (nowMsOrOptions.nowMs ?? Date.now());
  const minEpoch = typeof nowMsOrOptions === "number" ? 0 : (nowMsOrOptions.minEpoch ?? 0);
  const nowSec = Math.floor(nowMs / 1000);

  if (issuedAtSec > lastActiveAtSec || lastActiveAtSec > expiresAtSec) return { valid: false };
  if (expiresAtSec > issuedAtSec + UI_SESSION_TTL_SECONDS) return { valid: false };
  if (issuedAtSec > nowSec + MAX_CLOCK_SKEW_SECONDS) return { valid: false };
  if (lastActiveAtSec > nowSec + MAX_CLOCK_SKEW_SECONDS) return { valid: false };
  if (expiresAtSec <= nowSec) return { valid: false };
  if (lastActiveAtSec + UI_SESSION_IDLE_TTL_SECONDS <= nowSec) return { valid: false };
  if (epoch < minEpoch) return { valid: false };

  const payload = `${version}.${issuedRaw}.${lastActiveRaw}.${expiresRaw}.${epochRaw}.${nonce}`;
  const expectedSignature = createHmac("sha256", deriveSigningKey(password))
    .update(payload)
    .digest("base64url");
  if (!constantTimeEquals(providedSignature, expectedSignature)) {
    return { valid: false };
  }

  return {
    valid: true,
    issuedAtSec,
    lastActiveAtSec,
    expiresAtSec,
    epoch,
    nonce,
    needsIdleRefresh:
      nowSec - lastActiveAtSec >= UI_SESSION_REFRESH_INTERVAL_SECONDS && nowSec < expiresAtSec,
  };
}

export function verifyUiSessionToken(
  token: string | undefined | null,
  password: string,
  nowMsOrOptions: number | VerifyUiSessionTokenOptions = Date.now()
): boolean {
  return parseAndVerifyUiSessionToken(token, password, nowMsOrOptions).valid;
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
 * Direct HTTPS URLs and HTTPS `PINGUFUNK_PUBLIC_URL` can never be downgraded by proxy headers.
 * `X-Forwarded-Proto` is completely ignored unless `trustProxy` is explicitly verified.
 */
export function isHttpsRequest(request: NextRequest, options?: ProxyTrustOptions): boolean {
  if (request.nextUrl.protocol === "https:") return true;
  if (getPublicUrl()?.protocol === "https:") return true;
  if (!options?.trustProxy) return false;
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
 * Resolve the external origin for browser redirects.
 * Priority: explicit `PINGUFUNK_PUBLIC_URL` -> (when `trustProxy` is verified: rightmost
 * `X-Forwarded-Proto` + rightmost `X-Forwarded-Host`) -> direct `Host` -> `request.nextUrl.origin`.
 * Without a verified proxy trust anchor, all `X-Forwarded-*` headers are ignored.
 */
export function resolveRequestPublicOrigin(
  request: NextRequest,
  options?: ProxyTrustOptions
): string {
  const configuredPublic = getPublicUrl();
  if (configuredPublic) return configuredPublic.origin;

  const trustProxy = Boolean(options?.trustProxy);
  const forwardedHost = trustProxy
    ? rightmostHeaderValue(request.headers.get("x-forwarded-host"))
    : null;
  const directHost = rightmostHeaderValue(request.headers.get("host"));
  const host = forwardedHost ?? directHost;
  if (host) {
    const forwardedProto = trustProxy
      ? rightmostHeaderValue(request.headers.get("x-forwarded-proto"))?.toLowerCase()
      : null;
    const proto = isHttpsRequest(request, { trustProxy })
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
 * Without a verified reverse-proxy trust anchor (`trustProxy: true`), all spoofable
 * `X-Forwarded-For` and `X-Real-IP` headers are ignored and direct clients share `"local"`.
 */
export function loginClientKey(request: NextRequest, options?: ProxyTrustOptions): string {
  if (!options?.trustProxy) return "local";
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

export function recordLoginFailure(
  clientKey: string,
  nowMs = Date.now()
): { count: number; blockedUntilMs: number } {
  const state = getLoginRateState();
  const existing = state.perClient.get(clientKey);
  if (existing && nowMs - existing.windowStartMs < LOGIN_RATE_WINDOW_MS) {
    existing.count += 1;
    const backoff = progressiveBackoffMs(existing.count);
    existing.blockedUntilMs = backoff > 0 ? nowMs + backoff : 0;
    return { count: existing.count, blockedUntilMs: existing.blockedUntilMs };
  }
  pruneRateEntries(nowMs);
  const entry: RateEntry = { count: 1, windowStartMs: nowMs, blockedUntilMs: 0 };
  state.perClient.set(clientKey, entry);
  return { count: entry.count, blockedUntilMs: entry.blockedUntilMs };
}

export function clearLoginFailures(clientKey: string): void {
  getLoginRateState().perClient.delete(clientKey);
}

export function resetLoginRateLimitsForTest(): void {
  getLoginRateState().perClient.clear();
}

export { sanitizeNextPath } from "./ui-redirect";

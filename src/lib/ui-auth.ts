import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type { NextRequest } from "next/server";
import { CredentialConfigurationError, externalCredential } from "./credential-settings";
import { getPublicUrl } from "./env";
import { createProcessSingleton } from "./process-singleton";

export const UI_SESSION_COOKIE_NAME = "pingufunk_ui_session";
export const UI_SESSION_TTL_SECONDS = 7 * 24 * 60 * 60;

const TOKEN_VERSION = "v1";
const MAX_CLOCK_SKEW_SECONDS = 60;

// Bounded per-client + global login failure tracker to throttle online brute-force attempts.
const LOGIN_RATE_WINDOW_MS = 15 * 60 * 1000;
const LOGIN_RATE_MAX_FAILURES = 10;
const LOGIN_GLOBAL_MAX_FAILURES = 30;
const LOGIN_RATE_MAX_KEYS = 1024;

interface RateEntry {
  count: number;
  windowStartMs: number;
}

interface LoginRateState {
  perClient: Map<string, RateEntry>;
  global: RateEntry | null;
}

function getLoginRateState(): LoginRateState {
  return createProcessSingleton<LoginRateState>("auth.loginRateLimits", () => ({
    perClient: new Map<string, RateEntry>(),
    global: null,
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

/** Create a stateless HMAC-SHA256 signed session cookie value (no DB session table required). */
export function createUiSessionToken(password: string, nowMs = Date.now()): string {
  const expiresAtSec = Math.floor(nowMs / 1000) + UI_SESSION_TTL_SECONDS;
  const nonce = randomBytes(16).toString("hex");
  const payload = `${TOKEN_VERSION}.${expiresAtSec}.${nonce}`;
  const signature = createHmac("sha256", deriveSigningKey(password))
    .update(payload)
    .digest("base64url");
  return `${payload}.${signature}`;
}

export function verifyUiSessionToken(
  token: string | undefined | null,
  password: string,
  nowMs = Date.now()
): boolean {
  if (!token || !password) return false;
  const parts = token.split(".");
  if (parts.length !== 4) return false;
  const [version, expiresRaw, nonce, providedSignature] = parts;
  if (version !== TOKEN_VERSION) return false;
  if (!/^\d{9,12}$/.test(expiresRaw)) return false;
  if (!/^[a-f0-9]{32}$/.test(nonce)) return false;
  if (!/^[A-Za-z0-9_-]{32,64}$/.test(providedSignature)) return false;

  const expiresAtSec = Number(expiresRaw);
  const nowSec = Math.floor(nowMs / 1000);
  if (!Number.isSafeInteger(expiresAtSec) || expiresAtSec <= nowSec) return false;
  if (expiresAtSec > nowSec + UI_SESSION_TTL_SECONDS + MAX_CLOCK_SKEW_SECONDS) return false;

  const payload = `${version}.${expiresRaw}.${nonce}`;
  const expectedSignature = createHmac("sha256", deriveSigningKey(password))
    .update(payload)
    .digest("base64url");
  return constantTimeEquals(providedSignature, expectedSignature);
}

/**
 * Determine whether the incoming request is served over HTTPS.
 * Direct HTTPS URLs and HTTPS `PINGUFUNK_PUBLIC_URL` can never be downgraded by a spoofed
 * `X-Forwarded-Proto: http` header; proxy headers only upgrade internal HTTP hops.
 */
export function isHttpsRequest(request: NextRequest): boolean {
  if (request.nextUrl.protocol === "https:") return true;
  if (getPublicUrl()?.protocol === "https:") return true;
  const forwarded = request.headers.get("x-forwarded-proto");
  if (!forwarded) return false;
  const hops = forwarded
    .split(",")
    .map((part) => part.trim().toLowerCase())
    .filter(Boolean);
  return hops[hops.length - 1] === "https";
}

/**
 * Extract a bounded client identifier for login rate limiting.
 * Uses the rightmost `X-Forwarded-For` entry (appended by the immediate reverse proxy)
 * rather than the attacker-controllable leftmost entry.
 */
export function loginClientKey(request: NextRequest): string {
  const xff = request.headers.get("x-forwarded-for");
  const xffHops = xff
    ? xff
        .split(",")
        .map((part) => part.trim())
        .filter(Boolean)
    : [];
  const raw = xffHops[xffHops.length - 1] || request.headers.get("x-real-ip")?.trim() || "local";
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

export function checkLoginRateLimit(
  clientKey: string,
  nowMs = Date.now()
): { allowed: true } | { allowed: false; retryAfterSeconds: number } {
  const state = getLoginRateState();
  if (state.global) {
    const globalElapsed = nowMs - state.global.windowStartMs;
    if (globalElapsed >= LOGIN_RATE_WINDOW_MS) {
      state.global = null;
    } else if (state.global.count >= LOGIN_GLOBAL_MAX_FAILURES) {
      return {
        allowed: false,
        retryAfterSeconds: Math.max(1, Math.ceil((LOGIN_RATE_WINDOW_MS - globalElapsed) / 1000)),
      };
    }
  }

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
  return { allowed: true };
}

export function recordLoginFailure(clientKey: string, nowMs = Date.now()): void {
  const state = getLoginRateState();
  if (state.global && nowMs - state.global.windowStartMs < LOGIN_RATE_WINDOW_MS) {
    state.global.count += 1;
  } else {
    state.global = { count: 1, windowStartMs: nowMs };
  }

  const existing = state.perClient.get(clientKey);
  if (existing && nowMs - existing.windowStartMs < LOGIN_RATE_WINDOW_MS) {
    existing.count += 1;
    return;
  }
  pruneRateEntries(nowMs);
  state.perClient.set(clientKey, { count: 1, windowStartMs: nowMs });
}

export function clearLoginFailures(clientKey: string): void {
  const state = getLoginRateState();
  state.perClient.delete(clientKey);
  state.global = null;
}

export function resetLoginRateLimitsForTest(): void {
  const state = getLoginRateState();
  state.perClient.clear();
  state.global = null;
}

/** Reject protocol-relative, external, or auth-loop redirect targets after login. */
export function sanitizeNextPath(raw: string | null | undefined): string {
  if (!raw) return "/";
  const trimmed = raw.trim();
  if (!trimmed.startsWith("/") || trimmed.startsWith("//") || trimmed.startsWith("/\\")) {
    return "/";
  }
  if (trimmed === "/login" || trimmed.startsWith("/login?") || trimmed.startsWith("/api/")) {
    return "/";
  }
  return trimmed;
}

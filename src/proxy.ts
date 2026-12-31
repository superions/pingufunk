import { randomBytes } from "node:crypto";
import { NextRequest, NextResponse } from "next/server";
import {
  extractTrustedForwardAuthUser,
  getForwardAuthConfig,
  getUiAuthConfig,
  isHttpsRequest,
  isTrustedProxyRequest,
  parseAndVerifyUiSessionToken,
  refreshUiSessionToken,
  resolveRequestPublicOrigin,
  sanitizeNextPath,
  UI_SESSION_COOKIE_NAME,
} from "@/lib/ui-auth";
import { getUiSessionEpoch } from "@/lib/ui-session-revocation";

const EXEMPT_EXACT_PATHS = new Set([
  "/api",
  "/api/download",
  "/api/health",
  "/api/metrics",
  "/api/newznab",
  "/login",
  "/favicon.ico",
  "/logo.png",
]);

const EXEMPT_PREFIXES = [
  "/_next/static/",
  "/_next/image",
  "/branding/",
  "/api/newznab/",
  "/api/auth/",
];

// `style-src 'self' 'unsafe-inline'` stays documented for Tailwind CSS / Radix inline styles.
const BASE_CSP_DIRECTIVES = [
  "default-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data:",
  "font-src 'self' data:",
  "connect-src 'self'",
  "frame-ancestors 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "object-src 'none'",
];

function generateCspNonce(): string {
  return randomBytes(16).toString("base64");
}

function buildContentSecurityPolicy(nonce: string): string {
  const scriptSrc =
    process.env.NODE_ENV === "development"
      ? `script-src 'self' 'nonce-${nonce}' 'unsafe-eval'`
      : `script-src 'self' 'nonce-${nonce}'`;
  return [BASE_CSP_DIRECTIVES[0], scriptSrc, ...BASE_CSP_DIRECTIVES.slice(1)].join("; ");
}

function isPotentiallyTrustworthyOrigin(request: NextRequest, trustProxy: boolean): boolean {
  if (isHttpsRequest(request, { trustProxy })) return true;
  try {
    const origin = new URL(resolveRequestPublicOrigin(request, { trustProxy }));
    if (origin.protocol === "https:") return true;
    const host = origin.hostname.toLowerCase();
    return (
      host === "localhost" ||
      host.endsWith(".localhost") ||
      host === "127.0.0.1" ||
      host === "[::1]" ||
      host === "::1"
    );
  } catch {
    return false;
  }
}

interface RequestSecurityContext {
  readonly csp: string;
  readonly requestHeaders: Headers;
  readonly trustProxy: boolean;
}

function createRequestSecurityContext(
  request: NextRequest,
  trustProxy: boolean
): RequestSecurityContext {
  const nonce = generateCspNonce();
  const csp = buildContentSecurityPolicy(nonce);
  // Forward both `x-nonce` (for `RootLayout`) and `Content-Security-Policy` (required so
  // Next.js 16.5 attaches the per-request nonce to its own hydration `<script>` tags).
  const requestHeaders = new Headers(request.headers);
  requestHeaders.set("x-nonce", nonce);
  requestHeaders.set("Content-Security-Policy", csp);
  return { csp, requestHeaders, trustProxy };
}

function nextWithSecurityContext(sec: RequestSecurityContext): NextResponse {
  return NextResponse.next({ request: { headers: sec.requestHeaders } });
}

function attachSecurityHeaders(
  request: NextRequest,
  response: NextResponse,
  sec: RequestSecurityContext
): NextResponse {
  response.headers.set("Content-Security-Policy", sec.csp);
  if (isHttpsRequest(request, { trustProxy: sec.trustProxy })) {
    response.headers.set("Strict-Transport-Security", "max-age=31536000; includeSubDomains");
  }
  // Only emit COOP on trustworthy origins (HTTPS or localhost/loopback) so plain LAN HTTP
  // (`http://192.168.x.x:6767`) does not emit noisy browser console warnings.
  if (isPotentiallyTrustworthyOrigin(request, sec.trustProxy)) {
    response.headers.set("Cross-Origin-Opener-Policy", "same-origin");
  }
  return response;
}

function normalizePathname(pathname: string): string {
  return pathname.length > 1 ? pathname.replace(/\/+$/, "") || "/" : pathname;
}

function isExemptPath(pathname: string): boolean {
  const normalized = normalizePathname(pathname);
  if (EXEMPT_EXACT_PATHS.has(normalized)) return true;
  return EXEMPT_PREFIXES.some((prefix) => pathname.startsWith(prefix));
}

function isApiPath(pathname: string): boolean {
  return pathname === "/api" || pathname.startsWith("/api/");
}

function serviceUnavailableResponse(
  request: NextRequest,
  pathname: string,
  sec: RequestSecurityContext,
  apiMessage: string,
  textMessage: string
): NextResponse {
  if (isApiPath(pathname)) {
    return attachSecurityHeaders(
      request,
      NextResponse.json(
        { error: apiMessage },
        { status: 503, headers: { "Cache-Control": "no-store" } }
      ),
      sec
    );
  }
  return attachSecurityHeaders(
    request,
    new NextResponse(textMessage, {
      status: 503,
      headers: {
        "Content-Type": "text/plain; charset=utf-8",
        "Cache-Control": "no-store",
      },
    }),
    sec
  );
}

/**
 * Next.js 16 Node.js request proxy for per-request CSP nonces, conditional HSTS/COOP, and
 * optional server-side Web-UI authentication (password cookie or verified Forward-Auth).
 * - Unconfigured auth: emits nonce-based CSP/HSTS/COOP and passes through (ignoring spoofable proxy headers).
 * - Misconfigured secret file/env: fails closed with HTTP 503.
 * - Forward-Auth-only (`PINGUFUNK_FORWARD_AUTH_SECRET(_FILE)` without password): requires both
 *   a matching `X-Pingufunk-Proxy-Secret` header and a valid `Remote-User` identity (fail-closed 401).
 * - Password mode (`PINGUFUNK_UI_PASSWORD(_FILE)`): verifies HMAC `v2` session cookie, idle/absolute
 *   TTLs and server revocation epoch; when `PINGUFUNK_FORWARD_AUTH_SECRET` is also set, it acts strictly
 *   as a reverse-proxy header trust anchor and never bypasses password auth.
 */
export async function proxy(request: NextRequest): Promise<NextResponse> {
  const { pathname, search } = request.nextUrl;

  const [auth, forwardAuth] = await Promise.all([getUiAuthConfig(), getForwardAuthConfig()]);
  const trustProxy = isTrustedProxyRequest(request, forwardAuth);
  const sec = createRequestSecurityContext(request, trustProxy);

  if (auth.state === "disabled" && forwardAuth.state === "disabled") {
    return attachSecurityHeaders(request, nextWithSecurityContext(sec), sec);
  }

  const normalizedPath = normalizePathname(pathname);
  if (isExemptPath(pathname)) {
    if (normalizedPath === "/login") {
      if (auth.state === "enabled") {
        const token = request.cookies.get(UI_SESSION_COOKIE_NAME)?.value;
        const precheck = parseAndVerifyUiSessionToken(token, auth.password);
        if (precheck.valid) {
          let minEpoch: number;
          try {
            minEpoch = await getUiSessionEpoch();
          } catch {
            return serviceUnavailableResponse(
              request,
              pathname,
              sec,
              "Web UI session verification is temporarily unavailable",
              "Web UI session verification is temporarily unavailable."
            );
          }
          if (precheck.epoch >= minEpoch) {
            const nextPath = sanitizeNextPath(request.nextUrl.searchParams.get("next"));
            const target = new URL(nextPath, resolveRequestPublicOrigin(request, { trustProxy }));
            return attachSecurityHeaders(request, NextResponse.redirect(target), sec);
          }
        }
      } else if (auth.state === "disabled" && forwardAuth.state === "enabled") {
        if (extractTrustedForwardAuthUser(request, forwardAuth)) {
          const nextPath = sanitizeNextPath(request.nextUrl.searchParams.get("next"));
          const target = new URL(nextPath, resolveRequestPublicOrigin(request, { trustProxy }));
          return attachSecurityHeaders(request, NextResponse.redirect(target), sec);
        }
        return attachSecurityHeaders(
          request,
          new NextResponse("Forward authentication required via verified reverse proxy.", {
            status: 401,
            headers: {
              "Content-Type": "text/plain; charset=utf-8",
              "Cache-Control": "no-store",
            },
          }),
          sec
        );
      }
    }
    return attachSecurityHeaders(request, nextWithSecurityContext(sec), sec);
  }

  if (auth.state === "misconfigured" || forwardAuth.state === "misconfigured") {
    return serviceUnavailableResponse(
      request,
      pathname,
      sec,
      "Web UI authentication is misconfigured",
      "Web UI authentication is misconfigured. Verify PINGUFUNK_UI_PASSWORD(_FILE) / PINGUFUNK_FORWARD_AUTH_SECRET(_FILE)."
    );
  }

  // Forward-Auth-Only mode: password auth is disabled and proxy shared secret is active.
  if (auth.state !== "enabled") {
    if (extractTrustedForwardAuthUser(request, forwardAuth)) {
      return attachSecurityHeaders(request, nextWithSecurityContext(sec), sec);
    }
    if (isApiPath(pathname)) {
      return attachSecurityHeaders(
        request,
        NextResponse.json(
          { error: "Authentication required" },
          { status: 401, headers: { "Cache-Control": "no-store" } }
        ),
        sec
      );
    }
    return attachSecurityHeaders(
      request,
      new NextResponse("Forward authentication required via verified reverse proxy.", {
        status: 401,
        headers: {
          "Content-Type": "text/plain; charset=utf-8",
          "Cache-Control": "no-store",
        },
      }),
      sec
    );
  }

  // Password mode: verify HMAC & TTL before consulting the DB revocation epoch (0 DB calls on forged cookies).
  const token = request.cookies.get(UI_SESSION_COOKIE_NAME)?.value;
  const parsed = parseAndVerifyUiSessionToken(token, auth.password);
  if (parsed.valid) {
    let minEpoch: number;
    try {
      minEpoch = await getUiSessionEpoch();
    } catch {
      return serviceUnavailableResponse(
        request,
        pathname,
        sec,
        "Web UI session verification is temporarily unavailable",
        "Web UI session verification is temporarily unavailable."
      );
    }
    if (parsed.epoch >= minEpoch) {
      const response = nextWithSecurityContext(sec);
      if (parsed.needsIdleRefresh) {
        const nowMs = Date.now();
        const remainingSeconds = Math.max(1, parsed.expiresAtSec - Math.floor(nowMs / 1000));
        response.cookies.set(
          UI_SESSION_COOKIE_NAME,
          refreshUiSessionToken(parsed, auth.password, nowMs),
          {
            httpOnly: true,
            sameSite: "lax",
            secure: isHttpsRequest(request, { trustProxy }),
            path: "/",
            maxAge: remainingSeconds,
          }
        );
      }
      return attachSecurityHeaders(request, response, sec);
    }
  }

  if (isApiPath(pathname)) {
    return attachSecurityHeaders(
      request,
      NextResponse.json(
        { error: "Authentication required" },
        { status: 401, headers: { "Cache-Control": "no-store" } }
      ),
      sec
    );
  }

  const nextTarget = sanitizeNextPath(`${pathname}${search}`);
  const loginPath = nextTarget !== "/" ? `/login?next=${encodeURIComponent(nextTarget)}` : "/login";
  const loginUrl = new URL(loginPath, resolveRequestPublicOrigin(request, { trustProxy }));
  return attachSecurityHeaders(request, NextResponse.redirect(loginUrl), sec);
}

export const config = {
  matcher: ["/((?!_next/static|_next/image|favicon\\.ico|logo\\.png|branding/).*)"],
};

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

function buildContentSecurityPolicy(): string {
  const scriptSrc =
    process.env.NODE_ENV === "development"
      ? "script-src 'self' 'unsafe-inline' 'unsafe-eval'"
      : "script-src 'self' 'unsafe-inline'";
  return [BASE_CSP_DIRECTIVES[0], scriptSrc, ...BASE_CSP_DIRECTIVES.slice(1)].join("; ");
}

function attachSecurityHeaders(
  request: NextRequest,
  response: NextResponse,
  trustProxy: boolean
): NextResponse {
  response.headers.set("Content-Security-Policy", buildContentSecurityPolicy());
  if (isHttpsRequest(request, { trustProxy })) {
    response.headers.set("Strict-Transport-Security", "max-age=31536000; includeSubDomains");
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
  trustProxy: boolean,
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
      trustProxy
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
    trustProxy
  );
}

/**
 * Next.js 16 Node.js request proxy for security headers (CSP + conditional HSTS) and
 * optional server-side Web-UI authentication (password cookie or verified Forward-Auth).
 * - Unconfigured auth: emits CSP/HSTS and passes through (ignoring spoofable proxy headers).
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

  if (auth.state === "disabled" && forwardAuth.state === "disabled") {
    return attachSecurityHeaders(request, NextResponse.next(), false);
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
              trustProxy,
              "Web UI session verification is temporarily unavailable",
              "Web UI session verification is temporarily unavailable."
            );
          }
          if (precheck.epoch >= minEpoch) {
            const nextPath = sanitizeNextPath(request.nextUrl.searchParams.get("next"));
            const target = new URL(nextPath, resolveRequestPublicOrigin(request, { trustProxy }));
            return attachSecurityHeaders(request, NextResponse.redirect(target), trustProxy);
          }
        }
      } else if (auth.state === "disabled" && forwardAuth.state === "enabled") {
        if (extractTrustedForwardAuthUser(request, forwardAuth)) {
          const nextPath = sanitizeNextPath(request.nextUrl.searchParams.get("next"));
          const target = new URL(nextPath, resolveRequestPublicOrigin(request, { trustProxy }));
          return attachSecurityHeaders(request, NextResponse.redirect(target), trustProxy);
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
          trustProxy
        );
      }
    }
    return attachSecurityHeaders(request, NextResponse.next(), trustProxy);
  }

  if (auth.state === "misconfigured" || forwardAuth.state === "misconfigured") {
    return serviceUnavailableResponse(
      request,
      pathname,
      trustProxy,
      "Web UI authentication is misconfigured",
      "Web UI authentication is misconfigured. Verify PINGUFUNK_UI_PASSWORD(_FILE) / PINGUFUNK_FORWARD_AUTH_SECRET(_FILE)."
    );
  }

  // Forward-Auth-Only mode: password auth is disabled and proxy shared secret is active.
  if (auth.state !== "enabled") {
    if (extractTrustedForwardAuthUser(request, forwardAuth)) {
      return attachSecurityHeaders(request, NextResponse.next(), trustProxy);
    }
    if (isApiPath(pathname)) {
      return attachSecurityHeaders(
        request,
        NextResponse.json(
          { error: "Authentication required" },
          { status: 401, headers: { "Cache-Control": "no-store" } }
        ),
        trustProxy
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
      trustProxy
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
        trustProxy,
        "Web UI session verification is temporarily unavailable",
        "Web UI session verification is temporarily unavailable."
      );
    }
    if (parsed.epoch >= minEpoch) {
      const response = NextResponse.next();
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
      return attachSecurityHeaders(request, response, trustProxy);
    }
  }

  if (isApiPath(pathname)) {
    return attachSecurityHeaders(
      request,
      NextResponse.json(
        { error: "Authentication required" },
        { status: 401, headers: { "Cache-Control": "no-store" } }
      ),
      trustProxy
    );
  }

  const nextTarget = sanitizeNextPath(`${pathname}${search}`);
  const loginPath = nextTarget !== "/" ? `/login?next=${encodeURIComponent(nextTarget)}` : "/login";
  const loginUrl = new URL(loginPath, resolveRequestPublicOrigin(request, { trustProxy }));
  return attachSecurityHeaders(request, NextResponse.redirect(loginUrl), trustProxy);
}

export const config = {
  matcher: ["/((?!_next/static|_next/image|favicon\\.ico|logo\\.png|branding/).*)"],
};

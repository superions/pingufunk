import { NextRequest, NextResponse } from "next/server";
import {
  getUiAuthConfig,
  isHttpsRequest,
  resolveRequestPublicOrigin,
  sanitizeNextPath,
  UI_SESSION_COOKIE_NAME,
  verifyUiSessionToken,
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

function attachSecurityHeaders(request: NextRequest, response: NextResponse): NextResponse {
  response.headers.set("Content-Security-Policy", buildContentSecurityPolicy());
  if (isHttpsRequest(request)) {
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

/**
 * Next.js 16 Node.js request proxy for security headers (CSP + conditional HSTS) and
 * optional server-side Web-UI authentication.
 * - Unconfigured auth: emits CSP/HSTS and passes through.
 * - Misconfigured secret file/env: fails closed with HTTP 503.
 * - Configured auth: protects Web-UI pages and UI APIs (including /api/downloads and /api/events),
 *   while keeping Arr/Ops endpoints (/api/newznab*, /api, /api/download, /api/health) untouched.
 */
export async function proxy(request: NextRequest): Promise<NextResponse> {
  const { pathname, search } = request.nextUrl;

  const auth = await getUiAuthConfig();
  if (auth.state === "disabled") {
    return attachSecurityHeaders(request, NextResponse.next());
  }

  // Always let static assets, Arr APIs, health checks and /api/auth/* handle their own contracts.
  if (isExemptPath(pathname)) {
    if (normalizePathname(pathname) === "/login" && auth.state === "enabled") {
      const token = request.cookies.get(UI_SESSION_COOKIE_NAME)?.value;
      if (token) {
        try {
          const epoch = await getUiSessionEpoch();
          if (verifyUiSessionToken(token, auth.password, Date.now(), epoch)) {
            const nextPath = sanitizeNextPath(request.nextUrl.searchParams.get("next"));
            const target = new URL(nextPath, resolveRequestPublicOrigin(request));
            return attachSecurityHeaders(request, NextResponse.redirect(target));
          }
        } catch {
          /* Leave /login accessible when session state is temporarily unavailable. */
        }
      }
    }
    return attachSecurityHeaders(request, NextResponse.next());
  }

  if (auth.state === "misconfigured") {
    if (isApiPath(pathname)) {
      return attachSecurityHeaders(
        request,
        NextResponse.json(
          { error: "Web UI authentication is misconfigured" },
          { status: 503, headers: { "Cache-Control": "no-store" } }
        )
      );
    }
    return attachSecurityHeaders(
      request,
      new NextResponse(
        "Web UI authentication is misconfigured. Verify PINGUFUNK_UI_PASSWORD / PINGUFUNK_UI_PASSWORD_FILE.",
        {
          status: 503,
          headers: {
            "Content-Type": "text/plain; charset=utf-8",
            "Cache-Control": "no-store",
          },
        }
      )
    );
  }

  let sessionEpoch: number;
  try {
    sessionEpoch = await getUiSessionEpoch();
  } catch {
    if (isApiPath(pathname)) {
      return attachSecurityHeaders(
        request,
        NextResponse.json(
          { error: "Web UI session state is temporarily unavailable" },
          { status: 503, headers: { "Cache-Control": "no-store" } }
        )
      );
    }
    return attachSecurityHeaders(
      request,
      new NextResponse("Web UI session state is temporarily unavailable.", {
        status: 503,
        headers: {
          "Content-Type": "text/plain; charset=utf-8",
          "Cache-Control": "no-store",
        },
      })
    );
  }

  const token = request.cookies.get(UI_SESSION_COOKIE_NAME)?.value;
  if (verifyUiSessionToken(token, auth.password, Date.now(), sessionEpoch)) {
    return attachSecurityHeaders(request, NextResponse.next());
  }

  if (isApiPath(pathname)) {
    return attachSecurityHeaders(
      request,
      NextResponse.json(
        { error: "Authentication required" },
        { status: 401, headers: { "Cache-Control": "no-store" } }
      )
    );
  }

  const nextTarget = sanitizeNextPath(`${pathname}${search}`);
  const loginPath = nextTarget !== "/" ? `/login?next=${encodeURIComponent(nextTarget)}` : "/login";
  const loginUrl = new URL(loginPath, resolveRequestPublicOrigin(request));
  return attachSecurityHeaders(request, NextResponse.redirect(loginUrl));
}

export const config = {
  matcher: ["/((?!_next/static|_next/image|favicon\\.ico|logo\\.png|branding/).*)"],
};

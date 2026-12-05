import { NextRequest, NextResponse } from "next/server";
import {
  getUiAuthConfig,
  sanitizeNextPath,
  UI_SESSION_COOKIE_NAME,
  verifyUiSessionToken,
} from "@/lib/ui-auth";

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

function isExemptPath(pathname: string): boolean {
  if (EXEMPT_EXACT_PATHS.has(pathname)) return true;
  return EXEMPT_PREFIXES.some((prefix) => pathname.startsWith(prefix));
}

function isApiPath(pathname: string): boolean {
  return pathname === "/api" || pathname.startsWith("/api/");
}

/**
 * Next.js 16 Node.js request proxy for optional server-side Web-UI authentication.
 * - Unconfigured: passes through with zero overhead or behavior change.
 * - Misconfigured secret file/env: fails closed with HTTP 503.
 * - Configured: protects Web-UI pages and UI APIs (including /api/downloads and /api/events),
 *   while keeping Arr/Ops endpoints (/api/newznab*, /api, /api/download, /api/health) untouched.
 */
export async function proxy(request: NextRequest): Promise<NextResponse> {
  const { pathname, search } = request.nextUrl;

  const auth = await getUiAuthConfig();
  if (auth.state === "disabled") {
    return NextResponse.next();
  }

  // Always let static assets, Arr APIs, health checks and /api/auth/* handle their own contracts.
  if (isExemptPath(pathname)) {
    if (pathname === "/login" && auth.state === "enabled") {
      const token = request.cookies.get(UI_SESSION_COOKIE_NAME)?.value;
      if (verifyUiSessionToken(token, auth.password)) {
        const nextPath = sanitizeNextPath(request.nextUrl.searchParams.get("next"));
        const target = request.nextUrl.clone();
        const [nextPathname, nextSearch] = nextPath.split("?");
        target.pathname = nextPathname || "/";
        target.search = nextSearch ? `?${nextSearch}` : "";
        return NextResponse.redirect(target);
      }
    }
    return NextResponse.next();
  }

  if (auth.state === "misconfigured") {
    if (isApiPath(pathname)) {
      return NextResponse.json(
        { error: "Web UI authentication is misconfigured" },
        { status: 503, headers: { "Cache-Control": "no-store" } }
      );
    }
    return new NextResponse(
      "Web UI authentication is misconfigured. Verify PINGUFUNK_UI_PASSWORD / PINGUFUNK_UI_PASSWORD_FILE.",
      {
        status: 503,
        headers: {
          "Content-Type": "text/plain; charset=utf-8",
          "Cache-Control": "no-store",
        },
      }
    );
  }

  const token = request.cookies.get(UI_SESSION_COOKIE_NAME)?.value;
  if (verifyUiSessionToken(token, auth.password)) {
    return NextResponse.next();
  }

  if (isApiPath(pathname)) {
    return NextResponse.json(
      { error: "Authentication required" },
      { status: 401, headers: { "Cache-Control": "no-store" } }
    );
  }

  const loginUrl = request.nextUrl.clone();
  loginUrl.pathname = "/login";
  const nextTarget = sanitizeNextPath(`${pathname}${search}`);
  loginUrl.search = nextTarget !== "/" ? `?next=${encodeURIComponent(nextTarget)}` : "";
  return NextResponse.redirect(loginUrl);
}

export const config = {
  matcher: ["/((?!_next/static|_next/image|favicon\\.ico|logo\\.png|branding/).*)"],
};

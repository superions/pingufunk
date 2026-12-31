import { NextRequest, NextResponse } from "next/server";
import { getPublicUrl } from "./env";

const MUTATING_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);

// Read the rightmost hop appended by the immediate reverse proxy, matching ui-auth.ts.
function rightmostHeaderValue(value: string | null): string | null {
  if (!value) return null;
  const hops = value
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean);
  return hops[hops.length - 1] ?? null;
}

function parseHttpOrigin(raw: string): string | null {
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    return parsed.origin;
  } catch {
    return null;
  }
}

function buildAllowedOrigins(request: NextRequest): Set<string> {
  const allowed = new Set<string>();

  const nextOrigin = parseHttpOrigin(request.nextUrl.origin);
  if (nextOrigin) allowed.add(nextOrigin);

  const forwardedProto = rightmostHeaderValue(
    request.headers.get("x-forwarded-proto")
  )?.toLowerCase();
  const protos = new Set<string>();
  if (forwardedProto === "http" || forwardedProto === "https") {
    protos.add(`${forwardedProto}:`);
  }
  if (request.nextUrl.protocol === "http:" || request.nextUrl.protocol === "https:") {
    protos.add(request.nextUrl.protocol);
  }
  if (protos.size === 0) {
    protos.add("http:");
    protos.add("https:");
  }

  const hosts = [
    rightmostHeaderValue(request.headers.get("host")),
    rightmostHeaderValue(request.headers.get("x-forwarded-host")),
    request.nextUrl.host || null,
  ].filter((host): host is string => Boolean(host));

  for (const host of hosts) {
    for (const proto of protos) {
      const origin = parseHttpOrigin(`${proto}//${host}`);
      if (origin) allowed.add(origin);
    }
  }

  const publicUrl = getPublicUrl();
  if (publicUrl) {
    allowed.add(publicUrl.origin);
  }

  return allowed;
}

/**
 * Determine whether a browser-supplied Origin/Referer URL matches the active request host
 * or the explicitly configured PINGUFUNK_PUBLIC_URL.
 */
export function isAllowedOrigin(candidateUrl: string, request: NextRequest): boolean {
  const candidateOrigin = parseHttpOrigin(candidateUrl);
  if (!candidateOrigin) return false;
  return buildAllowedOrigins(request).has(candidateOrigin);
}

/**
 * Default-active CSRF origin guard for mutating API routes (including SAB GET mutations when `includeGet` is set).
 * - Rejects `Sec-Fetch-Site: cross-site` immediately with 403.
 * - When `Origin` or `Referer` is present, requires an exact origin match against
 *   the request Host / X-Forwarded-Host / PINGUFUNK_PUBLIC_URL.
 * - Direct server/CLI calls without browser origin headers remain permitted.
 */
export function checkCsrfOrigin(
  request: NextRequest,
  options?: { includeGet?: boolean }
): NextResponse | null {
  const method = request.method.toUpperCase();
  if (!MUTATING_METHODS.has(method) && !(options?.includeGet && method === "GET")) {
    return null;
  }

  const fetchSite = request.headers.get("sec-fetch-site")?.trim().toLowerCase();
  if (fetchSite === "cross-site") {
    return NextResponse.json(
      { error: "Cross-site request blocked" },
      { status: 403, headers: { "Cache-Control": "no-store" } }
    );
  }

  const origin = request.headers.get("origin")?.trim();
  if (origin) {
    if (!isAllowedOrigin(origin, request)) {
      return NextResponse.json(
        { error: "Cross-origin request blocked" },
        { status: 403, headers: { "Cache-Control": "no-store" } }
      );
    }
    return null;
  }

  const referer = request.headers.get("referer")?.trim();
  if (referer) {
    if (!isAllowedOrigin(referer, request)) {
      return NextResponse.json(
        { error: "Cross-origin referer blocked" },
        { status: 403, headers: { "Cache-Control": "no-store" } }
      );
    }
  }

  return null;
}

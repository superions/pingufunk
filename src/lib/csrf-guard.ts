import { NextRequest, NextResponse } from "next/server";
import { getPublicUrl } from "./env";
import { isTrustedProxyRequestFromEnv, type ProxyTrustOptions } from "./ui-auth";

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

function buildAllowedOrigins(request: NextRequest, options?: ProxyTrustOptions): Set<string> {
  const allowed = new Set<string>();
  const trustProxy = Boolean(options?.trustProxy);

  const nextOrigin = parseHttpOrigin(request.nextUrl.origin);
  if (nextOrigin) allowed.add(nextOrigin);

  const forwardedProto = trustProxy
    ? rightmostHeaderValue(request.headers.get("x-forwarded-proto"))?.toLowerCase()
    : null;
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
    trustProxy ? rightmostHeaderValue(request.headers.get("x-forwarded-host")) : null,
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
 * Determine whether a browser-supplied Origin/Referer URL matches the active request host,
 * explicitly configured `PINGUFUNK_PUBLIC_URL`, or (only when `trustProxy` is verified)
 * rightmost reverse-proxy forwarding headers.
 */
export function isAllowedOrigin(
  candidateUrl: string,
  request: NextRequest,
  options?: ProxyTrustOptions
): boolean {
  const candidateOrigin = parseHttpOrigin(candidateUrl);
  if (!candidateOrigin) return false;
  return buildAllowedOrigins(request, options).has(candidateOrigin);
}

/**
 * Default-active CSRF origin guard for mutating API routes (including SAB GET mutations when `includeGet` is set).
 * - Rejects `Sec-Fetch-Site: cross-site` immediately with 403.
 * - Ignores `X-Forwarded-Host` and `X-Forwarded-Proto` unless the request carries a verified
 *   `PINGUFUNK_FORWARD_AUTH_SECRET(_FILE)` trust header (or caller explicitly specifies `trustProxy`).
 * - Direct server/CLI calls without browser origin headers remain permitted.
 */
export async function checkCsrfOrigin(
  request: NextRequest,
  options?: { includeGet?: boolean; trustProxy?: boolean }
): Promise<NextResponse | null> {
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
  const referer = request.headers.get("referer")?.trim();
  if (!origin && !referer) {
    return null;
  }

  const trustProxy =
    options?.trustProxy !== undefined
      ? options.trustProxy
      : await isTrustedProxyRequestFromEnv(request);

  if (origin) {
    if (!isAllowedOrigin(origin, request, { trustProxy })) {
      return NextResponse.json(
        { error: "Cross-origin request blocked" },
        { status: 403, headers: { "Cache-Control": "no-store" } }
      );
    }
    return null;
  }

  if (referer && !isAllowedOrigin(referer, request, { trustProxy })) {
    return NextResponse.json(
      { error: "Cross-origin referer blocked" },
      { status: 403, headers: { "Cache-Control": "no-store" } }
    );
  }

  return null;
}

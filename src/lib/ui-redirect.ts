/**
 * Client-safe post-login redirect sanitizer shared by Next.js proxy and `/login`.
 * Rejects protocol-relative URLs, backslashes, ASCII control chars (which WHATWG
 * URL parsing strips before resolving `//evil.example`), external origins, and
 * auth/API loop targets.
 */
export function sanitizeNextPath(raw: string | null | undefined): string {
  if (!raw) return "/";
  const trimmed = raw.trim();
  if (!trimmed.startsWith("/") || trimmed.startsWith("//") || trimmed.startsWith("/\\")) {
    return "/";
  }
  if (/[\x00-\x1f\x7f\\]/.test(trimmed)) {
    return "/";
  }
  try {
    const parsed = new URL(trimmed, "http://pingufunk.invalid");
    if (parsed.origin !== "http://pingufunk.invalid") {
      return "/";
    }
    const normalizedPath =
      parsed.pathname.length > 1 ? parsed.pathname.replace(/\/+$/, "") || "/" : parsed.pathname;
    if (
      normalizedPath === "/login" ||
      normalizedPath.startsWith("/login/") ||
      normalizedPath === "/api" ||
      normalizedPath.startsWith("/api/")
    ) {
      return "/";
    }
  } catch {
    return "/";
  }
  return trimmed;
}

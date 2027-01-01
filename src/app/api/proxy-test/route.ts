import { NextRequest, NextResponse } from "next/server";
import { withApiHandler } from "@/lib/api-handler";
import { describeError, logger } from "@/lib/logger";
import type { ProxyScope } from "@/lib/proxy-routing";
import { testProxy, testYtdlp } from "@/lib/ytdlp-binary";

const ALLOWED_SCOPES = new Set<ProxyScope>(["default", "orf", "srf", "youtube"]);

// POST /api/proxy-test - Read-only proxy connection test (never auto-installs yt-dlp; usable in maintenance mode)
export const POST = withApiHandler({ scope: "ProxyTest", csrf: true }, async ({ request }) => {
  try {
    let scope: ProxyScope | undefined;
    const text = await (request as NextRequest).text();
    if (text.trim()) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch {
        return NextResponse.json(
          { success: false, error: "Ungültiger Anfragekörper." },
          { status: 400 }
        );
      }
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        return NextResponse.json(
          { success: false, error: "Ungültiger Anfragekörper." },
          { status: 400 }
        );
      }
      const rawScope = (parsed as { scope?: unknown }).scope;
      if (rawScope !== undefined) {
        if (typeof rawScope !== "string" || !ALLOWED_SCOPES.has(rawScope as ProxyScope)) {
          return NextResponse.json(
            { success: false, error: "Ungültiger Proxy-Bereich." },
            { status: 400 }
          );
        }
        scope = rawScope as ProxyScope;
      }
    }
    const ytdlpResult = await testYtdlp({ allowInstall: false });
    if (!ytdlpResult.success) {
      return NextResponse.json({
        success: false,
        error: `yt-dlp not available: ${ytdlpResult.error}`,
      });
    }
    const effectiveScope: ProxyScope = scope ?? "default";
    const testUrl =
      effectiveScope === "orf"
        ? "https://on.orf.at"
        : effectiveScope === "youtube"
          ? "https://www.youtube.com"
          : "https://www.srf.ch";
    const proxyResult = await testProxy(testUrl, { allowInstall: false, scope: effectiveScope });
    return NextResponse.json(proxyResult);
  } catch (error) {
    logger.error("ProxyTest", "Proxy test failed", describeError(error));
    return NextResponse.json({ success: false, error: "Proxy test failed" }, { status: 500 });
  }
});

// GET /api/proxy-test - Strictly read-only yt-dlp availability check
export const GET = withApiHandler({ scope: "ProxyTest" }, async () => {
  try {
    const result = await testYtdlp({ allowInstall: false });
    return NextResponse.json(result);
  } catch (error) {
    logger.error("ProxyTest", "yt-dlp test failed", describeError(error));
    return NextResponse.json({ success: false, error: "yt-dlp test failed" }, { status: 500 });
  }
});

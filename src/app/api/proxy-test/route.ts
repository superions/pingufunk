import { NextResponse } from "next/server";
import { withApiHandler } from "@/lib/api-handler";
import { CredentialConfigurationError } from "@/lib/credential-settings";
import { ProxyConfigurationError, type ProxyScope } from "@/lib/http-transport";
import { describeError, logger } from "@/lib/logger";
import { testProxy, testYtdlp } from "@/lib/ytdlp-binary";

const ALLOWED_PROXY_TEST_SCOPES = new Set<ProxyScope>(["default", "orf", "srf", "youtube"]);

async function parseOptionalProxyScope(
  request: Request
): Promise<{ ok: true; scope?: ProxyScope } | { ok: false; error: string }> {
  const rawBody = await request.text();
  if (!rawBody.trim()) return { ok: true };
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawBody);
  } catch {
    return { ok: false, error: "Ungültiger JSON-Body." };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ok: false, error: "Ungültiger JSON-Body." };
  }
  const scopeRaw = (parsed as Record<string, unknown>).scope;
  if (scopeRaw === undefined) return { ok: true };
  if (typeof scopeRaw !== "string" || !ALLOWED_PROXY_TEST_SCOPES.has(scopeRaw as ProxyScope)) {
    return {
      ok: false,
      error: "Ungültiger Proxy-Bereich (erwartet default, orf, srf oder youtube).",
    };
  }
  return { ok: true, scope: scopeRaw as ProxyScope };
}

// POST /api/proxy-test - Read-only proxy connection test (never auto-installs yt-dlp; usable in maintenance mode)
export const POST = withApiHandler({ scope: "ProxyTest", csrf: true }, async ({ request }) => {
  const parsedScope = await parseOptionalProxyScope(request);
  if (!parsedScope.ok) {
    return NextResponse.json({ success: false, error: parsedScope.error }, { status: 400 });
  }

  try {
    const ytdlpResult = await testYtdlp({ allowInstall: false });
    if (!ytdlpResult.success) {
      return NextResponse.json({
        success: false,
        error: `yt-dlp nicht verfügbar: ${ytdlpResult.error}`,
      });
    }
    const proxyResult = await testProxy(undefined, {
      allowInstall: false,
      ...(parsedScope.scope ? { scope: parsedScope.scope } : {}),
    });
    return NextResponse.json(proxyResult);
  } catch (error) {
    if (error instanceof ProxyConfigurationError) {
      return NextResponse.json({
        success: false,
        ...(parsedScope.scope ? { scope: parsedScope.scope } : {}),
        error: error.safeMessage,
      });
    }
    if (error instanceof CredentialConfigurationError) {
      return NextResponse.json({
        success: false,
        ...(parsedScope.scope ? { scope: parsedScope.scope } : {}),
        error: "Proxy-Secret-Konfiguration ist ungültig.",
      });
    }
    logger.error("ProxyTest", "Proxy test failed", describeError(error));
    return NextResponse.json(
      { success: false, error: "Proxy-Test fehlgeschlagen." },
      { status: 500 }
    );
  }
});

// GET /api/proxy-test - Strictly read-only yt-dlp availability check
export const GET = withApiHandler({ scope: "ProxyTest" }, async () => {
  try {
    const result = await testYtdlp({ allowInstall: false });
    return NextResponse.json(result);
  } catch (error) {
    logger.error("ProxyTest", "yt-dlp test failed", describeError(error));
    return NextResponse.json(
      { success: false, error: "yt-dlp-Prüfung fehlgeschlagen." },
      { status: 500 }
    );
  }
});

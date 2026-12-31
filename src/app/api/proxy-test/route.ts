import { NextResponse } from "next/server";
import { withApiHandler } from "@/lib/api-handler";
import { describeError, logger } from "@/lib/logger";
import { testProxy, testYtdlp } from "@/lib/ytdlp-binary";

// POST /api/proxy-test - Read-only proxy connection test (never auto-installs yt-dlp; usable in maintenance mode)
export const POST = withApiHandler({ scope: "ProxyTest", csrf: true }, async () => {
  try {
    const ytdlpResult = await testYtdlp({ allowInstall: false });
    if (!ytdlpResult.success) {
      return NextResponse.json({
        success: false,
        error: `yt-dlp not available: ${ytdlpResult.error}`,
      });
    }
    const proxyResult = await testProxy(undefined, { allowInstall: false });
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

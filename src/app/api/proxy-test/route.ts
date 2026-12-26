import { NextResponse } from "next/server";
import { withApiHandler } from "@/lib/api-handler";
import { describeError, logger } from "@/lib/logger";
import { testProxy, testYtdlp } from "@/lib/ytdlp-binary";

// POST /api/proxy-test - Read-only proxy connection test (usable in maintenance mode)
export const POST = withApiHandler({ scope: "ProxyTest", csrf: true }, async () => {
  try {
    const ytdlpResult = await testYtdlp();
    if (!ytdlpResult.success) {
      return NextResponse.json({
        success: false,
        error: `yt-dlp not available: ${ytdlpResult.error}`,
      });
    }
    const proxyResult = await testProxy();
    return NextResponse.json(proxyResult);
  } catch (error) {
    logger.error("ProxyTest", "Proxy test failed", describeError(error));
    return NextResponse.json({ success: false, error: "Proxy test failed" }, { status: 500 });
  }
});

// GET /api/proxy-test - Get yt-dlp status
export const GET = withApiHandler({ scope: "ProxyTest" }, async () => {
  try {
    const result = await testYtdlp();
    return NextResponse.json(result);
  } catch (error) {
    logger.error("ProxyTest", "yt-dlp test failed", describeError(error));
    return NextResponse.json({ success: false, error: "yt-dlp test failed" }, { status: 500 });
  }
});

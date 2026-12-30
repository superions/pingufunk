import { NextResponse } from "next/server";
import { withApiHandler } from "@/lib/api-handler";
import { describeError, logger } from "@/lib/logger";
import {
  getForwardAuthConfig,
  getUiAuthConfig,
  isHttpsRequest,
  isTrustedProxyRequest,
  parseAndVerifyUiSessionToken,
  UI_SESSION_COOKIE_NAME,
} from "@/lib/ui-auth";
import { getUiSessionEpoch, revokeUiSessions } from "@/lib/ui-session-revocation";
import { writesEnabled } from "@/lib/write-gate";

function clearSessionCookie(response: NextResponse, secure: boolean): NextResponse {
  response.cookies.set(UI_SESSION_COOKIE_NAME, "", {
    httpOnly: true,
    sameSite: "lax",
    secure,
    path: "/",
    maxAge: 0,
  });
  return response;
}

export const POST = withApiHandler({ scope: "Auth", csrf: true }, async ({ request }) => {
  const [auth, forwardAuth] = await Promise.all([getUiAuthConfig(), getForwardAuthConfig()]);
  const trustProxy = isTrustedProxyRequest(request, forwardAuth);
  const secureCookie = isHttpsRequest(request, { trustProxy });

  if (auth.state !== "enabled") {
    return clearSessionCookie(
      NextResponse.json({ success: true, serverRevoked: false }),
      secureCookie
    );
  }

  // Only a currently valid session cookie may bump the server-side revocation epoch,
  // preventing unauthenticated callers from logging out active administrators.
  const token = request.cookies.get(UI_SESSION_COOKIE_NAME)?.value;
  const parsed = parseAndVerifyUiSessionToken(token, auth.password);
  if (!parsed.valid) {
    return clearSessionCookie(
      NextResponse.json({ success: true, serverRevoked: false }),
      secureCookie
    );
  }

  if (!writesEnabled()) {
    logger.info("Auth", "Web UI cookie cleared in read-only mode (server session epoch unchanged)");
    return clearSessionCookie(
      NextResponse.json({
        success: true,
        serverRevoked: false,
        readOnly: true,
        notice:
          "Sitzungs-Cookie wurde entfernt; serverseitiger Sitzungswiderruf ist im Lesemodus deaktiviert.",
      }),
      secureCookie
    );
  }

  try {
    const currentEpoch = await getUiSessionEpoch();
    if (parsed.epoch < currentEpoch) {
      return clearSessionCookie(
        NextResponse.json({ success: true, serverRevoked: false }),
        secureCookie
      );
    }
    const revoked = await revokeUiSessions();
    logger.info("Auth", "Web UI session epoch revoked", { epoch: revoked.epoch });
    return clearSessionCookie(
      NextResponse.json({ success: true, serverRevoked: revoked.persisted }),
      secureCookie
    );
  } catch (error) {
    logger.error("Auth", "Failed to revoke Web UI session epoch", describeError(error));
    return clearSessionCookie(
      NextResponse.json(
        {
          success: false,
          serverRevoked: false,
          error: "Serverseitiger Sitzungswiderruf fehlgeschlagen.",
        },
        { status: 503 }
      ),
      secureCookie
    );
  }
});

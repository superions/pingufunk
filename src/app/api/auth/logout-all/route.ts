import { NextResponse } from "next/server";
import { withApiHandler } from "@/lib/api-handler";
import { logger } from "@/lib/logger";
import {
  getUiAuthConfig,
  isHttpsRequest,
  UI_SESSION_COOKIE_NAME,
  verifyUiSessionToken,
} from "@/lib/ui-auth";
import {
  getUiSessionEpoch,
  revokeAllUiSessions,
  UiSessionEpochUnavailableError,
} from "@/lib/ui-session-revocation";
import { writesEnabled } from "@/lib/write-gate";

/**
 * Revoke all active Web-UI session cookies server-side by advancing the monotonic
 * epoch in `Config["internal.uiSessionEpoch.v1"]` and clearing the caller's cookie.
 *
 * Because `/api/auth/*` is exempt from `src/proxy.ts`, this route explicitly authenticates
 * the caller's current session cookie BEFORE checking the write gate or mutating state.
 */
export const POST = withApiHandler({ scope: "Auth", csrf: true }, async ({ request }) => {
  const auth = await getUiAuthConfig();
  if (auth.state === "disabled") {
    return NextResponse.json({ success: true, enabled: false });
  }
  if (auth.state === "misconfigured") {
    return NextResponse.json(
      { error: "Web-UI-Authentifizierung ist fehlkonfiguriert." },
      { status: 503 }
    );
  }

  let currentEpoch: number;
  try {
    currentEpoch = await getUiSessionEpoch({ bypassCache: true });
  } catch (error) {
    if (error instanceof UiSessionEpochUnavailableError) {
      return NextResponse.json(
        { error: "Sitzungsstatus derzeit nicht verfügbar." },
        { status: 503 }
      );
    }
    throw error;
  }

  const token = request.cookies.get(UI_SESSION_COOKIE_NAME)?.value;
  if (!verifyUiSessionToken(token, auth.password, Date.now(), currentEpoch)) {
    return NextResponse.json({ error: "Authentifizierung erforderlich." }, { status: 401 });
  }

  if (!writesEnabled()) {
    return NextResponse.json(
      {
        error:
          "Wartungsmodus aktiv: Schreibvorgänge sind deaktiviert (PINGUFUNK_WRITES_ENABLED=0).",
      },
      { status: 503 }
    );
  }

  await revokeAllUiSessions();
  logger.info("Auth", "Revoked all active Web-UI sessions");

  const response = NextResponse.json({ success: true, enabled: true });
  response.cookies.set(UI_SESSION_COOKIE_NAME, "", {
    httpOnly: true,
    sameSite: "lax",
    secure: isHttpsRequest(request),
    path: "/",
    maxAge: 0,
  });
  return response;
});

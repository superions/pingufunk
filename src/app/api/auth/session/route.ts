import { NextResponse } from "next/server";
import { withApiHandler } from "@/lib/api-handler";
import { getUiAuthConfig, UI_SESSION_COOKIE_NAME, verifyUiSessionToken } from "@/lib/ui-auth";
import { getUiSessionEpoch, UiSessionEpochUnavailableError } from "@/lib/ui-session-revocation";

export const GET = withApiHandler({ scope: "Auth" }, async ({ request }) => {
  const auth = await getUiAuthConfig();

  if (auth.state === "disabled") {
    return NextResponse.json({ enabled: false, authenticated: true, status: "missing" });
  }

  if (auth.state === "misconfigured") {
    return NextResponse.json(
      {
        enabled: true,
        authenticated: false,
        status: "invalid",
        error: "Web UI authentication is misconfigured",
      },
      { status: 503 }
    );
  }

  let sessionEpoch: number;
  try {
    sessionEpoch = await getUiSessionEpoch();
  } catch (error) {
    if (error instanceof UiSessionEpochUnavailableError) {
      return NextResponse.json(
        {
          enabled: true,
          authenticated: false,
          status: "present",
          error: "Web UI session state is temporarily unavailable",
        },
        { status: 503 }
      );
    }
    throw error;
  }

  const token = request.cookies.get(UI_SESSION_COOKIE_NAME)?.value;
  const authenticated = verifyUiSessionToken(token, auth.password, Date.now(), sessionEpoch);
  return NextResponse.json({ enabled: true, authenticated, status: "present" });
});

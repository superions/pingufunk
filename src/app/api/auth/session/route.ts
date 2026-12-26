import { NextResponse } from "next/server";
import { withApiHandler } from "@/lib/api-handler";
import { getUiAuthConfig, UI_SESSION_COOKIE_NAME, verifyUiSessionToken } from "@/lib/ui-auth";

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

  const token = request.cookies.get(UI_SESSION_COOKIE_NAME)?.value;
  const authenticated = verifyUiSessionToken(token, auth.password);
  return NextResponse.json({ enabled: true, authenticated, status: "present" });
});

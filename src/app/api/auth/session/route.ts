import { NextRequest, NextResponse } from "next/server";
import { getUiAuthConfig, UI_SESSION_COOKIE_NAME, verifyUiSessionToken } from "@/lib/ui-auth";

export async function GET(request: NextRequest): Promise<NextResponse> {
  const auth = await getUiAuthConfig();

  if (auth.state === "disabled") {
    return NextResponse.json(
      { enabled: false, authenticated: true, status: "missing" },
      { headers: { "Cache-Control": "no-store" } }
    );
  }

  if (auth.state === "misconfigured") {
    return NextResponse.json(
      {
        enabled: true,
        authenticated: false,
        status: "invalid",
        error: "Web UI authentication is misconfigured",
      },
      { status: 503, headers: { "Cache-Control": "no-store" } }
    );
  }

  const token = request.cookies.get(UI_SESSION_COOKIE_NAME)?.value;
  const authenticated = verifyUiSessionToken(token, auth.password);
  return NextResponse.json(
    { enabled: true, authenticated, status: "present" },
    { headers: { "Cache-Control": "no-store" } }
  );
}

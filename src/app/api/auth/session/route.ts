import { NextResponse } from "next/server";
import { withApiHandler } from "@/lib/api-handler";
import {
  extractTrustedForwardAuthUser,
  getForwardAuthConfig,
  getUiAuthConfig,
  parseAndVerifyUiSessionToken,
  UI_SESSION_COOKIE_NAME,
} from "@/lib/ui-auth";
import { getUiSessionEpoch } from "@/lib/ui-session-revocation";

export const GET = withApiHandler({ scope: "Auth" }, async ({ request }) => {
  const [auth, forwardAuth] = await Promise.all([getUiAuthConfig(), getForwardAuthConfig()]);

  if (auth.state === "misconfigured" || forwardAuth.state === "misconfigured") {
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

  if (auth.state === "disabled" && forwardAuth.state === "disabled") {
    return NextResponse.json({
      enabled: false,
      authenticated: true,
      status: "missing",
      mode: "none",
    });
  }

  if (auth.state !== "enabled") {
    const authenticated = Boolean(extractTrustedForwardAuthUser(request, forwardAuth));
    return NextResponse.json({
      enabled: true,
      authenticated,
      status: "present",
      mode: "forward-auth",
    });
  }

  const token = request.cookies.get(UI_SESSION_COOKIE_NAME)?.value;
  const parsed = parseAndVerifyUiSessionToken(token, auth.password);
  if (!parsed.valid) {
    return NextResponse.json({
      enabled: true,
      authenticated: false,
      status: "present",
      mode: "password",
    });
  }

  let minEpoch: number;
  try {
    minEpoch = await getUiSessionEpoch();
  } catch {
    return NextResponse.json(
      {
        enabled: true,
        authenticated: false,
        status: "invalid",
        error: "Web UI session verification is temporarily unavailable",
      },
      { status: 503 }
    );
  }

  return NextResponse.json({
    enabled: true,
    authenticated: parsed.epoch >= minEpoch,
    status: "present",
    mode: "password",
  });
});

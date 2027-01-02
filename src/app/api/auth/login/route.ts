import { NextResponse } from "next/server";
import { withApiHandler } from "@/lib/api-handler";
import {
  checkLoginRateLimit,
  clearLoginFailures,
  createUiSessionToken,
  getUiAuthConfig,
  isHttpsRequest,
  loginClientKey,
  recordLoginFailure,
  UI_SESSION_COOKIE_NAME,
  UI_SESSION_TTL_SECONDS,
  verifyUiPassword,
} from "@/lib/ui-auth";
import { getUiSessionEpoch, UiSessionEpochUnavailableError } from "@/lib/ui-session-revocation";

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

  const clientKey = loginClientKey(request);
  const rate = checkLoginRateLimit(clientKey);
  if (!rate.allowed) {
    return NextResponse.json(
      { error: "Zu viele fehlgeschlagene Anmeldeversuche. Bitte später erneut versuchen." },
      {
        status: 429,
        headers: { "Retry-After": String(rate.retryAfterSeconds) },
      }
    );
  }

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "Ungültiger Anfragekörper." }, { status: 400 });
  }

  if (
    !body ||
    typeof body !== "object" ||
    Array.isArray(body) ||
    typeof (body as Record<string, unknown>).password !== "string"
  ) {
    return NextResponse.json({ error: "Passwort erforderlich" }, { status: 400 });
  }

  const candidate = (body as { password: string }).password;
  if (!verifyUiPassword(candidate, auth.password)) {
    recordLoginFailure(clientKey);
    return NextResponse.json({ error: "Ungültiges Passwort" }, { status: 401 });
  }

  let sessionEpoch: number;
  try {
    sessionEpoch = await getUiSessionEpoch({ bypassCache: true });
  } catch (error) {
    if (error instanceof UiSessionEpochUnavailableError) {
      return NextResponse.json(
        { error: "Sitzungsstatus derzeit nicht verfügbar." },
        { status: 503 }
      );
    }
    throw error;
  }

  clearLoginFailures(clientKey);
  const token = createUiSessionToken(auth.password, Date.now(), sessionEpoch);
  const response = NextResponse.json({ success: true, enabled: true });
  response.cookies.set(UI_SESSION_COOKIE_NAME, token, {
    httpOnly: true,
    sameSite: "lax",
    secure: isHttpsRequest(request),
    path: "/",
    maxAge: UI_SESSION_TTL_SECONDS,
  });
  return response;
});

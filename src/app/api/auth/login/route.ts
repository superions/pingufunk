import { NextResponse } from "next/server";
import { recordActivity } from "@/lib/activity-log";
import { withApiHandler } from "@/lib/api-handler";
import { describeError, logger } from "@/lib/logger";
import { notifyAuthLockout } from "@/lib/notifications";
import {
  checkLoginRateLimit,
  clearLoginFailures,
  createUiSessionToken,
  getForwardAuthConfig,
  getUiAuthConfig,
  isHttpsRequest,
  isTrustedProxyRequest,
  loginClientKey,
  recordLoginFailure,
  UI_SESSION_COOKIE_NAME,
  UI_SESSION_TTL_SECONDS,
  verifyUiPassword,
} from "@/lib/ui-auth";
import { getUiSessionEpoch } from "@/lib/ui-session-revocation";

export const POST = withApiHandler({ scope: "Auth", csrf: true }, async ({ request }) => {
  const [auth, forwardAuth] = await Promise.all([getUiAuthConfig(), getForwardAuthConfig()]);
  if (auth.state === "misconfigured" || forwardAuth.state === "misconfigured") {
    return NextResponse.json(
      { error: "Web-UI-Authentifizierung ist fehlkonfiguriert." },
      { status: 503 }
    );
  }
  if (auth.state === "disabled" && forwardAuth.state === "enabled") {
    return NextResponse.json(
      { error: "Anmeldung erfolgt ausschließlich über Reverse-Proxy Forward-Auth." },
      { status: 403 }
    );
  }
  if (auth.state === "disabled") {
    return NextResponse.json({ success: true, enabled: false });
  }

  const trustProxy = isTrustedProxyRequest(request, forwardAuth);
  const clientKey = loginClientKey(request, { trustProxy });
  const rate = checkLoginRateLimit(clientKey);
  if (!rate.allowed) {
    logger.warn("Auth", "Web UI login blocked by rate limit", {
      client: clientKey,
      retryAfterSeconds: rate.retryAfterSeconds,
    });
    recordActivity({
      category: "error",
      type: "auth.login_lockout",
      target: clientKey,
      outcome: "error",
      errorCode: "HTTP_429",
      detail: `Anmeldung wegen zu vieler Fehlversuche gesperrt (${rate.retryAfterSeconds}s)`,
    });
    void notifyAuthLockout({ clientKey, retryAfterSeconds: rate.retryAfterSeconds });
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
    const failure = recordLoginFailure(clientKey);
    logger.warn("Auth", "Web UI login failed", {
      client: clientKey,
      failures: failure.count,
    });
    recordActivity({
      category: "error",
      type: "auth.login_failed",
      target: clientKey,
      outcome: "error",
      errorCode: "HTTP_401",
      detail: `Fehlgeschlagener Web-UI-Anmeldeversuch (${failure.count})`,
    });
    return NextResponse.json({ error: "Ungültiges Passwort" }, { status: 401 });
  }

  let epoch: number;
  try {
    epoch = await getUiSessionEpoch();
  } catch (error) {
    logger.error("Auth", "Failed to read Web UI session epoch during login", describeError(error));
    return NextResponse.json(
      { error: "Sitzungsspeicher derzeit nicht verfügbar." },
      { status: 503 }
    );
  }

  clearLoginFailures(clientKey);
  const token = createUiSessionToken(auth.password, { epoch });
  const response = NextResponse.json({ success: true, enabled: true });
  response.cookies.set(UI_SESSION_COOKIE_NAME, token, {
    httpOnly: true,
    sameSite: "lax",
    secure: isHttpsRequest(request, { trustProxy }),
    path: "/",
    maxAge: UI_SESSION_TTL_SECONDS,
  });
  return response;
});

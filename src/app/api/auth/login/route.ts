import { NextRequest, NextResponse } from "next/server";
import { checkCsrfOrigin } from "@/lib/csrf-guard";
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

export async function POST(request: NextRequest): Promise<NextResponse> {
  const csrfBlocked = checkCsrfOrigin(request);
  if (csrfBlocked) return csrfBlocked;

  const auth = await getUiAuthConfig();
  if (auth.state === "disabled") {
    return NextResponse.json(
      { success: true, enabled: false },
      { headers: { "Cache-Control": "no-store" } }
    );
  }
  if (auth.state === "misconfigured") {
    return NextResponse.json(
      { error: "Web UI authentication is misconfigured" },
      { status: 503, headers: { "Cache-Control": "no-store" } }
    );
  }

  const clientKey = loginClientKey(request);
  const rate = checkLoginRateLimit(clientKey);
  if (!rate.allowed) {
    return NextResponse.json(
      { error: "Zu viele fehlgeschlagene Anmeldeversuche. Bitte später erneut versuchen." },
      {
        status: 429,
        headers: {
          "Cache-Control": "no-store",
          "Retry-After": String(rate.retryAfterSeconds),
        },
      }
    );
  }

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json(
      { error: "Invalid request body" },
      { status: 400, headers: { "Cache-Control": "no-store" } }
    );
  }

  if (
    !body ||
    typeof body !== "object" ||
    Array.isArray(body) ||
    typeof (body as Record<string, unknown>).password !== "string"
  ) {
    return NextResponse.json(
      { error: "Passwort erforderlich" },
      { status: 400, headers: { "Cache-Control": "no-store" } }
    );
  }

  const candidate = (body as { password: string }).password;
  if (!verifyUiPassword(candidate, auth.password)) {
    recordLoginFailure(clientKey);
    return NextResponse.json(
      { error: "Ungültiges Passwort" },
      { status: 401, headers: { "Cache-Control": "no-store" } }
    );
  }

  clearLoginFailures(clientKey);
  const token = createUiSessionToken(auth.password);
  const response = NextResponse.json(
    { success: true, enabled: true },
    { headers: { "Cache-Control": "no-store" } }
  );
  response.cookies.set(UI_SESSION_COOKIE_NAME, token, {
    httpOnly: true,
    sameSite: "lax",
    secure: isHttpsRequest(request),
    path: "/",
    maxAge: UI_SESSION_TTL_SECONDS,
  });
  return response;
}

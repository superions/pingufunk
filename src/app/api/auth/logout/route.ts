import { NextRequest, NextResponse } from "next/server";
import { checkCsrfOrigin } from "@/lib/csrf-guard";
import { isHttpsRequest, UI_SESSION_COOKIE_NAME } from "@/lib/ui-auth";

export async function POST(request: NextRequest): Promise<NextResponse> {
  const csrfBlocked = checkCsrfOrigin(request);
  if (csrfBlocked) return csrfBlocked;

  const response = NextResponse.json(
    { success: true },
    { headers: { "Cache-Control": "no-store" } }
  );
  response.cookies.set(UI_SESSION_COOKIE_NAME, "", {
    httpOnly: true,
    sameSite: "lax",
    secure: isHttpsRequest(request),
    path: "/",
    maxAge: 0,
  });
  return response;
}

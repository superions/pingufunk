import { NextResponse } from "next/server";
import { withApiHandler } from "@/lib/api-handler";
import { isHttpsRequest, UI_SESSION_COOKIE_NAME } from "@/lib/ui-auth";

export const POST = withApiHandler({ scope: "Auth", csrf: true }, async ({ request }) => {
  const response = NextResponse.json({ success: true });
  response.cookies.set(UI_SESSION_COOKIE_NAME, "", {
    httpOnly: true,
    sameSite: "lax",
    secure: isHttpsRequest(request),
    path: "/",
    maxAge: 0,
  });
  return response;
});

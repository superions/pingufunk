import { NextRequest, NextResponse } from "next/server";
import { checkCsrfOrigin } from "@/lib/csrf-guard";
import { sendTestNotification } from "@/lib/notifications";

export async function POST(request: NextRequest): Promise<NextResponse> {
  const csrfBlocked = checkCsrfOrigin(request);
  if (csrfBlocked) return csrfBlocked;

  const result = await sendTestNotification();
  return NextResponse.json(result, {
    status: result.ok ? 200 : 400,
    headers: { "Cache-Control": "no-store" },
  });
}

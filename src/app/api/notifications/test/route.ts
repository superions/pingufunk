import { NextResponse } from "next/server";
import { withApiHandler } from "@/lib/api-handler";
import { sendTestNotification } from "@/lib/notifications";

export const POST = withApiHandler({ scope: "Notifications", csrf: true }, async () => {
  const result = await sendTestNotification();
  return NextResponse.json(result, { status: result.ok ? 200 : 400 });
});

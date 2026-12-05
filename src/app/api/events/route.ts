import { NextRequest, NextResponse } from "next/server";
import { createLiveEventsResponse } from "@/lib/live-events";

export const dynamic = "force-dynamic";

export function GET(request: NextRequest): Response {
  const streamResponse = createLiveEventsResponse(request.signal);
  if (!streamResponse) {
    return NextResponse.json(
      { error: "Maximale Anzahl aktiver Event-Stream-Verbindungen erreicht." },
      { status: 503, headers: { "Cache-Control": "no-store" } }
    );
  }
  return streamResponse;
}

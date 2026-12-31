import { NextResponse } from "next/server";
import { withApiHandler } from "@/lib/api-handler";
import { prisma } from "@/lib/db";

// GET /api/shows - Fetch all cached shows
export const GET = withApiHandler(
  { scope: "Shows", errorMessage: "Gespeicherte Serien konnten nicht geladen werden." },
  async () => {
    const shows = await prisma.tvdbSeries.findMany({
      orderBy: { name: "asc" },
      include: {
        _count: {
          select: { episodes: true },
        },
      },
    });

    return NextResponse.json(shows);
  }
);

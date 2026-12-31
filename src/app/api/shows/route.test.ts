import { beforeEach, describe, expect, it, vi } from "vitest";

const { findManyMock } = vi.hoisted(() => ({
  findManyMock: vi.fn(),
}));

vi.mock("@/lib/db", () => ({
  prisma: {
    tvdbSeries: {
      findMany: findManyMock,
    },
  },
}));

import { GET } from "./route";

describe("/api/shows route", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("returns cached series ordered alphabetically with episode counts", async () => {
    const rows = [
      { id: 1, name: "Die Sendung mit der Maus", _count: { episodes: 12 } },
      { id: 2, name: "Tatort", _count: { episodes: 40 } },
    ];
    findManyMock.mockResolvedValueOnce(rows);

    const res = await GET();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(rows);
    expect(findManyMock).toHaveBeenCalledWith({
      orderBy: { name: "asc" },
      include: { _count: { select: { episodes: true } } },
    });
  });

  it("returns redacted 500 JSON when database lookup fails", async () => {
    findManyMock.mockRejectedValueOnce(
      new Error("postgresql://pingufunk:supersecret@db:5432/pingufunk")
    );

    const res = await GET();
    expect(res.status).toBe(500);
    const body = (await res.json()) as { error: string };
    expect(body).toEqual({ error: "Gespeicherte Serien konnten nicht geladen werden." });
    expect(body.error).not.toContain("supersecret");
  });
});

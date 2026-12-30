import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const { readBoundedProcessMock, configCountMock, getWorkerRuntimeStateMock } = vi.hoisted(() => ({
  readBoundedProcessMock: vi.fn(),
  configCountMock: vi.fn(),
  getWorkerRuntimeStateMock: vi.fn(() => ({
    state: "idle",
    configuredConcurrency: 2,
    exclusiveOwnership: "held",
  })),
}));

vi.mock("@/server/bounded-process", () => ({
  readBoundedProcess: readBoundedProcessMock,
}));

vi.mock("@/server/download-manager", () => ({
  getWorkerRuntimeState: getWorkerRuntimeStateMock,
}));

vi.mock("@/lib/db", () => ({
  prisma: {
    config: {
      count: configCountMock,
    },
  },
}));

import { bumpDatabaseRuntimeGeneration } from "@/lib/database-identity";
import { GET } from "./route";

describe("/api/health route + runtime-readiness", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.unstubAllEnvs();
    bumpDatabaseRuntimeGeneration();
    configCountMock.mockResolvedValue(12);
    readBoundedProcessMock.mockResolvedValue({ state: "ok", output: "sqlite schema ready\n" });
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("returns 200 live probe without touching DB and rejects unknown modes with 400", async () => {
    const liveRes = await GET(new NextRequest("http://localhost:3000/api/health?mode=live"));
    expect(liveRes.status).toBe(200);
    expect(liveRes.headers.get("cache-control")).toBe("no-store");
    expect(await liveRes.json()).toEqual({ liveness: "alive" });
    expect(configCountMock).not.toHaveBeenCalled();
    expect(readBoundedProcessMock).not.toHaveBeenCalled();

    const badRes = await GET(new NextRequest("http://localhost:3000/api/health?mode=invalid"));
    expect(badRes.status).toBe(400);
    expect(badRes.headers.get("cache-control")).toBe("no-store");
    expect(await badRes.json()).toEqual({ error: "Invalid health mode" });
  });

  it("caches compatible schema readiness, deduplicates concurrent probes, and enforces maintenance worker state", async () => {
    vi.stubEnv("PINGUFUNK_WRITES_ENABLED", "0");

    let resolveCheck!: (val: { state: "ok"; output: string }) => void;
    readBoundedProcessMock.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveCheck = resolve;
        })
    );

    const req1 = GET(new NextRequest("http://localhost:3000/api/health?mode=ready"));
    const req2 = GET(new NextRequest("http://localhost:3000/api/health"));
    resolveCheck({ state: "ok", output: "postgresql schema ready\n" });

    const [res1, res2] = await Promise.all([req1, req2]);
    expect(res1.status).toBe(200);
    expect(res2.status).toBe(200);
    expect(readBoundedProcessMock).toHaveBeenCalledTimes(1);
    expect(await res1.json()).toEqual({
      liveness: "alive",
      schema: { ready: true, state: "compatible" },
      writesEnabled: false,
      worker: {
        state: "disabled",
        configuredConcurrency: 2,
        exclusiveOwnership: "held",
      },
    });

    // Verified schema readiness stays latched even well past the old 10s TTL (0 extra child spawns),
    // while every probe still executes the lightweight live DB availability query.
    vi.useFakeTimers();
    try {
      vi.advanceTimersByTime(60 * 60 * 1000);
      const res3 = await GET(new NextRequest("http://localhost:3000/api/health?mode=ready"));
      const res4 = await GET(new NextRequest("http://localhost:3000/api/health?mode=ready"));
      expect(res3.status).toBe(200);
      expect(res4.status).toBe(200);
      expect(readBoundedProcessMock).toHaveBeenCalledTimes(1);
      expect(configCountMock).toHaveBeenCalledTimes(4);

      // Switching DB identity invalidates the latch and re-verifies schema once.
      bumpDatabaseRuntimeGeneration();
      const res5 = await GET(new NextRequest("http://localhost:3000/api/health?mode=ready"));
      expect(res5.status).toBe(200);
      expect(readBoundedProcessMock).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("returns 503 on schema timeout or DB failure without leaking raw errors", async () => {
    readBoundedProcessMock.mockResolvedValueOnce({ state: "timeout", output: "" });
    const timeoutRes = await GET(new NextRequest("http://localhost:3000/api/health?mode=ready"));
    expect(timeoutRes.status).toBe(503);
    expect(await timeoutRes.json()).toMatchObject({
      liveness: "alive",
      schema: { ready: false, state: "timeout" },
    });

    bumpDatabaseRuntimeGeneration();
    configCountMock.mockRejectedValueOnce(new Error("ECONNREFUSED secret://pw"));
    const dbErrRes = await GET(new NextRequest("http://localhost:3000/api/health?mode=ready"));
    expect(dbErrRes.status).toBe(503);
    const body = (await dbErrRes.json()) as { schema: { ready: boolean; state: string } };
    expect(body.schema).toEqual({ ready: false, state: "unavailable" });
    expect(JSON.stringify(body)).not.toContain("secret://pw");
  });
});

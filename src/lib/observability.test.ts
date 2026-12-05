import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { parseSystemInformation } from "./system-information";
import { NextRequest } from "next/server";
import { z } from "zod";
import { describeError, logger, redactContext, redactText, registerRuntimeSecret } from "./logger";
import {
  ACTIVITY_LOG_CAPACITY,
  clearActivities,
  listActivities,
  recordActivity,
} from "@/server/activity-log";
import { GET as getDiagnostics } from "@/app/api/diagnostics/route";

beforeEach(() => {
  clearActivities();
});

afterEach(() => {
  clearActivities();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

it("redacts env secrets, DATABASE_URL, query tokens and auth headers while keeping Zod paths and HTTP status", () => {
  vi.stubEnv("PINGUFUNK_SONARR_API_KEY", "super-secret-sonarr-key-123");
  vi.stubEnv("DATABASE_URL", "postgresql://pguser:pgsecret@db.internal:5432/pingufunk");

  const raw =
    "Failed request https://arr.example/api?apikey=abc123&token=tok999&sig=sig888 " +
    "with key super-secret-sonarr-key-123 against postgresql://pguser:pgsecret@db.internal:5432/pingufunk " +
    "Authorization: Bearer jwt.secret.token X-Api-Key: hdr-secret";
  const redacted = redactText(raw);

  expect(redacted).not.toContain("super-secret-sonarr-key-123");
  expect(redacted).not.toContain("pgsecret");
  expect(redacted).not.toContain("abc123");
  expect(redacted).not.toContain("tok999");
  expect(redacted).not.toContain("sig888");
  expect(redacted).not.toContain("jwt.secret.token");
  expect(redacted).not.toContain("hdr-secret");
  expect(redacted).toContain("[REDACTED]");

  const zodResult = z.object({ series: z.object({ tvdbId: z.number() }) }).safeParse({
    series: { tvdbId: "bad" },
  });
  expect(zodResult.success).toBe(false);
  if (!zodResult.success) {
    expect(describeError(zodResult.error)).toMatchObject({
      errorName: "ZodError",
      zodIssuePath: "series.tvdbId",
    });
  }

  const httpErr = Object.assign(new Error("Upstream 502 with apikey=secret99"), {
    httpStatus: 502,
    code: "ETIMEDOUT",
  });
  expect(describeError(httpErr)).toMatchObject({
    errorName: "Error",
    httpStatus: 502,
    code: "ETIMEDOUT",
    message: "Upstream 502 with apikey=[REDACTED]",
  });

  const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
  logger.error("TestScope", "Request failed with apikey=xyz", {
    apiKey: "should-hide",
    provider: "sonarr",
    httpStatus: 500,
  });
  expect(errorSpy).toHaveBeenCalledTimes(1);
  expect(errorSpy.mock.calls[0][0]).toBe("[TestScope] Request failed with apikey=[REDACTED]");
  expect(errorSpy.mock.calls[0][1]).toEqual({
    apiKey: "[REDACTED]",
    provider: "sonarr",
    httpStatus: 500,
  });
  expect(redactContext({ databaseUrl: "postgresql://a:b@h/d" })).toEqual({
    databaseUrl: "[REDACTED]",
  });

  // Cycle 1 regression: runtime-loaded *_FILE secrets, substring sensitive keys, and user-only URLs
  registerRuntimeSecret("mounted-secret-file-token-9876");
  expect(
    redactText(
      "Failed with mounted-secret-file-token-9876 on postgresql://pguser@db.internal:5432/pingufunk"
    )
  ).toBe("Failed with [REDACTED] on postgresql://[REDACTED]@db.internal:5432/pingufunk");
  expect(
    redactContext({
      sonarrApiKey: "k1",
      consumerSecret: "s1",
      tmdbReadToken: "t1",
      safeLabel: "ARD",
    })
  ).toEqual({
    sonarrApiKey: "[REDACTED]",
    consumerSecret: "[REDACTED]",
    tmdbReadToken: "[REDACTED]",
    safeLabel: "ARD",
  });
});

it("bounds the activity ring buffer to 100 redacted events and serves filtered /api/diagnostics", async () => {
  vi.stubEnv("PINGUFUNK_RADARR_API_KEY", "radarr-top-secret");

  for (let i = 0; i < ACTIVITY_LOG_CAPACITY + 15; i++) {
    recordActivity({
      category: i % 2 === 0 ? "search" : "download",
      type: i % 2 === 0 ? "tvsearch" : "download.completed",
      target: `item-${i} apikey=leak-${i} radarr-top-secret`,
      durationMs: i * 10,
      resultCount: i,
      outcome: i === ACTIVITY_LOG_CAPACITY + 14 ? "partial" : "ok",
      errorCode: i === ACTIVITY_LOG_CAPACITY + 14 ? "sonarr_unavailable" : undefined,
    });
  }

  expect(listActivities()).toHaveLength(ACTIVITY_LOG_CAPACITY);
  const newest = listActivities()[0];
  expect(newest.target).not.toContain("radarr-top-secret");
  expect(newest.target).not.toContain("leak-");
  expect(newest.target).toContain("[REDACTED]");

  const errResp = await getDiagnostics(
    new NextRequest("http://localhost/api/diagnostics?filter=error")
  );
  expect(errResp.status).toBe(200);
  const errBody = (await errResp.json()) as {
    events: Array<{ outcome: string; errorCode?: string }>;
  };
  expect(errBody.events).toHaveLength(1);
  expect(errBody.events[0]).toMatchObject({
    outcome: "partial",
    errorCode: "sonarr_unavailable",
  });
});

it("parseSystemInformation accepts parallel worker concurrency totals (e.g. 4+1+1=6) and rejects invalid bounds", () => {
  const validPayload = {
    version: { node: "v24.13.0", ffmpeg: "7.1", ffprobe: "7.1", ytdlp: "2026.01.01" },
    capabilities: {
      ffmpeg: { state: "ok", version: "7.1" },
      ffprobe: { state: "ok", version: "7.1" },
      ytdlp: { state: "ok", version: "2026.01.01" },
    },
    database: {
      sizeBytes: 1024,
      shows: 1,
      episodes: 2,
      configEntries: 5,
      historicalMetadata: true,
    },
    downloads: { completed: 1, inQueue: 0, failed: 0 },
    runtime: {
      liveness: "alive",
      schema: { ready: true, state: "compatible" },
      writesEnabled: true,
      worker: {
        state: "idle",
        configuredConcurrency: 6,
        exclusiveOwnership: "held",
      },
    },
    uptime: 42,
  };

  expect(parseSystemInformation(validPayload)?.runtime.worker.configuredConcurrency).toBe(6);
  expect(
    parseSystemInformation({
      ...validPayload,
      runtime: {
        ...validPayload.runtime,
        worker: { ...validPayload.runtime.worker, configuredConcurrency: 0 },
      },
    })
  ).toBeNull();
  expect(
    parseSystemInformation({
      ...validPayload,
      runtime: {
        ...validPayload.runtime,
        worker: { ...validPayload.runtime.worker, configuredConcurrency: 49 },
      },
    })
  ).toBeNull();
});

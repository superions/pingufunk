import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { parseSystemInformation } from "./system-information";
import { NextRequest } from "next/server";
import { z } from "zod";
import { describeError, logger, redactContext, redactText, registerRuntimeSecret } from "./logger";
import {
  ACTIVITY_DETAIL_MAX_LENGTH,
  ACTIVITY_LOG_CAPACITY,
  ACTIVITY_RELEASE_SAMPLE_LIMIT,
  ACTIVITY_RELEASE_TITLE_MAX_LENGTH,
  clearActivities,
  listActivities,
  recordActivity,
  registerActivityPersistenceSink,
} from "@/lib/activity-log";
import {
  recordDecision,
  snapshotCurrentDecisions,
  withDecisionDiagnostics,
} from "@/lib/decision-diagnostics-runtime";
import {
  resetLiveEventsForTests,
  subscribeLiveEvents,
  type LiveActivityEvent,
} from "@/lib/live-events";
import { GET as getDiagnostics } from "@/app/api/diagnostics/route";

beforeEach(() => {
  clearActivities();
  resetLiveEventsForTests();
});

afterEach(() => {
  registerActivityPersistenceSink(null);
  clearActivities();
  resetLiveEventsForTests();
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

  // R1.4a: derived URL-encoded and Base64 variants plus X-Pingufunk-Proxy-Secret header redaction
  const legacySecret = "legacy:secret/token+42";
  registerRuntimeSecret(legacySecret);
  const urlEncoded = encodeURIComponent(legacySecret);
  const b64 = Buffer.from(legacySecret, "utf8").toString("base64");
  const leaked = redactText(
    `raw=${legacySecret} url=${urlEncoded} b64=${b64} X-Pingufunk-Proxy-Secret: top-proxy-hdr-secret`
  );
  expect(leaked).not.toContain(legacySecret);
  expect(leaked).not.toContain(urlEncoded);
  expect(leaked).not.toContain(b64);
  expect(leaked).not.toContain("top-proxy-hdr-secret");
  expect(leaked).toBe(
    "raw=[REDACTED] url=[REDACTED] b64=[REDACTED] X-Pingufunk-Proxy-Secret: [REDACTED]"
  );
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

it("supports LOG_FORMAT=json with full secret redaction and LOG_LEVEL filtering", () => {
  vi.stubEnv("LOG_FORMAT", "json");
  vi.stubEnv("LOG_LEVEL", "warn");
  vi.stubEnv("PINGUFUNK_SONARR_API_KEY", "json-secret-key-42");

  const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
  const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
  const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

  logger.info("FilterScope", "should be filtered out");
  expect(logSpy).not.toHaveBeenCalled();

  logger.warn(
    "Webhook",
    "Failed https://api.telegram.org/bot12345:ABCDEFGHIJKL_secret/sendMessage and https://discord.com/api/v10/webhooks/999/topsecret_token with json-secret-key-42",
    {
      apiKey: "hidden-key",
      url: "postgresql://user:pass@db.local:5432/app",
      httpStatus: 502,
    }
  );
  expect(warnSpy).toHaveBeenCalledTimes(1);
  const rawLine = String(warnSpy.mock.calls[0][0]);
  expect(rawLine).not.toContain("\n");
  expect(rawLine).not.toContain("12345:ABCDEFGHIJKL_secret");
  expect(rawLine).not.toContain("topsecret_token");
  expect(rawLine).not.toContain("json-secret-key-42");
  expect(rawLine).not.toContain("hidden-key");
  expect(rawLine).not.toContain("user:pass");
  const parsed = JSON.parse(rawLine) as Record<string, unknown>;
  expect(parsed).toMatchObject({
    level: "warn",
    scope: "Webhook",
    apiKey: "[REDACTED]",
    url: "postgresql://[REDACTED]@db.local:5432/app",
    httpStatus: 502,
  });
  expect(typeof parsed.ts).toBe("string");
  expect(parsed.msg).toContain("/bot[REDACTED]");
  expect(parsed.msg).toContain("/webhooks/999/[REDACTED]");

  vi.stubEnv("LOG_LEVEL", "error");
  logger.warn("FilterScope", "filtered at error level");
  expect(warnSpy).toHaveBeenCalledTimes(1);
  logger.error("FilterScope", "emitted at error level");
  expect(errorSpy).toHaveBeenCalledTimes(1);

  vi.stubEnv("LOG_LEVEL", "invalid-level");
  logger.info("FilterScope", "invalid level falls back to info");
  expect(logSpy).toHaveBeenCalledTimes(1);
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

it("parseSystemInformation accepts parallel worker concurrency totals (e.g. 4+1+1=6) and validates database.provider", () => {
  const validPayload = {
    version: { node: "v24.13.0", ffmpeg: "7.1", ffprobe: "7.1", ytdlp: "2026.01.01" },
    capabilities: {
      ffmpeg: { state: "ok", version: "7.1" },
      ffprobe: { state: "ok", version: "7.1" },
      ytdlp: { state: "ok", version: "2026.01.01" },
    },
    database: {
      provider: "postgresql",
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
    catalogue: {
      itemCount: 1200,
      backend: "postgresql",
      lastFullSyncAt: "2026-12-27T12:00:00.000Z",
      lastDiffSyncAt: null,
      lastError: null,
    },
    uptime: 42,
  };

  const parsed = parseSystemInformation(validPayload);
  expect(parsed?.runtime.worker.configuredConcurrency).toBe(6);
  expect(parsed?.database.provider).toBe("postgresql");
  expect(parsed?.catalogue?.itemCount).toBe(1200);
  expect(
    parseSystemInformation({
      ...validPayload,
      database: { ...validPayload.database, provider: "sqlite" },
    })?.database.provider
  ).toBe("sqlite");
  expect(
    parseSystemInformation({
      ...validPayload,
      database: { ...validPayload.database, provider: "mysql" },
    })
  ).toBeNull();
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

it("snapshots active request decisions defensively inside withDecisionDiagnostics and returns [] outside", async () => {
  expect(snapshotCurrentDecisions()).toEqual([]);

  const { result: midSnapshot, report } = await withDecisionDiagnostics(async () => {
    recordDecision("catalogue", "catalogue_candidates", "proven", 12);
    recordDecision("language", "language_unknown", "missing", 3);
    recordDecision("rendition", "rendition_unverified", "missing", 2);

    const snapshot = snapshotCurrentDecisions();
    // Mutating the snapshot must never alter the active AsyncLocalStorage counters.
    snapshot[0].count = 999;
    snapshot.push({
      stage: "request",
      reason: "request_failed",
      evidence: "unavailable",
      count: 7,
    });
    return snapshotCurrentDecisions();
  });

  expect(midSnapshot).toEqual([
    { stage: "catalogue", reason: "catalogue_candidates", evidence: "proven", count: 12 },
    { stage: "language", reason: "language_unknown", evidence: "missing", count: 3 },
    { stage: "rendition", reason: "rendition_unverified", evidence: "missing", count: 2 },
  ]);
  expect(report.events).toEqual(midSnapshot);
  expect(snapshotCurrentDecisions()).toEqual([]);
});

it("sanitizes, bounds and streams activity detail + releaseSample over SSE while staying backward-compatible", async () => {
  vi.stubEnv("PINGUFUNK_API_KEY", "env-secret-key-4411");
  registerRuntimeSecret("file-secret-token-7722");

  const streamed: LiveActivityEvent[] = [];
  const unsubscribe = subscribeLiveEvents((event) => {
    if (event.type === "activity.recorded") streamed.push(event.event);
  });
  expect(unsubscribe).not.toBeNull();

  try {
    // 1. Existing callers omitting detail/releaseSample stay unchanged (keys omitted cleanly).
    const legacy = recordActivity({
      category: "download",
      type: "download.completed",
      target: "Tatort.S01E01",
      outcome: "ok",
    });
    expect("detail" in legacy).toBe(false);
    expect("releaseSample" in legacy).toBe(false);

    // 2. Empty / URL-only detail and releaseSample are omitted rather than storing empty placeholders.
    const emptySanitized = recordActivity({
      category: "search",
      type: "rss",
      target: "RSS",
      outcome: "ok",
      detail: "   https://cdn.example.invalid/stream.mp4?token=abc   ",
      releaseSample: ["   ", "https://cdn.example.invalid/only-url.m3u8?apikey=xyz"],
    });
    expect("detail" in emptySanitized).toBe(false);
    expect("releaseSample" in emptySanitized).toBe(false);

    // 3. Redaction, URL/query/apikey stripping, length caps (240/160), 3-item cap and SSE propagation.
    const longFiller = "x".repeat(260);
    const recorded = recordActivity({
      category: "search",
      type: "tvsearch",
      target: "tvdbid=83268",
      resultCount: 5,
      outcome: "ok",
      detail:
        "Katalog: 14 · identity_verified=2 · env-secret-key-4411 · apikey=leak99 " +
        `https://user:pass@cdn.example.invalid/v.mp4?token=tok11 ${longFiller}`,
      releaseSample: [
        "https://cdn.example.invalid/only-url.mp4?token=dropped",
        "Tatort.S01E01.1080p https://cdn.example.invalid/v.mp4?apikey=leak1&sig=leak2",
        "Wer.weiss.denn.sowas?.S01E02?apikey=leak3&foo=bar",
        `Long.Release apikey=leak4 file-secret-token-7722.${"A".repeat(180)}`,
        "Fourth.Title.Must.Be.Dropped.S01E04.1080p-ARD",
      ],
    });

    expect(recorded.detail).toBeDefined();
    expect(recorded.detail!.length).toBeLessThanOrEqual(ACTIVITY_DETAIL_MAX_LENGTH);
    expect(recorded.detail).toContain("Katalog: 14");
    expect(recorded.detail).toContain("[REDACTED]");
    expect(recorded.detail).not.toContain("env-secret-key-4411");
    expect(recorded.detail).not.toContain("leak99");
    expect(recorded.detail).not.toContain("tok11");
    expect(recorded.detail).not.toContain("https://");
    expect(recorded.detail).not.toContain("cdn.example.invalid");

    expect(recorded.releaseSample).toHaveLength(ACTIVITY_RELEASE_SAMPLE_LIMIT);
    expect(recorded.releaseSample![0]).toBe("Tatort.S01E01.1080p");
    expect(recorded.releaseSample![1]).toBe("Wer.weiss.denn.sowas?.S01E02");
    expect(recorded.releaseSample![2].length).toBeLessThanOrEqual(
      ACTIVITY_RELEASE_TITLE_MAX_LENGTH
    );
    expect(recorded.releaseSample![2]).toContain("[REDACTED]");
    const joinedSample = recorded.releaseSample!.join(" ");
    expect(joinedSample).not.toContain("https://");
    expect(joinedSample).not.toContain("cdn.example.invalid");
    expect(joinedSample).not.toContain("apikey=");
    expect(joinedSample).not.toContain("foo=bar");
    expect(joinedSample).not.toContain("leak1");
    expect(joinedSample).not.toContain("leak2");
    expect(joinedSample).not.toContain("leak3");
    expect(joinedSample).not.toContain("leak4");
    expect(joinedSample).not.toContain("file-secret-token-7722");
    expect(joinedSample).not.toContain("Fourth.Title.Must.Be.Dropped");

    // Mutating returned/streamed arrays must not mutate the ring buffer.
    recorded.releaseSample![0] = "mutated-return";
    const latestSse = streamed.at(-1)!;
    expect(latestSse.id).toBe(recorded.id);
    expect(latestSse.detail).toBe(recorded.detail);
    expect(latestSse.releaseSample).toEqual([
      "Tatort.S01E01.1080p",
      "Wer.weiss.denn.sowas?.S01E02",
      expect.stringContaining("[REDACTED]"),
    ]);
    latestSse.releaseSample![0] = "mutated-sse";

    const stored = listActivities({ filter: "search" })[0];
    expect(stored.releaseSample![0]).toBe("Tatort.S01E01.1080p");

    const diagResp = await getDiagnostics(
      new NextRequest("http://localhost/api/diagnostics?filter=search")
    );
    const diagBody = (await diagResp.json()) as {
      events: Array<{ id: string; detail?: string; releaseSample?: string[] }>;
    };
    expect(diagBody.events[0]).toMatchObject({
      id: recorded.id,
      detail: recorded.detail,
      releaseSample: stored.releaseSample,
    });
  } finally {
    unsubscribe?.();
  }
});

it("strips control characters, protocol-relative URLs, query strings and hyphenated secret params, isolates SSE subscribers, and shares ALS scope across module reloads", async () => {
  // 1. Control chars, protocol-relative URLs, relative query strings, and chained/hyphenated secrets.
  const listenerAEvents: LiveActivityEvent[] = [];
  const listenerBEvents: LiveActivityEvent[] = [];
  const unsubA = subscribeLiveEvents((event) => {
    if (event.type === "activity.recorded") {
      event.event.releaseSample?.splice(0, 1, "mutated-by-A");
      listenerAEvents.push(event.event);
    }
  });
  const unsubB = subscribeLiveEvents((event) => {
    if (event.type === "activity.recorded") {
      listenerBEvents.push(event.event);
    }
  });

  try {
    const cleaned = recordActivity({
      category: "search",
      type: "search",
      target: "clean",
      outcome: "ok",
      detail:
        "Katalog: 5\u0000\u0007\u001b[31m\u007f\u0085 /api/newznab?t=get&id=tok //cdn.example.invalid/live.m3u8 api-key=h1 access-token=h2 x-token=h3",
      releaseSample: [
        "Title\u0000\u001b\u007f apikey=leak1&token=leak2",
        "Other.Title apikey=leak1&other=123 //cdn.example.invalid/v.mp4",
        "Third.Title x-api-key=secret123",
      ],
    });

    expect(cleaned.detail).toBe("Katalog: 5[31m /api/newznab");
    expect(cleaned.detail).not.toContain("h1");
    expect(cleaned.detail).not.toContain("h2");
    expect(cleaned.detail).not.toContain("h3");
    expect(cleaned.releaseSample).toEqual(["Title", "Other.Title", "Third.Title"]);

    // Subscriber B receives an independent clone unaffected by subscriber A's mutation.
    expect(listenerAEvents.at(-1)?.releaseSample?.[0]).toBe("mutated-by-A");
    expect(listenerBEvents.at(-1)?.releaseSample).toEqual(["Title", "Other.Title", "Third.Title"]);
  } finally {
    unsubA?.();
    unsubB?.();
  }

  // 2. Cross-bundle AsyncLocalStorage state survives separate module evaluation (Turbopack parity).
  vi.resetModules();
  const runtimeA = await import("@/lib/decision-diagnostics-runtime");
  vi.resetModules();
  const runtimeB = await import("@/lib/decision-diagnostics-runtime");

  const { report } = await runtimeA.withDecisionDiagnostics(async () => {
    runtimeB.recordDecision("catalogue", "catalogue_candidates", "proven", 7);
    expect(runtimeB.snapshotCurrentDecisions()).toEqual([
      { stage: "catalogue", reason: "catalogue_candidates", evidence: "proven", count: 7 },
    ]);
    expect(runtimeA.snapshotCurrentDecisions()).toEqual([
      { stage: "catalogue", reason: "catalogue_candidates", evidence: "proven", count: 7 },
    ]);
  });
  expect(runtimeB.readDecisionReport(report.correlationId)?.events).toEqual([
    { stage: "catalogue", reason: "catalogue_candidates", evidence: "proven", count: 7 },
  ]);
});

it("supports filter=sync, full-text q search, limit/offset pagination on /api/diagnostics and isolates failing persistence sinks (R6.5)", async () => {
  // Throwing sink must never disrupt recordActivity()
  const received: string[] = [];
  registerActivityPersistenceSink((event) => {
    received.push(event.id);
    throw new Error("simulated DB outage");
  });

  const syncA = recordActivity({
    category: "sync",
    type: "catalogue.diff",
    target: "Filmliste-diff",
    outcome: "ok",
    detail: "Alpha Delta 42 items",
  });
  const syncB = recordActivity({
    category: "sync",
    type: "inventory.sonarr",
    target: "Sonarr-Inventory",
    outcome: "ok",
    detail: "Beta Sync",
  });
  recordActivity({
    category: "download",
    type: "download.completed",
    target: "Tatort.S01E01",
    outcome: "ok",
  });

  expect(received).toContain(syncA.id);
  expect(received).toContain(syncB.id);

  // Clear sink so in-memory diagnostics query runs without a DB in unit-shared
  registerActivityPersistenceSink(null);

  const syncRes = await getDiagnostics(
    new NextRequest("http://localhost/api/diagnostics?filter=sync&limit=1&offset=1")
  );
  expect(syncRes.status).toBe(200);
  const syncBody = (await syncRes.json()) as {
    events: Array<{ id: string; category: string }>;
    total: number;
    limit: number;
    offset: number;
    filter: string;
  };
  expect(syncBody.filter).toBe("sync");
  expect(syncBody.total).toBe(2);
  expect(syncBody.limit).toBe(1);
  expect(syncBody.offset).toBe(1);
  expect(syncBody.events).toHaveLength(1);
  expect(syncBody.events[0]?.id).toBe(syncA.id);

  const searchRes = await getDiagnostics(
    new NextRequest("http://localhost/api/diagnostics?filter=all&q=alpha%20delta")
  );
  const searchBody = (await searchRes.json()) as { events: Array<{ id: string }>; total: number };
  expect(searchBody.total).toBe(1);
  expect(searchBody.events[0]?.id).toBe(syncA.id);
});

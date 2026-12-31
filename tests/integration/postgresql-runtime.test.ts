import { afterAll, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { NextRequest } from "next/server";
import { createPostgresqlClient } from "../../scripts/create-prisma-client.mjs";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { assertDisposablePostgresUrl } from "../fixtures/postgresql-url-guard";

const required = process.env.PINGUFUNK_REQUIRE_PG_TESTS === "1";
const testUrl = process.env.PINGUFUNK_TEST_DATABASE_URL;
if (!required) {
  throw new Error("PostgreSQL runtime test requires PINGUFUNK_REQUIRE_PG_TESTS=1");
}
assertDisposablePostgresUrl(testUrl, {
  databasePath: "/pingufunk_qa",
  errorMessage: "A loopback disposable pingufunk_qa database is required",
});

afterAll(async () => {
  vi.unstubAllEnvs();
  process.env.DATABASE_URL = testUrl;
  const cleanup = createPostgresqlClient({ url: testUrl });
  try {
    await cleanup.migrationCheckpoint.deleteMany({ where: { key: "first_application_write" } });
  } finally {
    await cleanup.$disconnect();
  }
});

it("reads in maintenance and blocks model/transaction writes before PG mutation", async () => {
  vi.stubEnv("DATABASE_URL", testUrl);
  vi.stubEnv("DATABASE_PROVIDER", undefined);
  const env: NodeJS.ProcessEnv = { ...process.env, DATABASE_URL: testUrl };
  delete env.DATABASE_PROVIDER;
  delete env.DATABASE_URL_FILE;
  delete env.PINGUFUNK_WRITES_ENABLED;
  // Exercise the real startup readiness wrapper, then exit via Next's help
  // option instead of opening a server or booting a production worker.
  const localStart = spawnSync(
    process.execPath,
    [path.resolve("scripts/application-entrypoint.mjs"), "start", "--help"],
    { env, encoding: "utf8", timeout: 30_000 }
  );
  expect(localStart.status === 0).toBe(true);
  const { prisma } = await import("@/lib/db");
  const key = `qa-${randomUUID()}`;
  const pg = createPostgresqlClient({ url: testUrl });
  try {
    vi.spyOn(globalThis, "fetch").mockRejectedValue(
      new Error("External network forbidden in PG gate")
    );
    vi.stubEnv("PINGUFUNK_WRITES_ENABLED", "0");
    const countBefore = await prisma.config.count();
    const domainCounts = () =>
      Promise.all([
        prisma.config.count(),
        prisma.download.count(),
        prisma.generatedRuleset.count(),
        prisma.topicCategory.count(),
        prisma.tvdbSeries.count(),
        prisma.tvdbEpisode.count(),
      ]);
    const beforeAllModels = await domainCounts();
    expect(await pg.migrationCheckpoint.count()).toBe(0);
    const { GET: systemStatus } = await import("@/app/api/system/route");
    const status = await systemStatus();
    expect(status.status).toBe(200);
    const statusBody = await status.json();
    expect(statusBody.database.provider).toBe("postgresql");
    expect(statusBody.database.sizeBytes).toBeGreaterThan(0);
    // R2.1a: Pool enforces server-side statement_timeout derived from socket_timeout (default 30s).
    const [timeoutRow] = await pg.$queryRaw<Array<{ statement_timeout: string }>>`
      SHOW statement_timeout
    `;
    expect(timeoutRow?.statement_timeout).toBe("30s");
    await expect(prisma.config.create({ data: { key, value: "synthetic" } })).rejects.toThrow(
      "Application writes are disabled"
    );
    await expect(
      prisma.$transaction(async (tx) => tx.config.create({ data: { key, value: "synthetic" } }))
    ).rejects.toThrow("Application writes are disabled");
    const mutations = [
      () => prisma.config.createMany({ data: [{ key, value: "synthetic" }] }),
      () => prisma.config.createManyAndReturn({ data: [{ key, value: "synthetic" }] }),
      () => prisma.config.update({ where: { key }, data: { value: "synthetic" } }),
      () => prisma.config.updateMany({ where: { key }, data: { value: "synthetic" } }),
      () => prisma.config.updateManyAndReturn({ where: { key }, data: { value: "synthetic" } }),
      () =>
        prisma.config.upsert({
          where: { key },
          create: { key, value: "synthetic" },
          update: { value: "synthetic" },
        }),
      () => prisma.config.delete({ where: { key } }),
      () => prisma.config.deleteMany({ where: { key } }),
      () =>
        prisma.tvdbSeries.create({
          data: { id: 7654321, name: "Synthetic", expiresAt: new Date() },
        }),
      () =>
        prisma.tvdbEpisode.create({
          data: { seriesId: 7654321, seasonNumber: 1, episodeNumber: 1 },
        }),
      () =>
        prisma.download.create({
          data: {
            id: key,
            title: "Synthetic",
            url: "https://example.invalid/video",
            category: "tv",
          },
        }),
      () =>
        prisma.generatedRuleset.create({
          data: { id: key, topic: key, tvdbId: 7654321, showName: "Synthetic" },
        }),
      () => prisma.topicCategory.create({ data: { id: key, topic: key, category: "tv" } }),
    ];
    for (const mutate of mutations)
      await expect(mutate()).rejects.toThrow("Application writes are disabled");
    const { addToQueue, retryDownload, deleteHistoryItem } = await import("@/downloads/download");
    const { startDownloadProcessing, recoverInterruptedDownloads } =
      await import("@/server/download-manager");
    for (const action of [
      () => addToQueue("https://example.invalid/video", "Synthetic", "tv"),
      () => retryDownload(key),
      () => deleteHistoryItem(key, true),
      () => startDownloadProcessing(),
      () => recoverInterruptedDownloads(),
    ])
      await expect(action()).rejects.toThrow("Application writes are disabled");
    for (const name of ["settings", "rulesets", "download"] as const) {
      const route =
        name === "settings"
          ? await import("@/app/api/settings/route")
          : name === "rulesets"
            ? await import("@/app/api/rulesets/route")
            : await import("@/app/api/download/route");
      expect(
        (
          await route.POST(
            new NextRequest(`http://localhost/api/${name}`, {
              method: "POST",
              body: JSON.stringify({ key, value: "synthetic", id: key }),
            })
          )
        ).status
      ).toBe(503);
    }
    await expect(
      prisma.$executeRaw`UPDATE "Config" SET value='synthetic' WHERE key=${key}`
    ).rejects.toThrow("Application writes are disabled");
    await expect(
      prisma.$executeRawUnsafe('UPDATE "Config" SET value=$1 WHERE key=$2', "synthetic", key)
    ).rejects.toThrow("Application writes are disabled");
    expect(await prisma.config.count()).toBe(countBefore);
    expect(await domainCounts()).toEqual(beforeAllModels);
    expect(await pg.migrationCheckpoint.count()).toBe(0);

    vi.stubEnv("PINGUFUNK_WRITES_ENABLED", "1");
    const firstWrite = vi.spyOn(console, "warn").mockImplementation(() => {});
    await prisma.config.create({ data: { key, value: "synthetic" } });
    expect(
      (
        await pg.migrationCheckpoint.findUnique({
          where: { key: "first_application_write" },
        })
      )?.key
    ).toBe("first_application_write");
    expect(firstWrite).toHaveBeenCalledWith(
      "[Migration] First application PostgreSQL mutation observed; SQLite rollback requires reconciliation"
    );
    expect((await prisma.config.findUnique({ where: { key } }))?.value).toBe("synthetic");
    await prisma.config.update({ where: { key }, data: { value: "rotated" } });
    expect((await prisma.config.findUnique({ where: { key } }))?.value).toBe("rotated");
    await prisma.config.delete({ where: { key } });
    expect(
      firstWrite.mock.calls.filter(([message]) =>
        String(message).startsWith("[Migration] First application")
      )
    ).toHaveLength(1);
    expect(await prisma.config.count()).toBe(countBefore);
  } finally {
    vi.restoreAllMocks();
    vi.stubEnv("PINGUFUNK_WRITES_ENABLED", "1");
    await prisma.config.deleteMany({ where: { key } });
    await prisma.$disconnect();
    await pg.$disconnect();
  }
});

it("serves queue, history, rulesets and category cache from disposable PostgreSQL", async () => {
  vi.stubEnv("DATABASE_URL", testUrl);
  vi.stubEnv("DATABASE_PROVIDER", undefined);
  vi.stubEnv("PINGUFUNK_WRITES_ENABLED", "1");
  const { prisma } = await import("@/lib/db");
  const id = randomUUID();
  const topic = `qa-${id}`;
  const legacyKey = `qa.${id}`;
  const settingKey = "matching.movie.yearTolerance";
  // This gate owns an empty disposable schema, never an installation config.
  expect(await prisma.config.findUnique({ where: { key: settingKey } })).toBeNull();
  try {
    await prisma.download.create({
      data: {
        id,
        title: "Synthetic.S01E01",
        url: "https://example.invalid/video",
        category: "sonarr",
        status: "queued",
      },
    });
    await prisma.generatedRuleset.create({
      data: { id, topic, tvdbId: 7123, showName: "Synthetic" },
    });
    await prisma.topicCategory.create({ data: { id, topic, category: "tv" } });
    await prisma.config.create({ data: { key: legacyKey, value: "synthetic-setting" } });
    const { POST: settingsPost, GET: settingsGet } = await import("@/app/api/settings/route");
    const rejected = await settingsPost(
      new NextRequest("http://localhost/api/settings", {
        method: "POST",
        body: JSON.stringify({ key: legacyKey, value: "must-not-replace" }),
      })
    );
    expect(rejected.status).toBe(400);
    const saved = await settingsPost(
      new NextRequest("http://localhost/api/settings", {
        method: "POST",
        body: JSON.stringify({ key: settingKey, value: "02" }),
      })
    );
    expect(saved.status).toBe(200);
    expect(await saved.json()).toMatchObject({
      success: true,
      updated: 1,
      settings: { [settingKey]: "2" },
    });
    vi.stubEnv("PINGUFUNK_WRITES_ENABLED", "0");
    const readback = await settingsGet(
      new NextRequest(`http://localhost/api/settings?key=${settingKey}`)
    );
    expect((await readback.json()).value).toBe("2");
    const legacyReadback = await settingsGet(
      new NextRequest(`http://localhost/api/settings?key=${legacyKey}`)
    );
    expect((await legacyReadback.json()).value).toBe("synthetic-setting");
    const { getQueue, getHistory } = await import("@/downloads/download");
    const { getCategoryForTopic } = await import("@/metadata/category");
    const { GET: rulesetsGet } = await import("@/app/api/rulesets/route");
    expect((await getQueue()).slots.find((item) => item.nzo_id === id)?.cat).toBe("sonarr");
    expect(await getCategoryForTopic(topic)).toBe("tv");
    const rulesets = await rulesetsGet();
    expect(rulesets.status).toBe(200);
    expect((await rulesets.json()).some((item: { id: string }) => item.id === id)).toBe(true);
    vi.stubEnv("PINGUFUNK_WRITES_ENABLED", "1");
    await prisma.download.update({
      where: { id },
      data: {
        status: "failed",
        completedAt: new Date("2026-09-30T12:00:00.123Z"),
        size: BigInt(2048),
      },
    });
    vi.stubEnv("PINGUFUNK_WRITES_ENABLED", "0");
    const history = await getHistory();
    expect(history.slots.find((item) => item.nzo_id === id)).toMatchObject({
      status: "Failed",
      bytes: 2048,
      category: "sonarr",
    });
  } finally {
    vi.stubEnv("PINGUFUNK_WRITES_ENABLED", "1");
    await prisma.download.deleteMany({ where: { id } });
    await prisma.generatedRuleset.deleteMany({ where: { id } });
    await prisma.topicCategory.deleteMany({ where: { id } });
    await prisma.config.deleteMany({ where: { key: { in: [settingKey, legacyKey] } } });
    await prisma.$disconnect();
  }
});

it("persists redacted ActivityEvent rows across restarts, honors PINGUFUNK_WRITES_ENABLED=0, and prunes retention cap on PostgreSQL (R6.5)", async () => {
  vi.stubEnv("DATABASE_URL", testUrl);
  vi.stubEnv("DATABASE_PROVIDER", undefined);
  vi.stubEnv("PINGUFUNK_API_KEY", "pg-secret-token-888");
  vi.resetModules();

  const { prisma } = await import("@/lib/db");
  const { clearActivities, recordActivity } = await import("@/lib/activity-log");
  const { flushActivityPersistence, pruneActivityEvents, registerActivityPersistence } =
    await import("@/server/activity-store");
  const { GET: getDiagnostics } = await import("@/app/api/diagnostics/route");

  const marker = `pg-act-${randomUUID()}`;
  const unregister = registerActivityPersistence();
  try {
    clearActivities();

    // 1. Read-only mode writes 0 rows to PostgreSQL ActivityEvent.
    vi.stubEnv("PINGUFUNK_WRITES_ENABLED", "0");
    recordActivity({
      category: "sync",
      type: "catalogue.diff",
      target: `${marker}-ro`,
      outcome: "ok",
    });
    await flushActivityPersistence();
    expect(await prisma.activityEvent.count({ where: { target: { contains: marker } } })).toBe(0);

    // 2. Write mode persists redacted events and survives restart (ring-buffer clear) + case-insensitive PG search.
    vi.stubEnv("PINGUFUNK_WRITES_ENABLED", "1");
    recordActivity({
      category: "sync",
      type: "catalogue.full",
      target: `${marker}-Filmliste pg-secret-token-888`,
      outcome: "ok",
      detail: "Synced pg-secret-token-888",
    });
    recordActivity({
      category: "sync",
      type: "inventory.radarr",
      target: `${marker}-Radarr`,
      outcome: "ok",
    });
    await flushActivityPersistence();

    clearActivities();
    const res = await getDiagnostics(
      new NextRequest(
        `http://localhost/api/diagnostics?filter=sync&q=${encodeURIComponent(`${marker}-filmliste`)}`
      )
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      source: string;
      total: number;
      events: Array<{ target: string; detail?: string }>;
    };
    expect(body.source).toBe("database");
    expect(body.total).toBe(1);
    expect(body.events[0]?.target).toContain("[REDACTED]");
    expect(body.events[0]?.target).not.toContain("pg-secret-token-888");

    // 3. Retention pruning trims cleanly without touching PostgreSQL sequences.
    await pruneActivityEvents(1);
    expect(await prisma.activityEvent.count()).toBeLessThanOrEqual(1);
  } finally {
    unregister();
    clearActivities();
    vi.stubEnv("PINGUFUNK_WRITES_ENABLED", "1");
    await prisma.activityEvent.deleteMany({ where: { target: { contains: marker } } });
    await prisma.$disconnect();
  }
});

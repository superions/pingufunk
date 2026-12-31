import { afterEach, expect, it, vi } from "vitest";
import { DatabaseSync } from "node:sqlite";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { NextRequest } from "next/server";
import { checkSqliteSchema } from "../../scripts/check-sqlite-schema.mjs";
import { createSqliteClient } from "../../scripts/create-prisma-client.mjs";
import { createSnapshot } from "../../scripts/postgresql-snapshot.mjs";
import { transitionSqliteSnapshot } from "../../scripts/sqlite-baseline.mjs";

const directories: string[] = [];
let disconnect: (() => Promise<void>) | undefined;
afterEach(async () => {
  await disconnect?.();
  disconnect = undefined;
  delete (globalThis as { prisma?: unknown }).prisma;
  vi.unstubAllEnvs();
  vi.resetModules();
  for (const dir of directories.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function location() {
  const dir = mkdtempSync(path.join(tmpdir(), "pingufunk-sqlite-qa-"));
  directories.push(dir);
  return path.join(dir, "database.sqlite");
}
function environment(filename: string) {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    DATABASE_URL: `file:${filename}`,
  };
  delete env.DATABASE_URL_FILE;
  delete env.DATABASE_PROVIDER;
  return env;
}
function tool(script: string, filename: string, args: string[] = []) {
  return spawnSync(process.execPath, [path.resolve("scripts", script), ...args], {
    env: environment(filename),
    encoding: "utf8",
    timeout: 30_000,
  });
}
function hash(filename: string) {
  return createHash("sha256").update(readFileSync(filename)).digest("hex");
}
function seed(filename: string, bootstrap: boolean) {
  const db = new DatabaseSync(filename);
  try {
    if (bootstrap) db.exec(readFileSync("prisma/legacy/sqlite/init-db.sql", "utf8"));
    const timestamp = Date.parse("2026-09-30T12:00:00.123Z");
    db.prepare("INSERT INTO Config(key,value) VALUES (?,?)").run(
      "qa.config",
      "synthetic-persisted"
    );
    db.prepare("INSERT INTO TvdbSeries(id,name,aliases,cachedAt,expiresAt) VALUES (?,?,?,?,?)").run(
      7123,
      "Synthetic",
      '["Original"]',
      timestamp,
      timestamp + 60000
    );
    db.prepare(
      "INSERT INTO TvdbEpisode(id,seriesId,seasonNumber,episodeNumber,name,aired) VALUES (?,?,?,?,?,?)"
    ).run(41, 7123, 2, 3, "Original Episode", timestamp);
    db.prepare(
      "INSERT INTO Download(id,title,url,category,status,size,filePath,createdAt,completedAt) VALUES (?,?,?,?,?,?,?,?,?)"
    ).run(
      "original-job",
      "Synthetic.S02E03",
      "https://example.invalid/video",
      "sonarr",
      "failed",
      BigInt("9007199254741115"),
      "/synthetic/jobs/original.mkv",
      timestamp,
      null
    );
    db.prepare(
      "INSERT INTO GeneratedRuleset(id,topic,tvdbId,showName,filters,createdAt,updatedAt) VALUES (?,?,?,?,?,?,?)"
    ).run(
      "original-rule",
      "Synthetic Topic",
      7123,
      "Synthetic",
      '[{"regex":"\\\\d+"}]',
      timestamp,
      timestamp
    );
    db.prepare(
      "INSERT INTO TopicCategory(id,topic,category,tmdbId,cachedAt) VALUES (?,?,?,?,?)"
    ).run("original-category", "Synthetic Topic", "tv", null, timestamp);
  } finally {
    db.close();
  }
}

// Multiple real CLI processes plus client startup exceed the default unit budget
// on a cold CI runner. Each child remains bounded and teardown still disconnects.
it.each(["bootstrap", "migrated"])(
  "preserves %s SQLite data through readiness, real client writes and restart",
  async (variant) => {
    let filename = location();
    if (variant === "migrated") {
      const first = tool("database-migrate.mjs", filename);
      expect(first.status, first.stderr).toBe(0);
      const beforeRepeat = hash(filename);
      expect(tool("database-migrate.mjs", filename).status).toBe(0);
      expect(hash(filename)).toBe(beforeRepeat);
    }
    seed(filename, variant === "bootstrap");
    if (variant === "bootstrap") {
      const original = filename;
      const originalHash = hash(original);
      expect(() => checkSqliteSchema(original)).toThrow("SQLite schema incompatible");
      const snapshot = await createSnapshot(original, path.join(path.dirname(original), "backup"));
      filename = path.join(path.dirname(original), "current.sqlite");
      transitionSqliteSnapshot({
        snapshotPath: snapshot.snapshotPath,
        expectedHash: snapshot.sha256,
        targetPath: filename,
      });
      expect(hash(original)).toBe(originalHash);
    }
    const beforeReadiness = hash(filename);
    checkSqliteSchema(filename);
    const readiness = tool("check-database-schema.mjs", filename);
    expect(readiness.status, readiness.stderr).toBe(0);
    expect(readiness.stdout).toBe("sqlite schema ready\n");
    expect(hash(filename)).toBe(beforeReadiness);
    const localStart = tool("application-entrypoint.mjs", filename, ["start", "--help"]);
    expect(localStart.status, localStart.stderr).toBe(0);
    expect(hash(filename)).toBe(beforeReadiness);

    vi.stubEnv("DATABASE_PROVIDER", undefined);
    vi.stubEnv("DATABASE_URL", `file:${filename}`);
    vi.stubEnv("DATABASE_URL_FILE", undefined);
    vi.stubEnv("PINGUFUNK_WRITES_ENABLED", undefined);
    delete (globalThis as { prisma?: unknown }).prisma;
    const { prisma, databaseProvider } = await import("@/lib/db");
    disconnect = () => prisma.$disconnect();
    expect(databaseProvider).toBe("sqlite");
    // R2.1a: SQLite runtime connections enable WAL + foreign_keys + memory temp_store + 16 MiB cache.
    const [journalRow] =
      await prisma.$queryRawUnsafe<Array<{ journal_mode: string }>>("PRAGMA journal_mode");
    const [fkRow] =
      await prisma.$queryRawUnsafe<Array<{ foreign_keys: number }>>("PRAGMA foreign_keys");
    const [tempStoreRow] =
      await prisma.$queryRawUnsafe<Array<{ temp_store: number }>>("PRAGMA temp_store");
    const [cacheSizeRow] =
      await prisma.$queryRawUnsafe<Array<{ cache_size: number }>>("PRAGMA cache_size");
    expect(journalRow.journal_mode.toLowerCase()).toBe("wal");
    expect(Number(fkRow.foreign_keys)).toBe(1);
    expect(Number(tempStoreRow.temp_store)).toBe(2);
    expect(Number(cacheSizeRow.cache_size)).toBe(-16384);
    expect((await prisma.config.findUnique({ where: { key: "qa.config" } }))?.value).toBe(
      "synthetic-persisted"
    );
    const show = await prisma.tvdbSeries.findUnique({
      where: { id: 7123 },
      include: { episodes: true },
    });
    expect(show?.aliases).toBe('["Original"]');
    expect(show?.episodes[0]).toMatchObject({ id: 41, seasonNumber: 2, episodeNumber: 3 });
    expect(show?.cachedAt.toISOString()).toBe("2026-09-30T12:00:00.123Z");
    const job = await prisma.download.findUnique({ where: { id: "original-job" } });
    expect(job).toMatchObject({
      size: BigInt("9007199254741115"),
      filePath: "/synthetic/jobs/original.mkv",
      completedAt: null,
      status: "failed",
    });
    const originalRule = await prisma.generatedRuleset.findUnique({
      where: { id: "original-rule" },
    });
    expect(originalRule).toMatchObject({
      filters: '[{"regex":"\\\\d+"}]',
      priority: 0,
      seasonOffset: 0,
      episodeOffset: 0,
      staticSeason: null,
      seasonMapJson: "{}",
      extractField: "title",
    });
    await prisma.generatedRuleset.create({
      data: {
        id: "second-series-rule",
        topic: "Synthetic Topic",
        tvdbId: 9999,
        showName: "Other series",
      },
    });
    // R3.1b: Multiple rulesets coexist cleanly on the same (tvdbId, topic) with distinct priorities.
    await prisma.generatedRuleset.create({
      data: {
        id: "sibling-series-rule",
        topic: "Synthetic Topic",
        tvdbId: 7123,
        showName: "Synthetic Series Fallback",
        priority: 10,
        seasonMapJson: '{"2024":8}',
        extractField: "description",
      },
    });
    const samePairRules = await prisma.generatedRuleset.findMany({
      where: { tvdbId: 7123, topic: "Synthetic Topic" },
      orderBy: [{ priority: "asc" }, { id: "asc" }],
    });
    expect(samePairRules.map((r) => r.id)).toEqual(["original-rule", "sibling-series-rule"]);
    expect(
      (
        await prisma.generatedRuleset.findFirst({
          where: { tvdbId: 9999, topic: "Synthetic Topic" },
        })
      )?.id
    ).toBe("second-series-rule");
    await prisma.generatedRuleset.deleteMany({
      where: { id: { in: ["second-series-rule", "sibling-series-rule"] } },
    });
    expect(
      (await prisma.topicCategory.findUnique({ where: { id: "original-category" } }))?.tmdbId
    ).toBeNull();
    const episode = await prisma.tvdbEpisode.create({
      data: { seriesId: 7123, seasonNumber: 2, episodeNumber: 4 },
    });
    expect(episode.id).toBeGreaterThan(41);

    const { POST, GET } = await import("@/app/api/settings/route");
    expect(
      (
        await POST(
          new NextRequest("http://localhost/api/settings", {
            method: "POST",
            body: JSON.stringify({ key: "matching.movie.yearTolerance", value: "2" }),
          })
        )
      ).status
    ).toBe(200);
    vi.stubEnv("PINGUFUNK_WRITES_ENABLED", "0");
    await expect(
      prisma.config.update({ where: { key: "qa.config" }, data: { value: "forbidden" } })
    ).rejects.toThrow("Application writes are disabled");
    await expect(
      prisma.$executeRaw`UPDATE "Config" SET value='forbidden' WHERE key='qa.config'`
    ).rejects.toThrow("Application writes are disabled");
    await expect(
      prisma.$executeRawUnsafe(
        'UPDATE "Config" SET value=$1 WHERE key=$2',
        "forbidden",
        "qa.config"
      )
    ).rejects.toThrow("Application writes are disabled");
    expect((await prisma.config.findUnique({ where: { key: "qa.config" } }))?.value).toBe(
      "synthetic-persisted"
    );
    expect(
      (await prisma.config.findUnique({ where: { key: "matching.movie.yearTolerance" } }))?.value
    ).toBe("2");
    expect((await GET(new NextRequest("http://localhost/api/settings?key=qa.config"))).status).toBe(
      200
    );
    const { GET: system } = await import("@/app/api/system/route");
    const response = await system();
    expect(response.status).toBe(200);
    expect((await response.json()).database).toMatchObject({
      provider: "sqlite",
      shows: 1,
      episodes: 2,
      configEntries: 2,
    });
    vi.stubEnv("DATABASE_URL", `file:${filename}-other`);
    vi.resetModules();
    await expect(import("@/lib/db")).rejects.toThrow("restart the application");
    expect(existsSync(`${filename}-other`)).toBe(false);
    vi.stubEnv("DATABASE_URL", `file:${filename}`);
    await prisma.$disconnect();
    delete (globalThis as { prisma?: unknown }).prisma;
    vi.resetModules();
    const restarted = await import("@/lib/db");
    disconnect = () => restarted.prisma.$disconnect();
    expect((await restarted.prisma.config.findUnique({ where: { key: "qa.config" } }))?.value).toBe(
      "synthetic-persisted"
    );
    expect(
      (await restarted.prisma.config.findUnique({ where: { key: "matching.movie.yearTolerance" } }))
        ?.value
    ).toBe("2");
    expect(
      (await restarted.prisma.download.findUnique({ where: { id: "original-job" } }))?.size
    ).toBe(BigInt("9007199254741115"));
    const inspect = new DatabaseSync(filename, { readOnly: true });
    try {
      expect(
        inspect.prepare("SELECT name FROM sqlite_master WHERE name='MigrationCheckpoint'").get()
      ).toBeUndefined();
      expect(inspect.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
    } finally {
      inspect.close();
    }
  },
  60_000
);

it("refuses missing or incompatible SQLite databases without creating or repairing them", () => {
  const filename = location();
  const missing = tool("application-entrypoint.mjs", filename, ["start"]);
  expect(missing.status).not.toBe(0);
  expect(existsSync(filename)).toBe(false);
  seed(filename, true);
  const db = new DatabaseSync(filename);
  db.exec("ALTER TABLE Config ADD COLUMN unexpected TEXT");
  db.close();
  const before = hash(filename);
  expect(tool("check-database-schema.mjs", filename).status).not.toBe(0);
  expect(hash(filename)).toBe(before);
});

it("keeps read-only SQLite databases untouched without failing on WAL PRAGMA (R2.1a)", async () => {
  const filename = location();
  expect(tool("database-migrate.mjs", filename).status).toBe(0);
  seed(filename, false);

  // 1. Maintenance mode (PINGUFUNK_WRITES_ENABLED=0): no WAL mode switch, no -wal file created.
  const maintClient = createSqliteClient({ url: `file:${filename}`, writesEnabled: false });
  try {
    const [journal] =
      await maintClient.$queryRawUnsafe<Array<{ journal_mode: string }>>("PRAGMA journal_mode");
    const [fk] =
      await maintClient.$queryRawUnsafe<Array<{ foreign_keys: number }>>("PRAGMA foreign_keys");
    expect(journal.journal_mode.toLowerCase()).toBe("delete");
    expect(Number(fk.foreign_keys)).toBe(1);
    expect(existsSync(`${filename}-wal`)).toBe(false);
  } finally {
    await maintClient.$disconnect();
  }

  // 2. Read-only filesystem mount (chmod 0444): SQLITE_READONLY on WAL PRAGMA degrades cleanly.
  chmodSync(filename, 0o444);
  const roFileClient = createSqliteClient({ url: `file:${filename}`, writesEnabled: true });
  try {
    const row = await roFileClient.config.findUnique({ where: { key: "qa.config" } });
    expect(row?.value).toBe("synthetic-persisted");
    const [fk] =
      await roFileClient.$queryRawUnsafe<Array<{ foreign_keys: number }>>("PRAGMA foreign_keys");
    expect(Number(fk.foreign_keys)).toBe(1);
  } finally {
    await roFileClient.$disconnect();
    chmodSync(filename, 0o600);
  }
});

it("runs independent SQLite maintenance (expired TopicCategory prune + PRAGMA optimize + PASSIVE WAL checkpoint) without catalogue sync (R2.1b)", async () => {
  const filename = location();
  vi.stubEnv("DATABASE_URL", `file:${filename}`);
  vi.stubEnv("DATABASE_PROVIDER", undefined);
  vi.stubEnv("DATABASE_URL_FILE", undefined);
  vi.stubEnv("PINGUFUNK_WRITES_ENABLED", "1");

  expect(tool("database-auto-migrate.mjs", filename).status).toBe(0);
  vi.resetModules();
  const { prisma } = await import("@/lib/db");
  const { runDatabaseMaintenance } = await import("@/server/db-maintenance");
  try {
    const now = new Date();
    const expired = new Date(now.getTime() - 60_000);
    const active = new Date(now.getTime() + 3_600_000);
    await prisma.topicCategory.createMany({
      data: [
        { topic: "R21bExpiredTopic", category: "unknown", expiresAt: expired },
        { topic: "R21bActiveTopic", category: "tv", expiresAt: active },
      ],
    });

    // Read-only mode performs 0 writes and skips maintenance.
    vi.stubEnv("PINGUFUNK_WRITES_ENABLED", "0");
    const skipped = await runDatabaseMaintenance(now);
    expect(skipped.skipped).toBe(true);
    expect(await prisma.topicCategory.count()).toBe(2);

    // Write mode prunes expired TopicCategory and succeeds on PRAGMA optimize + PASSIVE WAL checkpoint.
    vi.stubEnv("PINGUFUNK_WRITES_ENABLED", "1");
    const ran = await runDatabaseMaintenance(now);
    expect(ran.skipped).toBe(false);
    expect(ran.pruned.topicCategories).toBe(1);
    expect(ran.sqliteOptimized).toBe(true);
    expect(ran.sqliteWalCheckpointed).toBe(true);
    expect(await prisma.topicCategory.findMany({ select: { topic: true } })).toEqual([
      { topic: "R21bActiveTopic" },
    ]);
  } finally {
    await prisma.$disconnect();
    (globalThis as { prisma?: unknown }).prisma = undefined;
  }
});

it("persists redacted ActivityEvent rows across restarts, honors PINGUFUNK_WRITES_ENABLED=0, and prunes retention cap on SQLite (R6.5)", async () => {
  const filename = location();
  vi.stubEnv("DATABASE_URL", `file:${filename}`);
  vi.stubEnv("DATABASE_PROVIDER", undefined);
  vi.stubEnv("DATABASE_URL_FILE", undefined);
  vi.stubEnv("PINGUFUNK_API_KEY", "sqlite-secret-token-999");

  expect(tool("database-auto-migrate.mjs", filename).status).toBe(0);
  vi.resetModules();
  const { prisma } = await import("@/lib/db");
  const { clearActivities, recordActivity } = await import("@/lib/activity-log");
  const { flushActivityPersistence, pruneActivityEvents, registerActivityPersistence } =
    await import("@/server/activity-store");
  const { GET: getDiagnostics } = await import("@/app/api/diagnostics/route");

  const unregister = registerActivityPersistence();
  try {
    clearActivities();

    // 1. Read-only mode writes 0 rows to ActivityEvent.
    vi.stubEnv("PINGUFUNK_WRITES_ENABLED", "0");
    recordActivity({
      category: "sync",
      type: "catalogue.diff",
      target: "Must-Not-Persist-ReadOnly",
      outcome: "ok",
    });
    await flushActivityPersistence();
    expect(await prisma.activityEvent.count()).toBe(0);

    // 2. Write mode persists redacted events and survives ring-buffer wipe (restart).
    vi.stubEnv("PINGUFUNK_WRITES_ENABLED", "1");
    recordActivity({
      category: "sync",
      type: "catalogue.full",
      target: "Filmliste sqlite-secret-token-999",
      outcome: "ok",
      detail: "Sync ok sqlite-secret-token-999",
    });
    recordActivity({
      category: "download",
      type: "download.completed",
      target: "Tatort.S01E01",
      outcome: "ok",
    });
    recordActivity({
      category: "sync",
      type: "inventory.sonarr",
      target: "Sonarr-Sync",
      outcome: "ok",
    });
    await flushActivityPersistence();
    expect(await prisma.activityEvent.count()).toBe(3);

    // Simulate process restart by clearing the in-memory ring buffer
    clearActivities();
    const res = await getDiagnostics(
      new NextRequest("http://localhost/api/diagnostics?filter=sync&q=Filmliste")
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      source: string;
      total: number;
      events: Array<{ target: string; detail?: string; category: string }>;
    };
    expect(body.source).toBe("database");
    expect(body.total).toBe(1);
    expect(body.events[0]?.category).toBe("sync");
    expect(body.events[0]?.target).toContain("[REDACTED]");
    expect(body.events[0]?.target).not.toContain("sqlite-secret-token-999");
    expect(body.events[0]?.detail).not.toContain("sqlite-secret-token-999");

    // 3. Retention pruning enforces maxRows cap cleanly.
    const pruned = await pruneActivityEvents(2);
    expect(pruned).toBe(1);
    expect(await prisma.activityEvent.count()).toBe(2);
  } finally {
    unregister();
    clearActivities();
    await prisma.$disconnect();
    (globalThis as { prisma?: unknown }).prisma = undefined;
  }
});

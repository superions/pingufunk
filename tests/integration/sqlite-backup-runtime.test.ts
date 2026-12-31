import { afterEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import { NextRequest } from "next/server";
import { selectedTestBackends, type TestBackend } from "./backend-selection";

const backends = selectedTestBackends();
const pgUrl = process.env.PINGUFUNK_TEST_DATABASE_URL;
if (backends.includes("postgresql")) {
  if (process.env.PINGUFUNK_REQUIRE_PG_TESTS !== "1") {
    throw new Error("PostgreSQL integration project requires PINGUFUNK_REQUIRE_PG_TESTS=1");
  }
  const target = new URL(pgUrl ?? "");
  if (
    !["postgres:", "postgresql:"].includes(target.protocol) ||
    !["localhost", "127.0.0.1"].includes(target.hostname) ||
    target.pathname !== "/pingufunk_qa"
  ) {
    throw new Error("Disposable loopback PostgreSQL required");
  }
}

let directory: string | undefined;
let disconnect: (() => Promise<void>) | undefined;

afterEach(async () => {
  await disconnect?.();
  disconnect = undefined;
  delete (globalThis as { prisma?: unknown }).prisma;
  vi.unstubAllEnvs();
  vi.resetModules();
  if (directory) rmSync(directory, { recursive: true, force: true });
  directory = undefined;
});

async function setupDisposableBackend(provider: TestBackend) {
  directory = mkdtempSync(path.join(tmpdir(), "pingufunk-r73-backup-"));
  let url = `file:${path.join(directory, "rundfunkarr.db")}`;
  if (provider === "postgresql") {
    const target = new URL(pgUrl!);
    target.searchParams.set("schema", "r73_backup");
    url = target.href;
  }
  vi.stubEnv("DATABASE_URL", url);
  vi.stubEnv("DATABASE_URL_FILE", undefined);
  vi.stubEnv("DATABASE_PROVIDER", provider);
  vi.stubEnv("PINGUFUNK_WRITES_ENABLED", "1");

  const migrated = spawnSync(process.execPath, [path.resolve("scripts/database-migrate.mjs")], {
    env: process.env,
    encoding: "utf8",
    timeout: 30_000,
  });
  expect(migrated.status).toBe(0);
  vi.resetModules();

  const { prisma } = await import("@/lib/db");
  disconnect = () => prisma.$disconnect();
  await prisma.generatedRuleset.deleteMany();
  await prisma.download.deleteMany();
  await prisma.config.deleteMany();
  return { prisma, directory };
}

async function readStreamToBuffer(stream: ReadableStream<Uint8Array>): Promise<Buffer> {
  const reader = stream.getReader();
  const chunks: Buffer[] = [];
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value) chunks.push(Buffer.from(value));
  }
  return Buffer.concat(chunks);
}

describe("Online SQLite backup & replace-mode config import runtime (R7.3)", () => {
  for (const provider of backends) {
    it(`handles GET /api/system/backup and stream cleanup lifecycle on real ${provider}`, async () => {
      const { prisma, directory: testDir } = await setupDisposableBackend(provider);

      // Seed representative operative rows.
      await prisma.config.createMany({
        data: [
          { key: "download.quality", value: "1080p" },
          { key: "internal.queue.paused", value: "false" },
        ],
      });
      await prisma.generatedRuleset.create({
        data: {
          id: "r73-backup-rule",
          topic: "Feuer & Flamme",
          tvdbId: 329324,
          showName: "Feuer & Flamme",
          germanName: "Feuer & Flamme",
          matchingStrategy: "SeasonAndEpisodeNumber",
          filters: "[]",
          episodeRegex: "Folge\\s*(\\d+)",
          seasonRegex: "Staffel\\s*(\\d+)",
          titleRegexRules: "[]",
        },
      });
      await prisma.download.create({
        data: {
          id: "r73-backup-download",
          title: "Feuer.und.Flamme.S08E01.1080p",
          url: "https://cdn.example/feuer-s08e01.mp4",
          category: "sonarr",
          status: "queued",
          totalSize: 123_456_789n,
        },
      });

      const { GET: getSystemBackup } = await import("@/app/api/system/backup/route");

      if (provider === "postgresql") {
        const res = await getSystemBackup(new NextRequest("http://localhost/api/system/backup"));
        expect(res.status).toBe(400);
        const body = (await res.json()) as { error?: string };
        expect(body.error).toContain("pg_dump");
        return;
      }

      // Create a sibling reconstructible catalogue.sqlite that MUST NOT be folded into the backup.
      const catalogueDb = new DatabaseSync(path.join(testDir, "catalogue.sqlite"));
      catalogueDb.exec("CREATE TABLE CatalogueDummy (id INTEGER PRIMARY KEY, label TEXT)");
      catalogueDb.exec("INSERT INTO CatalogueDummy (label) VALUES ('do-not-backup')");
      catalogueDb.close();

      // 1. Direct stream lifecycle check: temp file exists while reading chunk 1, then vanishes on EOF.
      const { createOnlineSqliteBackup, createBackupDownloadStream } =
        await import("@/server/sqlite-backup");
      const customTempRoot = path.join(testDir, "backup-tmp");
      const handle = await createOnlineSqliteBackup({ tempRoot: customTempRoot });
      expect(existsSync(handle.filePath)).toBe(true);
      expect(handle.sizeBytes).toBeGreaterThan(4096);

      const stream = createBackupDownloadStream(handle, { highWaterMark: 4096 });
      const reader = stream.getReader();
      const firstChunk = await reader.read();
      expect(firstChunk.done).toBe(false);
      expect(firstChunk.value?.byteLength).toBeGreaterThan(0);
      // Temp file must still exist while stream is actively being consumed (never unlinked early).
      expect(existsSync(handle.filePath)).toBe(true);

      const remainingChunks: Buffer[] = [Buffer.from(firstChunk.value!)];
      while (true) {
        const next = await reader.read();
        if (next.done) break;
        if (next.value) remainingChunks.push(Buffer.from(next.value));
      }
      // Temp directory is removed deterministically once stream finishes.
      expect(existsSync(handle.tempDir)).toBe(false);

      const streamedBytes = Buffer.concat(remainingChunks);
      expect(streamedBytes.byteLength).toBe(handle.sizeBytes);

      // Verify restored copy opens cleanly, passes PRAGMA quick_check, is DELETE journal mode,
      // includes operative rows, and excludes reconstructible catalogue.sqlite tables.
      const restoredPath = path.join(testDir, "restored.sqlite");
      writeFileSync(restoredPath, streamedBytes);
      const restoredDb = new DatabaseSync(restoredPath, { readOnly: true });
      try {
        const check = restoredDb.prepare("PRAGMA quick_check").all() as Array<{
          quick_check: string;
        }>;
        expect(check).toEqual([{ quick_check: "ok" }]);
        const journal = restoredDb.prepare("PRAGMA journal_mode").get() as {
          journal_mode: string;
        };
        expect(journal.journal_mode.toLowerCase()).toBe("delete");
        const cfg = restoredDb
          .prepare("SELECT value FROM Config WHERE key = 'download.quality'")
          .get() as { value: string };
        expect(cfg.value).toBe("1080p");
        const rule = restoredDb
          .prepare("SELECT topic FROM GeneratedRuleset WHERE id = 'r73-backup-rule'")
          .get() as { topic: string };
        expect(rule.topic).toBe("Feuer & Flamme");
        const dl = restoredDb
          .prepare("SELECT title FROM Download WHERE id = 'r73-backup-download'")
          .get() as { title: string };
        expect(dl.title).toBe("Feuer.und.Flamme.S08E01.1080p");
        const tables = restoredDb
          .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
          .all() as Array<{ name: string }>;
        expect(tables.some((t) => t.name === "CatalogueDummy")).toBe(false);
      } finally {
        restoredDb.close();
      }

      // 2. Client abort (mid-stream cancel) also cleans up the temporary backup directory immediately.
      const abortHandle = await createOnlineSqliteBackup({ tempRoot: customTempRoot });
      const abortStream = createBackupDownloadStream(abortHandle, { highWaterMark: 4096 });
      const abortReader = abortStream.getReader();
      const firstAbortChunk = await abortReader.read();
      expect(firstAbortChunk.done).toBe(false);
      expect(existsSync(abortHandle.filePath)).toBe(true);
      await abortReader.cancel("client disconnected");
      expect(existsSync(abortHandle.tempDir)).toBe(false);

      // 3. HTTP route works read-only even in maintenance mode (PINGUFUNK_WRITES_ENABLED=0).
      vi.stubEnv("PINGUFUNK_WRITES_ENABLED", "0");
      const httpRes = await getSystemBackup(new NextRequest("http://localhost/api/system/backup"));
      expect(httpRes.status).toBe(200);
      expect(httpRes.headers.get("content-type")).toBe("application/vnd.sqlite3");
      expect(httpRes.headers.get("cache-control")).toBe("no-store");
      expect(httpRes.headers.get("content-disposition")).toMatch(
        /^attachment; filename="pingufunk-backup-\d{8}-\d{6}\.sqlite"$/
      );
      const httpBytes = await readStreamToBuffer(httpRes.body!);
      expect(httpBytes.byteLength).toBe(Number(httpRes.headers.get("content-length")));
      expect(httpBytes.subarray(0, 16).toString("utf8")).toBe("SQLite format 3\0");
    });

    it(`executes dry-run and atomic mode=replace config import on real ${provider} without touching internal.*`, async () => {
      const { prisma } = await setupDisposableBackend(provider);
      const { POST: importConfig } = await import("@/app/api/settings/import/route");
      const { CONFIG_BACKUP_SCHEMA } = await import("@/lib/config-backup");

      await prisma.config.createMany({
        data: [
          { key: "download.quality", value: "all" },
          { key: "download.categories", value: "dokus,klassiker" },
          { key: "matching.strategy", value: "fuzzy" },
          { key: "internal.queue.paused", value: "true" },
        ],
      });
      await prisma.generatedRuleset.createMany({
        data: [
          {
            id: "r73-keep-rule",
            topic: "Feuer & Flamme",
            tvdbId: 329324,
            showName: "Feuer & Flamme",
            germanName: "Feuer & Flamme",
            priority: 0,
            matchingStrategy: "SeasonAndEpisodeNumber",
            filters: "[]",
            episodeRegex: "Folge\\s*(\\d+)",
            seasonRegex: "Staffel\\s*(\\d+)",
            titleRegexRules: "[]",
          },
          {
            id: "r73-obsolete-rule",
            topic: "Alter Eintrag",
            tvdbId: 999001,
            showName: "Alte Serie",
            germanName: "Alte Serie",
            priority: 0,
            matchingStrategy: "ItemTitleExact",
            filters: "[]",
            episodeRegex: "",
            seasonRegex: "",
            titleRegexRules: "[]",
          },
        ],
      });

      const backupPayload = JSON.stringify({
        schema: CONFIG_BACKUP_SCHEMA,
        exportedAt: "2026-12-31T12:00:00.000Z",
        settings: {
          "download.quality": "1080p",
        },
        rulesets: [
          {
            id: "r73-keep-rule",
            topic: "Feuer & Flamme",
            tvdbId: 329324,
            showName: "Feuer & Flamme",
            germanName: "Feuer & Flamme",
            priority: 0,
            matchingStrategy: "SeasonAndEpisodeNumber",
            filters: "[]",
            episodeRegex: "Folge\\s*(\\d+)",
            seasonRegex: "Staffel\\s*(\\d+)",
            titleRegexRules: "[]",
          },
        ],
        youtube: null,
      });

      // Invalid mode fails closed with HTTP 400.
      const invalidModeRes = await importConfig(
        new NextRequest("http://localhost/api/settings/import?mode=overwrite", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: backupPayload,
        })
      );
      expect(invalidModeRes.status).toBe(400);

      // Dry-run in replace mode lists deletions with 0 DB mutations.
      const dryRunRes = await importConfig(
        new NextRequest("http://localhost/api/settings/import?dryRun=1&mode=replace", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: backupPayload,
        })
      );
      expect(dryRunRes.status).toBe(200);
      const dryRunBody = await dryRunRes.json();
      expect(dryRunBody.dryRun).toBe(true);
      expect(dryRunBody.mode).toBe("replace");
      expect(dryRunBody.diff.settingsRemoved).toEqual([
        { key: "download.categories", before: "dokus,klassiker" },
        { key: "matching.strategy", before: "fuzzy" },
      ]);
      expect(dryRunBody.diff.rulesetsRemoved).toEqual([
        {
          id: "r73-obsolete-rule",
          tvdbId: 999001,
          topic: "Alter Eintrag",
          showName: "Alte Serie",
        },
      ]);
      expect(await prisma.config.count()).toBe(4);
      expect(await prisma.generatedRuleset.count()).toBe(2);

      // Real atomic replace deletes unmatched exportable settings & rulesets, preserving internal.*.
      const replaceRes = await importConfig(
        new NextRequest("http://localhost/api/settings/import?mode=replace", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: backupPayload,
        })
      );
      expect(replaceRes.status).toBe(200);
      const replaceBody = await replaceRes.json();
      expect(replaceBody.dryRun).toBe(false);
      expect(replaceBody.mode).toBe("replace");

      const remainingConfig = await prisma.config.findMany({ orderBy: { key: "asc" } });
      expect(remainingConfig.map((r) => ({ key: r.key, value: r.value }))).toEqual([
        { key: "download.quality", value: "1080p" },
        { key: "internal.queue.paused", value: "true" },
      ]);
      const remainingRulesets = await prisma.generatedRuleset.findMany();
      expect(remainingRulesets.map((r) => r.id)).toEqual(["r73-keep-rule"]);
    });
  }
});

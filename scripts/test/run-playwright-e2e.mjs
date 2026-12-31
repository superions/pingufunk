#!/usr/bin/env node
// Deterministic Desktop Playwright E2E harness (`ui.e2e`):
// - Boots the real built Next.js standalone bundle against a disposable mkdtemp SQLite DB
//   and seeded local catalogue.sqlite (0 external live calls, 0 Docker).
// - Runs Playwright Chromium desktop specs serially against the ephemeral loopback server.
// - Terminates the server process group and deletes all temp DBs, downloads, traces, and
//   screenshots unconditionally in `finally` (2026-11-16 artifact hygiene).

import { spawn, spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { setTimeout as delay } from "node:timers/promises";

const REPO_ROOT = path.resolve(import.meta.dirname, "../..");
const STANDALONE_DIR = path.join(REPO_ROOT, ".next/standalone");
const STANDALONE_SERVER = path.join(STANDALONE_DIR, "server.js");
const E2E_UI_PASSWORD = "e2e-desktop-secret-2026";

async function findFreeLoopbackPort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      if (!addr || typeof addr === "string") {
        server.close(() => reject(new Error("Could not allocate loopback port")));
        return;
      }
      const { port } = addr;
      server.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

function ensureStandaloneBundleReady() {
  if (!existsSync(STANDALONE_SERVER)) {
    console.log("Standalone bundle missing; building production Next.js standalone bundle...");
    const built = spawnSync(process.execPath, [path.join(REPO_ROOT, "scripts/tooling/build.mjs")], {
      cwd: REPO_ROOT,
      env: { ...process.env, NEXT_TELEMETRY_DISABLED: "1" },
      stdio: "inherit",
      timeout: 300_000,
    });
    if (built.status !== 0) {
      throw new Error(`Next.js build failed with status ${built.status ?? "err"}`);
    }
  }
  const standaloneStatic = path.join(STANDALONE_DIR, ".next/static");
  const sourceStatic = path.join(REPO_ROOT, ".next/static");
  if (!existsSync(standaloneStatic) && existsSync(sourceStatic)) {
    symlinkSync(sourceStatic, standaloneStatic, "dir");
  }
  const standalonePublic = path.join(STANDALONE_DIR, "public");
  const sourcePublic = path.join(REPO_ROOT, "public");
  if (!existsSync(standalonePublic) && existsSync(sourcePublic)) {
    symlinkSync(sourcePublic, standalonePublic, "dir");
  }
  const standaloneScriptsDir = path.join(STANDALONE_DIR, "scripts");
  mkdirSync(standaloneScriptsDir, { recursive: true });
  for (const scriptName of [
    "resolve-database-url.mjs",
    "database-config.mjs",
    "create-prisma-client.mjs",
    "database-auto-migrate.mjs",
    "check-database-schema.mjs",
    "check-sqlite-schema.mjs",
    "sqlite-schema.mjs",
    "check-postgresql-schema.mjs",
    "download-directories.mjs",
  ]) {
    const dest = path.join(standaloneScriptsDir, scriptName);
    if (!existsSync(dest)) {
      copyFileSync(path.join(REPO_ROOT, "scripts", scriptName), dest);
    }
  }
}

function seedDisposableSqliteDatabases(workDir, dbPath, downloadsDir) {
  const migrateEnv = {
    ...process.env,
    DATABASE_PROVIDER: "sqlite",
    DATABASE_URL: `file:${dbPath}`,
    PINGUFUNK_WRITES_ENABLED: "1",
    DOWNLOAD_FOLDER_PATH: downloadsDir,
    E2E_CATALOGUE_PATH: path.join(workDir, "catalogue.sqlite"),
  };
  delete migrateEnv.DATABASE_URL_FILE;

  const migrated = spawnSync(
    process.execPath,
    [path.join(REPO_ROOT, "scripts/database-migrate.mjs")],
    {
      cwd: REPO_ROOT,
      env: migrateEnv,
      encoding: "utf8",
      timeout: 30_000,
    }
  );
  if (migrated.status !== 0) {
    throw new Error(`E2E SQLite migration failed: ${migrated.stderr || migrated.stdout}`);
  }

  // Seed main SQLite DB via Prisma 7 + saveStoredEnrichment and catalogue.sqlite via SqliteCatalogueStore
  // so every column, hash, and FTS5 index matches production contracts 100%.
  const seedScript = `
    import path from "node:path";
    import { prisma } from "@/lib/db";
    import { saveStoredEnrichment } from "@/sources/enrichment-store";
    import { SqliteCatalogueStore } from "@/catalogue/store-sqlite";

    const downloadsDir = process.env.DOWNLOAD_FOLDER_PATH;
    const now = new Date();
    const expiresAt = new Date(Date.now() + 30 * 86_400_000);

    try {
      const configEntries = [
        ["download.path", downloadsDir],
        ["download.quality", "1080p"],
        ["download.convertToMkv", "false"],
        ["matching.minDuration", "15"],
        ["system.setupComplete", "true"],
        ["internal.queue.paused", "true"],
        ["integration.sonarr.enabled", "true"],
        ["integration.sonarr.url", "http://127.0.0.1:18989"],
        ["provider.srf.enabled", "false"],
      ];
      for (const [key, value] of configEntries) {
        await prisma.config.upsert({ where: { key }, create: { key, value }, update: { value } });
      }

      await prisma.arrSeries.create({
        data: {
          tvdbId: 777001,
          sonarrId: 41,
          title: "Nordlicht Krimi",
          aliasesJson: JSON.stringify(["Nordlicht"]),
          tagsJson: "[]",
          seriesType: "standard",
          monitored: true,
          syncedAt: now,
          episodes: {
            create: [
              {
                sonarrEpisodeId: 501,
                seasonNumber: 1,
                episodeNumber: 1,
                absoluteEpisodeNumber: 1,
                title: "Schatten am Fjord",
                airDate: "2026-10-01",
                airDateUtc: new Date("2026-10-01T19:00:00Z"),
                runtimeMinutes: 45,
                monitored: true,
                hasFile: false,
                cutoffUnmet: false,
                syncedAt: now,
              },
              {
                sonarrEpisodeId: 502,
                seasonNumber: 1,
                episodeNumber: 2,
                absoluteEpisodeNumber: 2,
                title: "Sturm im Hafen",
                airDate: "2026-10-08",
                airDateUtc: new Date("2026-10-08T19:00:00Z"),
                runtimeMinutes: 45,
                monitored: true,
                hasFile: false,
                cutoffUnmet: false,
                syncedAt: now,
              },
            ],
          },
        },
      });

      await prisma.tvdbSeries.create({
        data: {
          id: 777001,
          name: "Nordlicht Krimi",
          germanName: "Nordlicht Krimi",
          aliases: JSON.stringify(["Nordlicht"]),
          expiresAt,
          episodes: {
            create: [
              {
                seasonNumber: 1,
                episodeNumber: 1,
                absoluteNumber: 1,
                name: "Schatten am Fjord",
                aired: new Date("2026-10-01T19:00:00Z"),
                runtime: 45,
              },
              {
                seasonNumber: 1,
                episodeNumber: 2,
                absoluteNumber: 2,
                name: "Sturm im Hafen",
                aired: new Date("2026-10-08T19:00:00Z"),
                runtime: 45,
              },
            ],
          },
        },
      });

      for (const [videoUrl, width, height] of [
        ["https://cdn.e2e.invalid/nordlicht-s01e01-hd.mp4", 1920, 1080],
        ["https://cdn.e2e.invalid/nordlicht-s01e01-sd.mp4", 1280, 720],
        ["https://cdn.e2e.invalid/nordlicht-s01e01-low.mp4", 640, 360],
        ["https://cdn.e2e.invalid/nordlicht-s01e02-hd.mp4", 1920, 1080],
        ["https://cdn.e2e.invalid/nordlicht-s01e02-sd.mp4", 1280, 720],
        ["https://cdn.e2e.invalid/nordlicht-makingof.mp4", 1280, 720],
      ]) {
        await saveStoredEnrichment(videoUrl, {
          sourceModule: "ard",
          audioLanguage: "de",
          originalVersion: false,
          audioDescription: false,
          signLanguage: false,
          clearSpeech: false,
          subtitleLanguages: ["de"],
          availableUntil: new Date(Date.now() + 7 * 86_400_000),
          width,
          height,
          status: "ok",
        });
      }

      await prisma.download.create({
        data: {
          id: "e2e-history-completed-1",
          title: "Nordlicht.Krimi.S01E00.Pilot.GERMAN.1080p.WEB.H264-Pingufunk",
          url: "https://cdn.e2e.invalid/nordlicht-pilot-hd.mp4",
          category: "sonarr",
          status: "completed",
          progress: 100,
          size: 850_000_000n,
          totalSize: 850_000_000n,
          downloadedBytes: 850_000_000n,
          speed: 0n,
          filePath: path.join(downloadsDir, "sonarr", "Nordlicht.Krimi.S01E00.Pilot"),
          createdAt: new Date(Date.now() - 3_600_000),
          completedAt: new Date(Date.now() - 3_500_000),
        },
      });

      const store = new SqliteCatalogueStore(process.env.E2E_CATALOGUE_PATH);
      const nowSec = Math.floor(Date.now() / 1000);
      await store.replaceAll(
        [
          {
            id: "e2e-cat-1",
            channel: "ARD",
            topic: "Nordlicht Krimi",
            title: "Folge 1: Schatten am Fjord (S01/E01)",
            description: "Kriminalfall im hohen Norden.",
            duration: 2700,
            size: 980_000_000,
            broadcastAt: nowSec - 86400 * 3,
            catalogueUpdatedAt: nowSec,
            urlVideo: "https://cdn.e2e.invalid/nordlicht-s01e01-sd.mp4",
            urlVideoLow: "https://cdn.e2e.invalid/nordlicht-s01e01-low.mp4",
            urlVideoHd: "https://cdn.e2e.invalid/nordlicht-s01e01-hd.mp4",
            urlSubtitle: "https://cdn.e2e.invalid/nordlicht-s01e01.ttml",
            urlWebsite: "https://www.ardmediathek.de/video/nordlicht-s01e01",
            geo: "DE",
            isNew: false,
          },
          {
            id: "e2e-cat-2",
            channel: "ARD",
            topic: "Nordlicht Krimi",
            title: "Folge 2: Sturm im Hafen (S01/E02)",
            description: "Zweite Folge der Serie.",
            duration: 2720,
            size: 990_000_000,
            broadcastAt: nowSec - 86400 * 2,
            catalogueUpdatedAt: nowSec,
            urlVideo: "https://cdn.e2e.invalid/nordlicht-s01e02-sd.mp4",
            urlVideoLow: "",
            urlVideoHd: "https://cdn.e2e.invalid/nordlicht-s01e02-hd.mp4",
            urlSubtitle: "",
            urlWebsite: "https://www.ardmediathek.de/video/nordlicht-s01e02",
            geo: "DE",
            isNew: false,
          },
          {
            id: "e2e-cat-3",
            channel: "ARD",
            topic: "Nordlicht Krimi",
            title: "Making of Nordlicht Krimi",
            description: "Blick hinter die Kulissen.",
            duration: 900,
            size: 250_000_000,
            broadcastAt: nowSec - 86400,
            catalogueUpdatedAt: nowSec,
            urlVideo: "https://cdn.e2e.invalid/nordlicht-makingof.mp4",
            urlVideoLow: "",
            urlVideoHd: "",
            urlSubtitle: "",
            urlWebsite: "https://www.ardmediathek.de/video/nordlicht-makingof",
            geo: "DE",
            isNew: false,
          },
        ],
        { fullEtag: "e2e-seed", fullLastModified: new Date().toUTCString() }
      );
      await store.close();
    } finally {
      await prisma.$disconnect();
    }
  `;

  const seeded = spawnSync(
    process.execPath,
    [
      "--import",
      path.join(REPO_ROOT, "tests/fixtures/node-ts-alias-hook.mjs"),
      "--input-type=module",
      "-e",
      seedScript,
    ],
    {
      cwd: REPO_ROOT,
      env: migrateEnv,
      encoding: "utf8",
      timeout: 30_000,
    }
  );
  if (seeded.status !== 0) {
    throw new Error(`E2E database seed failed: ${seeded.stderr || seeded.stdout}`);
  }
}

async function waitForServerReady(baseUrl, serverProc, serverLogs, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (serverProc.exitCode !== null) {
      throw new Error(
        `Standalone server exited early (code ${serverProc.exitCode}):\n${serverLogs.join("")}`
      );
    }
    try {
      const response = await fetch(`${baseUrl}/api/health?mode=ready`, {
        signal: AbortSignal.timeout(2_000),
      });
      if (response.ok) return;
    } catch {
      /* Server still starting; retry until deadline. */
    }
    await delay(200);
  }
  throw new Error(
    `Standalone server did not become ready within ${timeoutMs}ms:\n${serverLogs.join("")}`
  );
}

function killProcessGroup(child) {
  if (!child || child.exitCode !== null || !child.pid) return;
  try {
    process.kill(-child.pid, "SIGTERM");
  } catch {
    try {
      child.kill("SIGTERM");
    } catch {
      /* Already exited. */
    }
  }
}

ensureStandaloneBundleReady();

const workDir = mkdtempSync(path.join(os.tmpdir(), "pingufunk-e2e-"));
const dbPath = path.join(workDir, "rundfunkarr.db");
const downloadsDir = path.join(workDir, "downloads");
const artifactsDir = path.join(workDir, "pw-artifacts");
mkdirSync(path.join(downloadsDir, "incomplete"), { recursive: true });
mkdirSync(artifactsDir, { recursive: true });

let serverProc = null;
const serverLogs = [];

try {
  seedDisposableSqliteDatabases(workDir, dbPath, downloadsDir);
  const port = await findFreeLoopbackPort();
  const baseUrl = `http://127.0.0.1:${port}`;

  const serverEnv = {
    ...process.env,
    NODE_ENV: "production",
    HOSTNAME: "127.0.0.1",
    PORT: String(port),
    DATABASE_PROVIDER: "sqlite",
    DATABASE_URL: `file:${dbPath}`,
    DOWNLOAD_FOLDER_PATH: downloadsDir,
    PINGUFUNK_WRITES_ENABLED: "1",
    PINGUFUNK_DISABLE_WORKER: "1",
    PINGUFUNK_UI_PASSWORD: E2E_UI_PASSWORD,
    PINGUFUNK_PUBLIC_URL: baseUrl,
    NODE_OPTIONS: `--import ${path.join(REPO_ROOT, "tests/e2e/e2e-mock-provider.mjs")}`,
  };
  delete serverEnv.DATABASE_URL_FILE;
  delete serverEnv.PINGUFUNK_UI_PASSWORD_FILE;
  delete serverEnv.PINGUFUNK_API_KEY;
  delete serverEnv.PINGUFUNK_API_KEY_FILE;
  delete serverEnv.PINGUFUNK_FORWARD_AUTH_SECRET;
  delete serverEnv.PINGUFUNK_FORWARD_AUTH_SECRET_FILE;

  serverProc = spawn(process.execPath, [STANDALONE_SERVER], {
    cwd: STANDALONE_DIR,
    env: serverEnv,
    detached: true,
    stdio: ["ignore", "pipe", "pipe"],
  });
  serverProc.stdout.on("data", (chunk) => serverLogs.push(chunk.toString("utf8")));
  serverProc.stderr.on("data", (chunk) => serverLogs.push(chunk.toString("utf8")));

  await waitForServerReady(baseUrl, serverProc, serverLogs);

  const playwrightCli = path.join(REPO_ROOT, "node_modules/@playwright/test/cli.js");
  const extraArgs = process.argv.slice(2);
  const exitCode = await new Promise((resolve, reject) => {
    const pwProc = spawn(
      process.execPath,
      [
        playwrightCli,
        "test",
        "--config",
        path.join(REPO_ROOT, "playwright.config.ts"),
        ...extraArgs,
      ],
      {
        cwd: REPO_ROOT,
        env: {
          ...process.env,
          PINGUFUNK_E2E_BASE_URL: baseUrl,
          PINGUFUNK_E2E_PASSWORD: E2E_UI_PASSWORD,
          PINGUFUNK_E2E_ARTIFACTS_DIR: artifactsDir,
        },
        stdio: "inherit",
      }
    );
    const timer = setTimeout(() => {
      pwProc.kill("SIGTERM");
      reject(new Error("Playwright E2E suite timed out after 150s"));
    }, 150_000);
    pwProc.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    pwProc.on("close", (code) => {
      clearTimeout(timer);
      resolve(code ?? 1);
    });
  });
  if (exitCode !== 0) {
    console.error("Standalone server logs (tail):");
    console.error(serverLogs.join("").slice(-4000));
    process.exitCode = exitCode;
  }
} finally {
  killProcessGroup(serverProc);
  if (serverProc && serverProc.exitCode === null) {
    await delay(300);
    if (serverProc.exitCode === null && serverProc.pid) {
      try {
        process.kill(-serverProc.pid, "SIGKILL");
      } catch {
        /* Already exited. */
      }
    }
  }
  rmSync(workDir, { recursive: true, force: true });
}

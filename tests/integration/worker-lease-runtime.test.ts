import { afterEach, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { createServer } from "node:http";
import { once } from "node:events";
import { selectedTestBackends } from "./backend-selection";

const backends = selectedTestBackends();
const pgUrl = process.env.PINGUFUNK_TEST_DATABASE_URL;
if (backends.includes("postgresql")) {
  if (process.env.PINGUFUNK_REQUIRE_PG_TESTS !== "1") {
    throw new Error("PostgreSQL integration project requires PINGUFUNK_REQUIRE_PG_TESTS=1");
  }
  const url = new URL(pgUrl ?? "");
  if (
    !["postgres:", "postgresql:"].includes(url.protocol) ||
    !["localhost", "127.0.0.1"].includes(url.hostname) ||
    url.pathname !== "/pingufunk_qa"
  )
    throw new Error("Disposable loopback PostgreSQL required");
}
afterEach(() => {
  delete (globalThis as { prisma?: unknown }).prisma;
  vi.unstubAllEnvs();
  vi.resetModules();
});

function fixture(env: NodeJS.ProcessEnv) {
  const child = spawn(
    process.execPath,
    [
      "--import",
      path.resolve("tests/fixtures/node-ts-alias-hook.mjs"),
      path.resolve("tests/fixtures/worker-lease-fixture.ts"),
    ],
    {
      env,
      stdio: ["ignore", "ignore", "pipe", "ipc"],
    }
  );
  let stderr = "";
  child.stderr?.setEncoding("utf8");
  child.stderr?.on("data", (chunk: string) => {
    stderr += chunk;
  });
  let next = 0;
  const pending = new Map<
    number,
    { resolve: (value: unknown) => void; reject: (error: Error) => void }
  >();
  let readyResolve!: () => void;
  let readyReject!: (error: Error) => void;
  const ready = new Promise<void>((resolve, reject) => {
    readyResolve = resolve;
    readyReject = reject;
  });
  const readyTimer = setTimeout(
    () => readyReject(new Error("Fixture readiness deadline exceeded")),
    10000
  );
  child.on(
    "message",
    (message: { ready?: boolean; id: number; value?: unknown; error?: string }) => {
      if (message.ready) {
        clearTimeout(readyTimer);
        readyResolve();
        return;
      }
      const request = pending.get(message.id);
      if (!request) return;
      pending.delete(message.id);
      if (message.error) request.reject(new Error("Fixture operation unavailable"));
      else request.resolve(message.value);
    }
  );
  child.on("error", () => readyReject(new Error("Fixture failed to spawn")));
  child.on("exit", () => {
    clearTimeout(readyTimer);
    readyReject(new Error(`Fixture exited before readiness${stderr ? `: ${stderr.trim()}` : ""}`));
    for (const request of pending.values()) request.reject(new Error("Fixture exited"));
    pending.clear();
  });
  return {
    child,
    ready,
    call: (action: string, job?: string) =>
      new Promise<unknown>((resolve, reject) => {
        const id = ++next;
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error("Fixture deadline exceeded"));
        }, 12000);
        pending.set(id, {
          resolve: (value) => {
            clearTimeout(timer);
            resolve(value);
          },
          reject: (error) => {
            clearTimeout(timer);
            reject(error);
          },
        });
        child.send({ id, action, job });
      }),
  };
}
async function stop(child: ChildProcess) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = once(child, "exit");
  child.kill("SIGTERM");
  const limit = setTimeout(() => child.kill("SIGKILL"), 2000);
  try {
    await exited;
  } finally {
    clearTimeout(limit);
  }
}

for (const provider of backends)
  it(`fences two real worker processes, expiry, late owner and recovery on ${provider}`, async () => {
    const root = mkdtempSync(path.join(tmpdir(), "pingufunk-worker-lease-"));
    const target = provider === "postgresql" ? new URL(pgUrl!) : null;
    target?.searchParams.set("schema", "p15_workers");
    const url = target?.href ?? `file:${path.join(root, "db.sqlite")}`;
    vi.stubEnv("DATABASE_URL", url);
    vi.stubEnv("DATABASE_URL_FILE", undefined);
    vi.stubEnv("DATABASE_PROVIDER", provider);
    vi.stubEnv("PINGUFUNK_WRITES_ENABLED", "1");
    vi.stubEnv("PINGUFUNK_WORKER_LEASE_TTL_MS", "2000");
    vi.stubEnv("PINGUFUNK_WORKER_LEASE_MARGIN_MS", "400");
    vi.stubEnv("PINGUFUNK_WORKER_LEASE_HEARTBEAT_MS", "200");
    vi.resetModules();
    expect(
      spawnSync(process.execPath, [path.resolve("scripts/database-migrate.mjs")], {
        env: process.env,
        encoding: "utf8",
        timeout: 30000,
      }).status
    ).toBe(0);
    const { prisma } = await import("../../src/lib/db");
    const { jobDirectoryName } = await import("../../src/lib/download-paths");
    const { WORKER_LEASE_KEY } = await import("../../src/server/worker-lease");
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      NODE_ENV: "test",
      PINGUFUNK_WORKER_LEASE_TTL_MS: "2500",
      PINGUFUNK_WORKER_LEASE_MARGIN_MS: "500",
      PINGUFUNK_WORKER_LEASE_HEARTBEAT_MS: "300",
      DOWNLOAD_TEMP_PATH: path.join(root, "incomplete"),
    };
    delete env.DATABASE_URL_FILE;
    const first = fixture(env);
    const second = fixture(env);
    const requests: string[] = [];
    const server = createServer((req, res) => {
      requests.push(req.url!);
      if (req.url === "/hold.mp4") {
        res.writeHead(200, { "content-length": "100" });
        res.write(Buffer.from([1]));
        return;
      }
      res.writeHead(200, { "content-length": "4" });
      res.end(Buffer.from([1, 2, 3, 4]));
    });
    try {
      await Promise.all([first.ready, second.ready]);
      await prisma.config.createMany({
        data: [
          { key: "download.path", value: root },
          { key: "download.convertToMkv", value: "false" },
          // This fixture checks queued handoff, not simultaneous transfers.
          { key: "download.parallel.mp4", value: "1" },
        ],
      });
      await prisma.download.createMany({
        data: [
          {
            id: "active",
            title: "Synthetic",
            status: "converting",
            category: "tv",
            url: "https://example.invalid/never",
          },
          {
            id: "completed",
            title: "Synthetic",
            status: "completed",
            category: "tv",
            url: "https://example.invalid/never",
            filePath: "/synthetic/preserved",
            size: 42,
          },
        ],
      });
      expect(await first.call("acquire")).toEqual({ acquired: true });
      const acquiredValue = (await prisma.config.findUnique({
        where: { key: WORKER_LEASE_KEY },
      }))!.value;
      await vi.waitFor(
        async () => {
          expect(
            (await prisma.config.findUnique({ where: { key: WORKER_LEASE_KEY } }))!.value
          ).not.toBe(acquiredValue);
        },
        { timeout: 3000, interval: 50 }
      );
      expect(await second.call("acquire")).toEqual({ acquired: false });
      expect(await second.call("recover")).toEqual({ count: 0 });
      expect((await prisma.download.findUnique({ where: { id: "active" } }))?.status).toBe(
        "converting"
      );
      expect(await first.call("mutate", "active")).toEqual({ written: true });
      const before = (await prisma.config.findUnique({ where: { key: WORKER_LEASE_KEY } }))!;
      const record = JSON.parse(before.value);
      // This isolated clock-expiry injection must invalidate the old exact CAS.
      await prisma.config.update({
        where: { key: WORKER_LEASE_KEY },
        data: { value: JSON.stringify({ ...record, expiresAt: 0 }) },
      });
      expect(await second.call("acquire")).toEqual({ acquired: true });
      await expect(first.call("mutate", "active")).rejects.toThrow("unavailable");
      expect((await prisma.download.findUnique({ where: { id: "active" } }))?.progress).toBe(77);
      const newLease = (await prisma.config.findUnique({ where: { key: WORKER_LEASE_KEY } }))!
        .value;
      await first.call("release");
      expect((await prisma.config.findUnique({ where: { key: WORKER_LEASE_KEY } }))!.value).toBe(
        newLease
      );
      expect(await second.call("recover")).toEqual({ count: 1 });
      expect(await prisma.download.findUnique({ where: { id: "completed" } })).toMatchObject({
        status: "completed",
        filePath: "/synthetic/preserved",
        size: BigInt(42),
      });
      await second.call("release");
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      const address = server.address() as { port: number };
      await prisma.download.create({
        data: {
          id: "following",
          title: "Synthetic.Next",
          category: "tv",
          url: `http://127.0.0.1:${address.port}/fixture.mp4`,
        },
      });
      expect(await first.call("queue")).toEqual({ drained: true });
      expect(await prisma.download.findUnique({ where: { id: "following" } })).toMatchObject({
        status: "completed",
        error: null,
        mediaValidation: null,
      });
      const neighbor = path.join(root, "neighbor.sentinel");
      writeFileSync(neighbor, "untouched");
      await prisma.download.createMany({
        data: [
          {
            id: "shutdown",
            createdAt: new Date(0),
            title: "Synthetic.Shutdown",
            category: "tv",
            url: `http://127.0.0.1:${address.port}/hold.mp4`,
          },
          {
            id: "after-shutdown",
            title: "Synthetic.After",
            category: "tv",
            url: `http://127.0.0.1:${address.port}/after.mp4`,
          },
        ],
      });
      const firstDrain = first.call("queue");
      await vi.waitFor(
        async () => {
          expect((await prisma.download.findUnique({ where: { id: "shutdown" } }))?.status).toBe(
            "downloading"
          );
          expect(requests.filter((r) => r === "/hold.mp4")).toHaveLength(1);
        },
        { timeout: 5000 }
      );
      const secondDrain = second.call("queue");
      expect(await second.call("recover")).toEqual({ count: 0 });
      expect((await prisma.download.findUnique({ where: { id: "shutdown" } }))?.status).toBe(
        "downloading"
      );
      expect(await first.call("shutdown")).toEqual({ stopped: true });
      expect(await firstDrain).toEqual({ drained: true });
      expect(await secondDrain).toEqual({ drained: true });
      expect((await prisma.download.findUnique({ where: { id: "shutdown" } }))?.status).toBe(
        "failed"
      );
      expect((await prisma.download.findUnique({ where: { id: "after-shutdown" } }))?.status).toBe(
        "completed"
      );
      expect(requests.filter((r) => r === "/hold.mp4")).toHaveLength(1);
      expect(requests.filter((r) => r === "/after.mp4")).toHaveLength(1);
      expect(readFileSync(neighbor, "utf8")).toBe("untouched");
      expect(
        existsSync(
          path.join(
            root,
            "incomplete",
            jobDirectoryName("Synthetic.Shutdown", "shutdown"),
            "Synthetic.Shutdown.mp4"
          )
        )
      ).toBe(false);
      // Actual crash: no release, a contender must not recover before DB expiry.
      expect(await first.call("acquire")).toEqual({ acquired: true });
      const crashed = (await prisma.config.findUnique({ where: { key: WORKER_LEASE_KEY } }))!;
      const died = once(first.child, "exit");
      first.child.kill("SIGKILL");
      await died;
      expect(await second.call("acquire")).toEqual({ acquired: false });
      await new Promise((resolve) =>
        setTimeout(resolve, Math.max(0, JSON.parse(crashed.value).expiresAt - Date.now() + 50))
      );
      expect(await second.call("acquire")).toEqual({ acquired: true });
      await second.call("release");
      vi.stubEnv("PINGUFUNK_WRITES_ENABLED", "0");
      await expect(
        (await import("../../src/server/worker-lease")).acquireWorkerLease()
      ).rejects.toThrow("writes are disabled");
    } finally {
      await Promise.all([stop(first.child), stop(second.child)]);
      server.closeAllConnections();
      if (server.listening) await new Promise<void>((resolve) => server.close(() => resolve()));
      vi.stubEnv("PINGUFUNK_WRITES_ENABLED", "1");
      if (provider === "postgresql") {
        await prisma.download.deleteMany();
        await prisma.config.deleteMany();
      }
      await prisma.$disconnect();
      rmSync(root, { recursive: true, force: true });
    }
  }, 20000);

for (const provider of backends)
  it(`protects lease ownership on transient writeProgress errors while revoking on real CAS loss and pruning >250 history rows in batches on ${provider} (P1.4)`, async () => {
    const root = mkdtempSync(path.join(tmpdir(), "pingufunk-lease-p14-"));
    const target = provider === "postgresql" ? new URL(pgUrl!) : null;
    target?.searchParams.set("schema", "p15_workers");
    const url = target?.href ?? `file:${path.join(root, "db.sqlite")}`;
    vi.stubEnv("DATABASE_URL", url);
    vi.stubEnv("DATABASE_URL_FILE", undefined);
    vi.stubEnv("DATABASE_PROVIDER", provider);
    vi.stubEnv("PINGUFUNK_WRITES_ENABLED", "1");
    vi.stubEnv("PINGUFUNK_WORKER_LEASE_TTL_MS", "2000");
    vi.stubEnv("PINGUFUNK_WORKER_LEASE_MARGIN_MS", "400");
    vi.stubEnv("PINGUFUNK_WORKER_LEASE_HEARTBEAT_MS", "200");
    vi.resetModules();
    expect(
      spawnSync(process.execPath, [path.resolve("scripts/database-migrate.mjs")], {
        env: process.env,
        encoding: "utf8",
        timeout: 30000,
      }).status
    ).toBe(0);

    const { prisma } = await import("../../src/lib/db");
    const { acquireWorkerLease, WORKER_LEASE_KEY } = await import("../../src/server/worker-lease");
    const { pruneDownloadHistory } = await import("../../src/server/history-retention");
    const { clearSettingsCache } = await import("../../src/lib/settings");

    let lease: Awaited<ReturnType<typeof acquireWorkerLease>> = null;
    try {
      await prisma.download.deleteMany();
      await prisma.config.deleteMany();
      clearSettingsCache();

      lease = await acquireWorkerLease();
      expect(lease).not.toBeNull();

      // 1. Transient DB error inside writeProgress and mutate rejects without losing ownership or aborting transfer.
      await expect(
        lease!.writeProgress(async () => {
          throw new Error("Simulated transient pool timeout");
        })
      ).rejects.toThrow("Simulated transient pool timeout");
      expect(lease!.ownershipLost).toBe(false);
      expect(lease!.signal.aborted).toBe(false);

      await expect(
        lease!.mutate(async () => {
          throw new Error("Simulated transient job-row mutation error");
        })
      ).rejects.toThrow("Simulated transient job-row mutation error");
      expect(lease!.ownershipLost).toBe(false);
      expect(lease!.signal.aborted).toBe(false);

      // 1b. Single transient heartbeat DB error does not revoke ownership; next tick renews lease.
      const beforeHbValue = (
        await prisma.config.findUniqueOrThrow({
          where: { key: WORKER_LEASE_KEY },
        })
      ).value;
      const queryRawSpy = vi
        .spyOn(prisma, "$queryRaw")
        .mockRejectedValueOnce(new Error("Simulated transient heartbeat timeout"));
      try {
        await vi.waitFor(
          async () => {
            expect(queryRawSpy.mock.calls.length).toBeGreaterThanOrEqual(2);
            const currentVal = (
              await prisma.config.findUniqueOrThrow({ where: { key: WORKER_LEASE_KEY } })
            ).value;
            expect(currentVal).not.toBe(beforeHbValue);
          },
          { timeout: 1500, interval: 40 }
        );
      } finally {
        queryRawSpy.mockRestore();
      }
      expect(lease!.ownershipLost).toBe(false);
      expect(lease!.signal.aborted).toBe(false);

      // 2. Batched history retention deletes >250 expired terminal rows cleanly under the same lease.
      const oldDate = new Date(Date.now() - 45 * 86_400_000);
      await prisma.config.createMany({
        data: [
          { key: "download.historyRetentionDays", value: "30" },
          { key: "download.historyMaxEntries", value: "0" },
        ],
      });
      clearSettingsCache();
      await prisma.download.createMany({
        data: Array.from({ length: 260 }, (_, idx) => ({
          id: `p14-old-${idx}`,
          title: `Old.Item.${idx}`,
          status: idx % 2 === 0 ? "completed" : "failed",
          category: "tv",
          url: `https://example.invalid/old-${idx}.mp4`,
          createdAt: oldDate,
          completedAt: oldDate,
        })),
      });
      await prisma.download.create({
        data: {
          id: "p14-fresh-keep",
          title: "Fresh.Item",
          status: "completed",
          category: "tv",
          url: "https://example.invalid/fresh.mp4",
          completedAt: new Date(),
        },
      });
      const pruned = await pruneDownloadHistory(lease!);
      expect(pruned.deletedByAge).toBe(260);
      expect(pruned.deletedTotal).toBe(260);
      expect(lease!.ownershipLost).toBe(false);
      expect(await prisma.download.count()).toBe(1);

      // 3. Genuine CAS loss inside writeProgress immediately revokes ownership and aborts signal.
      const currentRow = await prisma.config.findUniqueOrThrow({
        where: { key: WORKER_LEASE_KEY },
      });
      const stolen = {
        ...JSON.parse(currentRow.value),
        owner: "00000000-0000-0000-0000-000000000001",
      };
      await prisma.config.update({
        where: { key: WORKER_LEASE_KEY },
        data: { value: JSON.stringify(stolen) },
      });
      await expect(lease!.writeProgress(async (tx) => tx.download.count())).rejects.toThrow(
        "Worker ownership unavailable"
      );
      expect(lease!.ownershipLost).toBe(true);
      expect(lease!.signal.aborted).toBe(true);

      // 4. MaintenanceModeError revokes lease immediately in mutate() without waiting for heartbeat.
      await prisma.config.update({
        where: { key: WORKER_LEASE_KEY },
        data: { value: JSON.stringify({ version: 1, owner: "", fence: "99", expiresAt: 0 }) },
      });
      lease = await acquireWorkerLease();
      expect(lease).not.toBeNull();
      vi.stubEnv("PINGUFUNK_WRITES_ENABLED", "0");
      await expect(lease!.mutate(async (tx) => tx.download.count())).rejects.toThrow(
        "writes are disabled"
      );
      expect(lease!.ownershipLost).toBe(true);
      expect(lease!.signal.aborted).toBe(true);
      vi.stubEnv("PINGUFUNK_WRITES_ENABLED", "1");

      // 5. Pre-CAS DB outage inside mutate() fails closed and aborts lease signal immediately.
      await prisma.config.update({
        where: { key: WORKER_LEASE_KEY },
        data: { value: JSON.stringify({ version: 1, owner: "", fence: "100", expiresAt: 0 }) },
      });
      lease = await acquireWorkerLease();
      expect(lease).not.toBeNull();
      const txSpy = vi
        .spyOn(prisma, "$transaction")
        .mockRejectedValueOnce(new Error("Simulated DB unreachable before CAS"));
      try {
        await expect(lease!.mutate(async (tx) => tx.download.count())).rejects.toThrow(
          "Simulated DB unreachable before CAS"
        );
      } finally {
        txSpy.mockRestore();
      }
      expect(lease!.ownershipLost).toBe(true);
      expect(lease!.signal.aborted).toBe(true);

      // 6. Boot crash recovery still marks interrupted rows failed even when queuePaused === true
      // (hydrated durably from DB config), without starting queued downloads.
      await lease!.release();
      lease = null;
      const { startDownloadProcessing } = await import("../../src/server/worker/supervisor");
      const { getDownloadWorkerState, QUEUE_PAUSED_CONFIG_KEY } =
        await import("../../src/server/download-worker-state");
      await prisma.config.upsert({
        where: { key: QUEUE_PAUSED_CONFIG_KEY },
        create: { key: QUEUE_PAUSED_CONFIG_KEY, value: "true" },
        update: { value: "true" },
      });
      await prisma.config.update({
        where: { key: WORKER_LEASE_KEY },
        data: { value: JSON.stringify({ version: 1, owner: "", fence: "101", expiresAt: 0 }) },
      });
      await prisma.download.createMany({
        data: [
          {
            id: "p14-interrupted",
            title: "Interrupted.While.Paused",
            status: "downloading",
            category: "tv",
            url: "https://example.invalid/interrupted.mp4",
          },
          {
            id: "p14-still-queued",
            title: "Queued.While.Paused",
            status: "queued",
            category: "tv",
            url: "https://example.invalid/queued.mp4",
          },
        ],
      });
      const workerState = getDownloadWorkerState();
      workerState.queuePaused = false;
      workerState.queuePausedHydrated = false;
      await startDownloadProcessing();
      expect(workerState.queuePaused).toBe(true);
      const recovered = await prisma.download.findUniqueOrThrow({
        where: { id: "p14-interrupted" },
      });
      const stillQueued = await prisma.download.findUniqueOrThrow({
        where: { id: "p14-still-queued" },
      });
      expect(recovered.status).toBe("failed");
      expect(recovered.error).toContain("Interrupted");
      expect(stillQueued.status).toBe("queued");

      // 7. Opt-in download.autoRetryOnRestart cleans stale staging, requeues eligible interrupted
      // jobs once (restartAttempts=1), stops crash loops on the second crash, fails closed on
      // corrupt specs, and resets restartAttempts on explicit manual retryDownload (W2.1).
      const { recoverInterruptedDownloads } = await import("../../src/server/worker/recovery");
      const { retryDownload } = await import("../../src/downloads/history");
      const { readPersistedJobSpec, serializeJobSpec } = await import("../../src/lib/job-spec");
      const { jobDirectoryName } = await import("../../src/lib/download-paths");
      const downloadRoot = path.join(root, "w21-downloads");
      const tempRoot = path.join(downloadRoot, "incomplete");
      vi.stubEnv("DOWNLOAD_FOLDER_PATH", downloadRoot);
      vi.stubEnv("DOWNLOAD_TEMP_PATH", tempRoot);

      await prisma.config.upsert({
        where: { key: "download.path" },
        create: { key: "download.path", value: downloadRoot },
        update: { value: downloadRoot },
      });
      await prisma.config.upsert({
        where: { key: "download.autoRetryOnRestart" },
        create: { key: "download.autoRetryOnRestart", value: "true" },
        update: { value: "true" },
      });
      clearSettingsCache();

      const freshJobId = "w21-auto-retry-fresh";
      const exhaustedJobId = "w21-auto-retry-exhausted";
      const corruptJobId = "w21-auto-retry-corrupt";
      const badTitleJobId = "w21-auto-retry-badtitle";
      const freshTitle = "AutoRetry.Fresh.S01E01";
      const freshStagingDir = path.join(tempRoot, jobDirectoryName(freshTitle, freshJobId));
      const { mkdirSync, symlinkSync } = await import("node:fs");
      mkdirSync(path.join(freshStagingDir, "segments"), { recursive: true });
      writeFileSync(path.join(freshStagingDir, "partial.mp4"), "stale-bytes");
      writeFileSync(path.join(freshStagingDir, "segments", "seg0.ts"), "stale-seg");

      await prisma.download.createMany({
        data: [
          {
            id: freshJobId,
            title: freshTitle,
            status: "downloading",
            progress: 42,
            downloadedBytes: BigInt(123456),
            speed: BigInt(9999),
            category: "tv",
            url: "https://example.invalid/fresh.mp4",
          },
          {
            id: exhaustedJobId,
            title: "AutoRetry.Exhausted.S01E02",
            status: "converting",
            category: "tv",
            url: "https://example.invalid/exhausted.mp4",
            mediaExpectations: serializeJobSpec({
              schema: "job_spec_v1",
              transport: "mp4",
              restartAttempts: 1,
            }),
          },
          {
            id: corruptJobId,
            title: "AutoRetry.Corrupt.S01E03",
            status: "downloading",
            category: "tv",
            url: "https://example.invalid/corrupt.mp4",
            mediaExpectations: "{corrupt-json",
          },
          {
            id: badTitleJobId,
            title: "../escape-title",
            status: "downloading",
            category: "tv",
            url: "https://example.invalid/badtitle.mp4",
          },
        ],
      });

      const recoveredCount = await recoverInterruptedDownloads();
      expect(recoveredCount).toBe(4);

      // Fresh job: staging directory removed and row requeued with restartAttempts=1.
      expect(existsSync(freshStagingDir)).toBe(false);
      const requeued = await prisma.download.findUniqueOrThrow({ where: { id: freshJobId } });
      expect(requeued.status).toBe("queued");
      expect(requeued.progress).toBe(0);
      expect(requeued.downloadedBytes).toBe(BigInt(0));
      expect(requeued.speed).toBe(BigInt(0));
      expect(requeued.error).toBeNull();
      expect(readPersistedJobSpec(requeued.mediaExpectations, requeued.url)?.restartAttempts).toBe(
        1
      );

      // Already-retried job: marked failed (no infinite crash loop).
      const exhausted = await prisma.download.findUniqueOrThrow({ where: { id: exhaustedJobId } });
      expect(exhausted.status).toBe("failed");
      expect(exhausted.error).toContain("after automatic retry");

      // Corrupt spec and invalid title rows: failed closed instead of requeuing.
      const corrupt = await prisma.download.findUniqueOrThrow({ where: { id: corruptJobId } });
      expect(corrupt.status).toBe("failed");
      const badTitle = await prisma.download.findUniqueOrThrow({ where: { id: badTitleJobId } });
      expect(badTitle.status).toBe("failed");

      // Symlinked DOWNLOAD_TEMP_PATH must fail closed without touching target files.
      const outsideTarget = path.join(root, "outside-target");
      const symlinkJobId = "w21-auto-retry-symlink";
      const symlinkTitle = "AutoRetry.Symlink.S01E04";
      const outsideJobDir = path.join(outsideTarget, jobDirectoryName(symlinkTitle, symlinkJobId));
      mkdirSync(outsideJobDir, { recursive: true });
      const sentinelFile = path.join(outsideJobDir, "keep.txt");
      writeFileSync(sentinelFile, "do-not-delete");
      const symlinkTempRoot = path.join(root, "symlink-temp-root");
      symlinkSync(outsideTarget, symlinkTempRoot);
      vi.stubEnv("DOWNLOAD_TEMP_PATH", symlinkTempRoot);
      await prisma.download.create({
        data: {
          id: symlinkJobId,
          title: symlinkTitle,
          status: "downloading",
          category: "tv",
          url: "https://example.invalid/symlink.mp4",
        },
      });
      expect(await recoverInterruptedDownloads()).toBe(1);
      expect(existsSync(sentinelFile)).toBe(true);
      expect(
        (await prisma.download.findUniqueOrThrow({ where: { id: symlinkJobId } })).status
      ).toBe("failed");
      vi.stubEnv("DOWNLOAD_TEMP_PATH", tempRoot);

      // Manual retry resets restartAttempts so the newly queued job gets a fresh automatic retry budget.
      // Preload download-manager and mark drainRequested so retryDownload's fire-and-forget
      // triggerDownloadProcessing() resolves immediately as a no-op before test teardown.
      await import("../../src/server/download-manager");
      workerState.drainRequested = true;
      const retried = await retryDownload(exhaustedJobId);
      expect(retried).not.toBeNull();
      const manualRetryRow = await prisma.download.findUniqueOrThrow({
        where: { id: retried!.id },
      });
      expect(manualRetryRow.status).toBe("queued");
      expect(
        readPersistedJobSpec(manualRetryRow.mediaExpectations, manualRetryRow.url)?.restartAttempts
      ).toBeUndefined();
    } finally {
      const { drainDownloadProcessing } = await import("../../src/server/download-manager");
      const { getDownloadWorkerState } = await import("../../src/server/download-worker-state");
      await new Promise<void>((resolve) => setImmediate(resolve));
      await drainDownloadProcessing();
      const workerState = getDownloadWorkerState();
      workerState.drainRequested = false;
      workerState.shuttingDown = false;
      workerState.queuePaused = false;
      workerState.queuePausedHydrated = false;
      vi.stubEnv("PINGUFUNK_WRITES_ENABLED", "1");
      if (lease) await lease.release();
      if (provider === "postgresql") {
        await prisma.download.deleteMany();
        await prisma.config.deleteMany();
      }
      await prisma.$disconnect();
      rmSync(root, { recursive: true, force: true });
    }
  }, 20000);

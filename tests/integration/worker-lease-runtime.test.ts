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
      PINGUFUNK_WORKER_LEASE_TTL_MS: "1000",
      PINGUFUNK_WORKER_LEASE_MARGIN_MS: "200",
      PINGUFUNK_WORKER_LEASE_HEARTBEAT_MS: "200",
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

      // 1. Transient DB error inside writeProgress and P2025/transient errors inside mutate
      // reject without losing ownership or aborting parallel transfers.
      await expect(
        lease!.writeProgress(async () => {
          throw new Error("Simulated transient pool timeout");
        })
      ).rejects.toThrow("Simulated transient pool timeout");
      await expect(
        lease!.mutate((tx) =>
          tx.download.update({
            where: { id: "nonexistent-row-r42" },
            data: { progress: 12 },
          })
        )
      ).rejects.toThrow();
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

      // 3. Genuine CAS loss immediately revokes ownership on fenced mutations and aborts signal,
      // which also fences subsequent writeProgress calls.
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
      await expect(lease!.mutate(async (tx) => tx.download.count())).rejects.toThrow(
        "Worker ownership unavailable"
      );
      expect(lease!.ownershipLost).toBe(true);
      expect(lease!.signal.aborted).toBe(true);
      await expect(lease!.writeProgress(async (tx) => tx.download.count())).rejects.toThrow(
        "Worker ownership unavailable"
      );
    } finally {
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

for (const provider of backends)
  it(`recovers interrupted downloads on boot even when queuePaused=true, emits SSE + failure notification, and leaves queued jobs & staging untouched on ${provider} (R4.2)`, async () => {
    const root = mkdtempSync(path.join(tmpdir(), "pingufunk-paused-boot-"));
    const target = provider === "postgresql" ? new URL(pgUrl!) : null;
    target?.searchParams.set("schema", "p15_workers");
    const url = target?.href ?? `file:${path.join(root, "db.sqlite")}`;
    const webhookBodies: string[] = [];
    const webhookServer = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => {
        webhookBodies.push(Buffer.concat(chunks).toString("utf8"));
        res.writeHead(204);
        res.end();
      });
    });
    await new Promise<void>((resolve) => webhookServer.listen(0, "127.0.0.1", resolve));
    const webhookAddress = webhookServer.address() as { port: number };

    vi.stubEnv("DATABASE_URL", url);
    vi.stubEnv("DATABASE_URL_FILE", undefined);
    vi.stubEnv("DATABASE_PROVIDER", provider);
    vi.stubEnv("PINGUFUNK_WRITES_ENABLED", "1");
    vi.stubEnv("PINGUFUNK_WEBHOOK_URL", `http://127.0.0.1:${webhookAddress.port}/hook`);
    vi.stubEnv("DOWNLOAD_TEMP_PATH", path.join(root, "incomplete"));
    vi.resetModules();
    expect(
      spawnSync(process.execPath, [path.resolve("scripts/database-migrate.mjs")], {
        env: process.env,
        encoding: "utf8",
        timeout: 30000,
      }).status
    ).toBe(0);

    const { prisma } = await import("../../src/lib/db");
    const { clearSettingsCache } = await import("../../src/lib/settings");
    const { subscribeLiveEvents } = await import("../../src/lib/live-events");
    const { jobDirectoryName } = await import("../../src/lib/download-paths");
    const { QUEUE_PAUSED_CONFIG_KEY, getDownloadWorkerState } =
      await import("../../src/server/download-worker-state");
    const { startDownloadProcessing } = await import("../../src/server/worker/supervisor");

    const receivedEvents: Array<{ type: string; reason?: string }> = [];
    const unsubscribe = subscribeLiveEvents((event) => {
      if (event.type === "queue.updated") {
        receivedEvents.push({ type: event.type, reason: event.reason });
      }
    });

    try {
      await prisma.download.deleteMany();
      await prisma.config.deleteMany();
      clearSettingsCache();
      const state = getDownloadWorkerState();
      state.queuePaused = false;
      state.queuePausedHydrated = false;
      state.shuttingDown = false;
      state.drainRequested = false;

      await prisma.config.createMany({
        data: [
          { key: "download.path", value: root },
          { key: QUEUE_PAUSED_CONFIG_KEY, value: "true" },
          { key: "notifications.onDownloadFailed", value: "true" },
        ],
      });
      await prisma.download.createMany({
        data: [
          {
            id: "r42-interrupted-dl",
            title: "Interrupted.Show.S01E01",
            status: "downloading",
            speed: BigInt(123456),
            category: "tv",
            url: "https://example.invalid/interrupted.mp4",
          },
          {
            id: "r42-queued-normal",
            title: "Normal.Queued.Show.S01E02",
            status: "queued",
            priority: 0,
            category: "tv",
            url: "https://example.invalid/queued.mp4",
          },
        ],
      });

      const stagingDir = path.join(
        root,
        "incomplete",
        jobDirectoryName("Interrupted.Show.S01E01", "r42-interrupted-dl")
      );
      const { mkdirSync } = await import("node:fs");
      mkdirSync(stagingDir, { recursive: true });
      const partialFile = path.join(stagingDir, "Interrupted.Show.S01E01.mp4");
      writeFileSync(partialFile, "partial-resume-bytes");

      await startDownloadProcessing();

      const recovered = await prisma.download.findUniqueOrThrow({
        where: { id: "r42-interrupted-dl" },
      });
      expect(recovered.status).toBe("failed");
      expect(recovered.error).toContain("Interrupted by server restart");
      expect(recovered.speed).toBe(BigInt(0));
      expect(recovered.completedAt).not.toBeNull();

      // Normal queued job stays queued because global queue pause is active.
      const stillQueued = await prisma.download.findUniqueOrThrow({
        where: { id: "r42-queued-normal" },
      });
      expect(stillQueued.status).toBe("queued");

      // Staging directory is intentionally preserved during boot recovery.
      expect(readFileSync(partialFile, "utf8")).toBe("partial-resume-bytes");

      // SSE queue update with reason "recovered" and webhook failure notification both fired.
      await vi.waitFor(
        () => {
          expect(
            receivedEvents.some(
              (entry) => entry.type === "queue.updated" && entry.reason === "recovered"
            )
          ).toBe(true);
          expect(webhookBodies.length).toBeGreaterThanOrEqual(1);
        },
        { timeout: 5000, interval: 25 }
      );
      const webhookPayload = JSON.parse(webhookBodies[0]!);
      expect(webhookPayload.event).toBe("download.failed");
      expect(webhookPayload.title).toContain("Interrupted.Show.S01E01");
    } finally {
      unsubscribe?.();
      webhookServer.closeAllConnections();
      if (webhookServer.listening) {
        await new Promise<void>((resolve) => webhookServer.close(() => resolve()));
      }
      if (provider === "postgresql") {
        await prisma.download.deleteMany();
        await prisma.config.deleteMany();
      }
      await prisma.$disconnect();
      rmSync(root, { recursive: true, force: true });
    }
  }, 20000);

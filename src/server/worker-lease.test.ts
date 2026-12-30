import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { prismaMock } = vi.hoisted(() => ({
  prismaMock: {
    $prepareMutation: vi.fn(),
    $queryRaw: vi.fn(),
    $executeRaw: vi.fn(),
    $transaction: vi.fn(),
    config: {
      findUnique: vi.fn(),
      create: vi.fn(),
      updateMany: vi.fn(),
    },
    download: {
      updateMany: vi.fn(),
    },
  },
}));

vi.mock("@/lib/db", () => ({
  databaseProvider: "sqlite",
  prisma: prismaMock,
}));

async function loadWorkerLeaseModule() {
  vi.resetModules();
  return import("./worker-lease");
}

describe("WorkerLease resilience and blast-radius bounds (R4.2)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv("PINGUFUNK_WRITES_ENABLED", "1");
    vi.stubEnv("PINGUFUNK_WORKER_LEASE_TTL_MS", "1200");
    vi.stubEnv("PINGUFUNK_WORKER_LEASE_MARGIN_MS", "200");
    vi.stubEnv("PINGUFUNK_WORKER_LEASE_HEARTBEAT_MS", "200");
    prismaMock.$prepareMutation.mockResolvedValue(undefined);
    prismaMock.config.updateMany.mockResolvedValue({ count: 1 });
    prismaMock.download.updateMany.mockResolvedValue({ count: 1 });
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.useRealTimers();
  });

  async function acquireMockLease() {
    let nowMs = 1_700_000_000_000;
    prismaMock.config.findUnique.mockResolvedValue({
      key: "internal.workerLease.v1",
      value: JSON.stringify({ version: 1, owner: "", fence: "0", expiresAt: 0 }),
    });
    prismaMock.$queryRaw.mockImplementation(async () => {
      nowMs += 50;
      return [{ now: BigInt(nowMs) }];
    });
    prismaMock.$executeRaw.mockResolvedValue(1);
    prismaMock.$transaction.mockImplementation(
      async (callback: (tx: typeof prismaMock) => unknown) => callback(prismaMock)
    );
    const mod = await loadWorkerLeaseModule();
    const lease = await mod.acquireWorkerLease();
    expect(lease).not.toBeNull();
    return { lease: lease!, mod };
  }

  it("keeps lease ownership alive on per-job P2025 or transient DB errors in mutate(), while revoking on real CAS loss or maintenance mode", async () => {
    const { lease, mod } = await acquireMockLease();
    try {
      const p2025 = Object.assign(new Error("Record to update not found."), {
        code: "P2025",
      });
      await expect(
        lease.mutate(async () => {
          throw p2025;
        })
      ).rejects.toThrow("Record to update not found.");
      expect(lease.ownershipLost).toBe(false);
      expect(lease.signal.aborted).toBe(false);

      await expect(
        lease.mutate(async () => {
          throw new Error("Transient database connection reset");
        })
      ).rejects.toThrow("Transient database connection reset");
      expect(lease.ownershipLost).toBe(false);
      expect(lease.signal.aborted).toBe(false);

      // Parallel Job B continues cleanly under the same healthy lease.
      await expect(lease.mutate(async () => "job-b-ok")).resolves.toBe("job-b-ok");

      // Genuine CAS loss (0 rows matched) immediately revokes ownership and aborts lease.signal.
      prismaMock.$executeRaw.mockResolvedValueOnce(0);
      await expect(lease.mutate(async () => "never")).rejects.toBeInstanceOf(
        mod.WorkerOwnershipError
      );
      expect(lease.ownershipLost).toBe(true);
      expect(lease.signal.aborted).toBe(true);
    } finally {
      await lease.release();
    }
  });

  it("fails closed and revokes ownership when the database is unreachable before CAS completes", async () => {
    const { lease } = await acquireMockLease();
    try {
      prismaMock.$executeRaw.mockRejectedValueOnce(new Error("Connection terminated unexpectedly"));
      await expect(lease.mutate(async () => "never")).rejects.toThrow(
        "Connection terminated unexpectedly"
      );
      expect(lease.ownershipLost).toBe(true);
      expect(lease.signal.aborted).toBe(true);
    } finally {
      await lease.release();
    }
  });

  it("revokes ownership immediately when writes are disabled (MaintenanceModeError) during mutate() or writeProgress()", async () => {
    const { lease } = await acquireMockLease();
    try {
      vi.stubEnv("PINGUFUNK_WRITES_ENABLED", "0");
      await expect(lease.writeProgress(async () => "blocked")).rejects.toThrow(
        "writes are disabled"
      );
      expect(lease.ownershipLost).toBe(true);
      expect(lease.signal.aborted).toBe(true);
    } finally {
      vi.stubEnv("PINGUFUNK_WRITES_ENABLED", "1");
      await lease.release();
    }
  });

  it("decouples writeProgress() from global Config CAS transactions while keeping write-gate and ownership fencing", async () => {
    const { lease, mod } = await acquireMockLease();
    try {
      prismaMock.$transaction.mockClear();
      prismaMock.$executeRaw.mockClear();

      const result = await lease.writeProgress((db) =>
        db.download.updateMany({ where: { id: "job-1" }, data: { progress: 42 } })
      );
      expect(result).toEqual({ count: 1 });
      expect(prismaMock.$transaction).not.toHaveBeenCalled();
      expect(prismaMock.$executeRaw).not.toHaveBeenCalled();
      expect(lease.ownershipLost).toBe(false);

      // Transient error in writeProgress does not revoke ownership.
      prismaMock.download.updateMany.mockRejectedValueOnce(new Error("SQLITE_BUSY"));
      await expect(
        lease.writeProgress((db) =>
          db.download.updateMany({ where: { id: "job-1" }, data: { progress: 50 } })
        )
      ).rejects.toThrow("SQLITE_BUSY");
      expect(lease.ownershipLost).toBe(false);
      expect(lease.signal.aborted).toBe(false);

      // Once ownership is lost, writeProgress fails closed immediately.
      prismaMock.$executeRaw.mockResolvedValueOnce(0);
      await expect(lease.mutate(async () => "stolen")).rejects.toBeInstanceOf(
        mod.WorkerOwnershipError
      );
      await expect(lease.writeProgress(async () => "late")).rejects.toBeInstanceOf(
        mod.WorkerOwnershipError
      );
    } finally {
      await lease.release();
    }
  });

  it("tolerates an isolated transient heartbeat DB hiccup within TTL margin but revokes immediately on genuine CAS loss", async () => {
    const { lease } = await acquireMockLease();
    try {
      // Simulate one transient DB timeout on the first heartbeat renewal; retry succeeds.
      let transientFailures = 1;
      let renewSuccesses = 0;
      prismaMock.$executeRaw.mockImplementation(async () => {
        if (transientFailures > 0) {
          transientFailures -= 1;
          throw new Error("Simulated transient heartbeat timeout");
        }
        renewSuccesses += 1;
        return 1;
      });

      await vi.waitFor(
        () => {
          expect(renewSuccesses).toBeGreaterThanOrEqual(2);
        },
        { timeout: 2000, interval: 25 }
      );
      expect(lease.ownershipLost).toBe(false);
      expect(lease.signal.aborted).toBe(false);

      // Genuine CAS loss during heartbeat immediately revokes the lease and aborts signal.
      prismaMock.$executeRaw.mockResolvedValue(0);
      await vi.waitFor(
        () => {
          expect(lease.ownershipLost).toBe(true);
          expect(lease.signal.aborted).toBe(true);
        },
        { timeout: 2000, interval: 25 }
      );
    } finally {
      await lease.release();
    }
  });
});

describe("Recursive staging directory cleanup (R4.2)", () => {
  it("recursively removes nested staging subdirectories without ENOTEMPTY and never follows symlinks", async () => {
    const root = await fs.mkdtemp(path.join(tmpdir(), "pingufunk-staging-clean-"));
    const outside = await fs.mkdtemp(path.join(tmpdir(), "pingufunk-staging-outside-"));
    try {
      const outsideFile = path.join(outside, "preserved.txt");
      await fs.writeFile(outsideFile, "do-not-delete", "utf8");

      const jobTempDir = path.join(root, "Show.S01E01--job1");
      const audioLangDir = path.join(jobTempDir, ".audio-language-abc123");
      const nestedDir = path.join(audioLangDir, "nested");
      await fs.mkdir(nestedDir, { recursive: true });
      await fs.writeFile(path.join(jobTempDir, "partial.mp4"), "bytes", "utf8");
      await fs.writeFile(path.join(audioLangDir, "remux.mp4"), "bytes", "utf8");
      await fs.writeFile(path.join(nestedDir, "probe.tmp"), "bytes", "utf8");
      await fs.symlink(outside, path.join(jobTempDir, "escaped-link"));

      const { cleanupCancelledStagingDir, removeStagingDirContents } =
        await import("./worker/recovery");

      await cleanupCancelledStagingDir(jobTempDir);
      // Contents and nested subdirectories are gone, symlink target outside is untouched.
      const remainingAfterCancel = await fs.readdir(jobTempDir);
      expect(remainingAfterCancel).toEqual(["escaped-link"]);
      expect(await fs.readFile(outsideFile, "utf8")).toBe("do-not-delete");

      // Without the symlink, removeStagingDirContents(..., true) also removes the root job folder.
      await fs.unlink(path.join(jobTempDir, "escaped-link"));
      await fs.mkdir(audioLangDir, { recursive: true });
      await fs.writeFile(path.join(audioLangDir, "leftover.mp4"), "bytes", "utf8");
      await removeStagingDirContents(jobTempDir, true);
      await expect(fs.stat(jobTempDir)).rejects.toMatchObject({ code: "ENOENT" });
      expect(await fs.readFile(outsideFile, "utf8")).toBe("do-not-delete");
    } finally {
      await fs.rm(root, { recursive: true, force: true });
      await fs.rm(outside, { recursive: true, force: true });
    }
  });
});

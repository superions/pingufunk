import { randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";
import { recordActivity } from "@/lib/activity-log";
import { databaseProvider, prisma } from "@/lib/db";
import { isTestRuntime } from "@/lib/env";
import { isPrismaErrorCode, PingufunkError } from "@/lib/errors";
import { notifyWorkerAlert } from "@/lib/notifications";
import { assertWritesEnabled, MaintenanceModeError } from "@/lib/write-gate";

export const WORKER_LEASE_KEY = "internal.workerLease.v1";
const DEFAULT_TTL_MS = 30_000;
const DEFAULT_MARGIN_MS = 5000;
const DEFAULT_HEARTBEAT_MS = 5000;
const MIN_TEST_TTL_MS = 400;
const MIN_TEST_MARGIN_MS = 100;
const MIN_TEST_HEARTBEAT_MS = 100;

function resolveLeaseTimings(): { ttlMs: number; marginMs: number; heartbeatMs: number } {
  // Production runtimes always keep the fixed 30s TTL / 5s margin / 5s heartbeat.
  // Test harnesses may shorten the lease window through explicit bounded test env vars.
  const testRuntime = isTestRuntime();
  const rawTtl = process.env.PINGUFUNK_WORKER_LEASE_TTL_MS;
  if (!testRuntime || !rawTtl) {
    return {
      ttlMs: DEFAULT_TTL_MS,
      marginMs: DEFAULT_MARGIN_MS,
      heartbeatMs: DEFAULT_HEARTBEAT_MS,
    };
  }
  const ttlMs = Number(rawTtl);
  if (!Number.isSafeInteger(ttlMs) || ttlMs < MIN_TEST_TTL_MS || ttlMs > DEFAULT_TTL_MS) {
    throw new WorkerOwnershipError();
  }
  const rawMargin = process.env.PINGUFUNK_WORKER_LEASE_MARGIN_MS;
  const marginMs = rawMargin
    ? Number(rawMargin)
    : Math.max(MIN_TEST_MARGIN_MS, Math.floor(ttlMs / 5));
  if (!Number.isSafeInteger(marginMs) || marginMs < MIN_TEST_MARGIN_MS || marginMs * 2 >= ttlMs) {
    throw new WorkerOwnershipError();
  }
  const rawHeartbeat = process.env.PINGUFUNK_WORKER_LEASE_HEARTBEAT_MS;
  const heartbeatMs = rawHeartbeat
    ? Number(rawHeartbeat)
    : Math.max(MIN_TEST_HEARTBEAT_MS, Math.floor(ttlMs / 5));
  if (
    !Number.isSafeInteger(heartbeatMs) ||
    heartbeatMs < MIN_TEST_HEARTBEAT_MS ||
    heartbeatMs * 2 > ttlMs
  ) {
    throw new WorkerOwnershipError();
  }
  return { ttlMs, marginMs, heartbeatMs };
}

const { ttlMs: TTL_MS, marginMs: MARGIN_MS, heartbeatMs: HEARTBEAT_MS } = resolveLeaseTimings();
type Transaction = Parameters<Parameters<typeof prisma.$transaction>[0]>[0];
type RawDatabase = Pick<Transaction, "$queryRaw" | "$executeRaw">;
type LeaseRecord = { version: 1; owner: string; fence: string; expiresAt: number };

export class WorkerOwnershipError extends PingufunkError {
  constructor() {
    super("Worker ownership unavailable", {
      code: "WORKER_OWNERSHIP_UNAVAILABLE",
      httpStatus: 503,
      retryable: true,
    });
  }
}

export function isLeaseFatalError(error: unknown): boolean {
  return error instanceof WorkerOwnershipError || error instanceof MaintenanceModeError;
}

function parseRecord(value: string): LeaseRecord {
  try {
    const row = JSON.parse(value);
    if (
      row.version !== 1 ||
      typeof row.owner !== "string" ||
      !/^(?:|[a-f\d-]{36})$/.test(row.owner) ||
      typeof row.fence !== "string" ||
      !/^\d{1,40}$/.test(row.fence) ||
      !Number.isSafeInteger(row.expiresAt) ||
      row.expiresAt < 0 ||
      Object.keys(row).sort().join() !== "expiresAt,fence,owner,version"
    )
      throw new Error();
    return row;
  } catch {
    throw new WorkerOwnershipError();
  }
}

async function databaseNow(db: RawDatabase = prisma): Promise<number> {
  const rows =
    databaseProvider === "postgresql"
      ? await db.$queryRaw<
          Array<{ now: bigint }>
        >`SELECT FLOOR(EXTRACT(EPOCH FROM clock_timestamp()) * 1000)::bigint AS now`
      : await db.$queryRaw<
          Array<{ now: bigint }>
        >`SELECT CAST(strftime('%s','now') AS INTEGER)*1000 + CAST(substr(strftime('%f','now'),4,3) AS INTEGER) AS now`;
  const now = Number(rows[0]?.now);
  if (!Number.isSafeInteger(now) || now <= 0) throw new WorkerOwnershipError();
  return now;
}

/** Exact-value CAS plus authoritative database time in the mutation itself. */
async function cas(
  db: RawDatabase,
  before: string,
  after: string,
  boundary: number,
  mode: "expired" | "owned"
): Promise<number> {
  return databaseProvider === "postgresql"
    ? mode === "expired"
      ? db.$executeRaw`UPDATE "Config" SET value=${after} WHERE key=${WORKER_LEASE_KEY} AND value=${before} AND ${boundary} <= FLOOR(EXTRACT(EPOCH FROM clock_timestamp())*1000)`
      : db.$executeRaw`UPDATE "Config" SET value=${after} WHERE key=${WORKER_LEASE_KEY} AND value=${before} AND ${boundary} > FLOOR(EXTRACT(EPOCH FROM clock_timestamp())*1000)+${MARGIN_MS}`
    : mode === "expired"
      ? db.$executeRaw`UPDATE "Config" SET value=${after} WHERE key=${WORKER_LEASE_KEY} AND value=${before} AND ${boundary} <= CAST(strftime('%s','now') AS INTEGER)*1000+CAST(substr(strftime('%f','now'),4,3) AS INTEGER)`
      : db.$executeRaw`UPDATE "Config" SET value=${after} WHERE key=${WORKER_LEASE_KEY} AND value=${before} AND ${boundary} > CAST(strftime('%s','now') AS INTEGER)*1000+CAST(substr(strftime('%f','now'),4,3) AS INTEGER)+${MARGIN_MS}`;
}

/** One database-wide worker. Expiry never authorizes automatic retransfers. */
export async function acquireWorkerLease(): Promise<WorkerLease | null> {
  assertWritesEnabled();
  await prisma.$prepareMutation();
  let existing = await prisma.config.findUnique({ where: { key: WORKER_LEASE_KEY } });
  if (!existing) {
    try {
      existing = await prisma.config.create({
        data: {
          key: WORKER_LEASE_KEY,
          value: JSON.stringify({ version: 1, owner: "", fence: "0", expiresAt: 0 }),
        },
      });
    } catch (error) {
      // Only a proved concurrent insert permits a read, not an uncertain retry.
      if (!isPrismaErrorCode(error, "P2002")) throw error;
      existing = await prisma.config.findUnique({ where: { key: WORKER_LEASE_KEY } });
      if (!existing) throw new WorkerOwnershipError();
    }
  }
  const previous = parseRecord(existing.value);
  const started = performance.now();
  const now = await databaseNow();
  if (previous.expiresAt > now) return null;
  const record: LeaseRecord = {
    version: 1,
    owner: randomUUID(),
    fence: String(BigInt(previous.fence) + BigInt(1)),
    expiresAt: now + TTL_MS,
  };
  const value = JSON.stringify(record);
  if ((await cas(prisma, existing.value, value, previous.expiresAt, "expired")) !== 1) return null;
  return new WorkerLease(record, value, performance.now() - started);
}

export class WorkerLease {
  private readonly controller = new AbortController();
  readonly signal = this.controller.signal;
  private tail: Promise<void> = Promise.resolve();
  private heartbeat: ReturnType<typeof setInterval>;
  private watchdog: ReturnType<typeof setTimeout> | undefined;
  private watchdogDeadline = 0;
  private released = false;
  private lost = false;

  private record: LeaseRecord;
  private value: string;

  constructor(record: LeaseRecord, value: string, elapsedMs: number) {
    this.record = record;
    this.value = value;
    this.armWatchdog(elapsedMs);
    this.heartbeat = setInterval(() => {
      void this.renewHeartbeat();
    }, HEARTBEAT_MS);
    this.heartbeat.unref();
  }

  private async renewOnce(): Promise<void> {
    this.check();
    const started = performance.now();
    const now = await databaseNow();
    const next = { ...this.record, expiresAt: now + TTL_MS };
    const value = JSON.stringify(next);
    if ((await cas(prisma, this.value, value, this.record.expiresAt, "owned")) !== 1) {
      throw new WorkerOwnershipError();
    }
    this.record = next;
    this.value = value;
    this.armWatchdog(performance.now() - started);
  }

  private async renewHeartbeat(): Promise<void> {
    try {
      await this.serial(() => this.renewOnce());
      return;
    } catch (error) {
      if (isLeaseFatalError(error)) {
        this.lose();
        return;
      }
      // Tolerate isolated transient DB hiccups while monotonic watchdog margin remains;
      // attempt one short bounded retry before deferring to the next heartbeat tick.
      const remainingMs = this.watchdogDeadline - performance.now();
      if (this.lost || this.released || remainingMs <= 50) {
        this.lose();
        return;
      }
      const retryDelayMs = Math.min(250, Math.max(25, Math.floor(remainingMs / 4)));
      await new Promise((resolve) => {
        const timer = setTimeout(resolve, retryDelayMs);
        timer.unref();
      });
      if (this.lost || this.released) return;
      try {
        await this.serial(() => this.renewOnce());
      } catch (retryError) {
        if (isLeaseFatalError(retryError) || performance.now() >= this.watchdogDeadline) {
          this.lose();
        }
      }
    }
  }

  private armWatchdog(elapsedMs: number) {
    clearTimeout(this.watchdog);
    // Monotonic local watchdog is conservative; SQL time remains authoritative.
    const remaining = Math.max(0, TTL_MS - MARGIN_MS - elapsedMs);
    const deadline = performance.now() + remaining;
    this.watchdogDeadline = deadline;
    const expire = () => {
      const left = deadline - performance.now();
      if (left <= 0) this.lose();
      else {
        // Timer rounding must not consume the only watchdog callback early.
        this.watchdog = setTimeout(expire, Math.ceil(left));
        this.watchdog.unref();
      }
    };
    this.watchdog = setTimeout(expire, Math.ceil(remaining));
    this.watchdog.unref();
  }
  get ownershipLost() {
    return this.lost;
  }
  private lose() {
    if (this.lost) return;
    this.lost = true;
    this.controller.abort(new WorkerOwnershipError());
    clearInterval(this.heartbeat);
    clearTimeout(this.watchdog);
    recordActivity({
      category: "error",
      type: "worker.lease_lost",
      target: "download-worker",
      outcome: "error",
      errorCode: "WORKER_OWNERSHIP_UNAVAILABLE",
      detail: "Exklusiver Worker-Lease verloren oder abgelaufen",
    });
    void notifyWorkerAlert({
      kind: "lease_lost",
      source: "download-worker",
      error: "Exklusiver Worker-Lease verloren oder abgelaufen",
    });
  }
  check() {
    assertWritesEnabled();
    if (this.lost || this.released) throw new WorkerOwnershipError();
    if (this.watchdogDeadline > 0 && performance.now() >= this.watchdogDeadline) {
      this.lose();
      throw new WorkerOwnershipError();
    }
  }
  checkTransfer() {
    this.check();
    this.signal.throwIfAborted();
  }
  private serial<T>(operation: () => Promise<T>): Promise<T> {
    const pending = this.tail.then(operation);
    this.tail = pending.then(
      () => {},
      () => {}
    );
    return pending;
  }

  /**
   * Hold the lease-row lock through the job write, fencing late old owners.
   * Failing before the CAS fence completes (DB outage, maintenance mode, or CAS=0)
   * fails closed and revokes ownership; once CAS proves ownership, isolated per-job
   * errors inside `operation(tx)` (e.g. Prisma P2025) never abort parallel transfers.
   */
  async mutate<T>(operation: (tx: Transaction) => Promise<T>): Promise<T> {
    return this.serial(async () => {
      let casVerified = false;
      try {
        this.check();
        await prisma.$prepareMutation();
        return await prisma.$transaction(
          async (tx) => {
            this.check();
            if ((await cas(tx, this.value, this.value, this.record.expiresAt, "owned")) !== 1)
              throw new WorkerOwnershipError();
            casVerified = true;
            return operation(tx);
          },
          { maxWait: 5000, timeout: 5000 }
        );
      } catch (error) {
        if (!casVerified || isLeaseFatalError(error)) {
          this.lose();
        }
        throw error;
      }
    });
  }

  /**
   * Persist a best-effort throttled progress update without contending on the global
   * `Config` CAS row lock. Still strictly fenced by the monotonic local watchdog and
   * write-gate checks; ownership/write-gate loss revokes immediately.
   */
  async writeProgress<T>(operation: (db: typeof prisma) => Promise<T>): Promise<T> {
    try {
      this.check();
      await prisma.$prepareMutation();
      this.check();
      return await operation(prisma);
    } catch (error) {
      if (isLeaseFatalError(error)) {
        this.lose();
      }
      throw error;
    }
  }

  /** Abort transfers first; release only after the caller has drained children. */
  abort() {
    this.controller.abort();
  }
  async release(): Promise<void> {
    clearInterval(this.heartbeat);
    clearTimeout(this.watchdog);
    await this.serial(async () => {
      if (this.released) return;
      this.released = true;
      const idle = JSON.stringify({ ...this.record, owner: "", expiresAt: 0 });
      // A stale process must never clear a newer owner's lease.
      await prisma.$prepareMutation();
      await prisma.config.updateMany({
        where: { key: WORKER_LEASE_KEY, value: this.value },
        data: { value: idle },
      });
    });
  }
}

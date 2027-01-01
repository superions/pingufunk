import { randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";
import { databaseProvider, prisma } from "@/lib/db";
import { isTestRuntime } from "@/lib/env";
import { isPrismaErrorCode, PingufunkError } from "@/lib/errors";
import { notifyWorkerLeaseLost } from "@/lib/notifications";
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
class WorkerOwnershipError extends PingufunkError {
  constructor() {
    super("Worker ownership unavailable", {
      code: "WORKER_OWNERSHIP_UNAVAILABLE",
      httpStatus: 503,
      retryable: true,
    });
  }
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
  private released = false;
  private lost = false;

  private record: LeaseRecord;
  private value: string;

  constructor(record: LeaseRecord, value: string, elapsedMs: number) {
    this.record = record;
    this.value = value;
    this.armWatchdog(elapsedMs);
    this.heartbeat = setInterval(() => {
      void this.serial(async () => {
        this.check();
        const started = performance.now();
        const now = await databaseNow();
        const next = { ...this.record, expiresAt: now + TTL_MS };
        const value = JSON.stringify(next);
        if ((await cas(prisma, this.value, value, this.record.expiresAt, "owned")) !== 1)
          throw new WorkerOwnershipError();
        this.record = next;
        this.value = value;
        this.armWatchdog(performance.now() - started);
      }).catch((error) => {
        // Only definitive ownership or write-gate loss revokes immediately; transient DB
        // hiccups let the next heartbeat retry while the monotonic watchdog enforces expiry.
        if (error instanceof WorkerOwnershipError || error instanceof MaintenanceModeError) {
          this.lose();
        }
      });
    }, HEARTBEAT_MS);
    this.heartbeat.unref();
  }

  private armWatchdog(elapsedMs: number) {
    clearTimeout(this.watchdog);
    // Monotonic local watchdog is conservative; SQL time remains authoritative.
    const remaining = Math.max(0, TTL_MS - MARGIN_MS - elapsedMs);
    const deadline = performance.now() + remaining;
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
    if (this.lost || this.released) return;
    this.lost = true;
    this.controller.abort(new WorkerOwnershipError());
    clearInterval(this.heartbeat);
    clearTimeout(this.watchdog);
    void notifyWorkerLeaseLost();
  }
  check() {
    assertWritesEnabled();
    if (this.lost || this.released) throw new WorkerOwnershipError();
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

  /** Hold the lease-row lock through the job write, fencing late old owners. */
  async mutate<T>(operation: (tx: Transaction) => Promise<T>): Promise<T> {
    return this.serial(async () => {
      let casVerified = false;
      let operationCompleted = false;
      try {
        this.check();
        await prisma.$prepareMutation();
        return await prisma.$transaction(
          async (tx) => {
            this.check();
            if ((await cas(tx, this.value, this.value, this.record.expiresAt, "owned")) !== 1)
              throw new WorkerOwnershipError();
            casVerified = true;
            const result = await operation(tx);
            operationCompleted = true;
            return result;
          },
          { maxWait: 5000, timeout: 5000 }
        );
      } catch (error) {
        // Fail closed on pre-CAS outages, ambiguous COMMIT failures, ownership loss, or
        // maintenance mode; post-CAS job errors rolled back inside `operation(tx)` reject
        // to the caller without aborting sibling lanes.
        if (
          !casVerified ||
          operationCompleted ||
          error instanceof WorkerOwnershipError ||
          error instanceof MaintenanceModeError
        ) {
          this.lose();
        }
        throw error;
      }
    });
  }

  /**
   * Persist a best-effort progress update under the active lease fence.
   * Ownership or write-gate loss still revokes ownership immediately (`this.lose()`),
   * whereas transient DB/pool failures reject to the caller without killing an active transfer.
   */
  async writeProgress<T>(operation: (tx: Transaction) => Promise<T>): Promise<T> {
    return this.serial(async () => {
      try {
        this.check();
        await prisma.$prepareMutation();
        return await prisma.$transaction(
          async (tx) => {
            this.check();
            if ((await cas(tx, this.value, this.value, this.record.expiresAt, "owned")) !== 1)
              throw new WorkerOwnershipError();
            return operation(tx);
          },
          { maxWait: 5000, timeout: 5000 }
        );
      } catch (error) {
        if (error instanceof WorkerOwnershipError || error instanceof MaintenanceModeError) {
          this.lose();
        }
        throw error;
      }
    });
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

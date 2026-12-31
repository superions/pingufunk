import type { PrismaClient as SqliteClient } from "../../generated/sqlite/client";
import { assertWritesEnabled } from "@/lib/write-gate";
import { logger } from "@/lib/logger";
import { resolveDatabaseConfig } from "../../scripts/database-config.mjs";
import { createPostgresqlClient, createSqliteClient } from "../../scripts/create-prisma-client.mjs";
import { bumpDatabaseRuntimeGeneration, hashDatabaseConfig } from "@/lib/database-identity";

function configuration() {
  try {
    return resolveDatabaseConfig();
  } catch {
    // URL parsing and filesystem errors may expose connection/secret inputs.
    throw new Error("Invalid database configuration");
  }
}
const config = configuration();
export const databaseProvider = config.provider;

const MUTATIONS = new Set([
  "create",
  "createMany",
  "createManyAndReturn",
  "update",
  "updateMany",
  "updateManyAndReturn",
  "upsert",
  "delete",
  "deleteMany",
]);
interface PrismaCheckpointState {
  firstSuccessfulApplicationMutationLogged: boolean;
  checkpointPersisted: boolean;
  checkpointPending: Promise<void> | null;
}

function createClient(checkpoint: PrismaCheckpointState) {
  const pg = config.provider === "postgresql" ? createPostgresqlClient({ url: config.url }) : null;
  // Only shared application models are exposed. Generated DMMF parity and
  // real CRUD tests protect this structural boundary; the PG checkpoint stays
  // private to its owner and cannot be called against SQLite.
  const base = pg ? (pg as unknown as SqliteClient) : createSqliteClient({ url: config.url });
  async function ensureFirstWriteCheckpoint(): Promise<void> {
    if (!pg || checkpoint.checkpointPersisted) return;
    if (!checkpoint.checkpointPending) {
      // This independent transaction commits before the model operation. A
      // failed or rolled-back operation may leave an early marker, never a late
      // one. Reject the write if PostgreSQL cannot durably record the boundary.
      checkpoint.checkpointPending = pg.migrationCheckpoint
        .createMany({ data: [{ key: "first_application_write" }], skipDuplicates: true })
        .then(() => {
          checkpoint.checkpointPersisted = true;
        })
        .finally(() => {
          checkpoint.checkpointPending = null;
        });
    }
    await checkpoint.checkpointPending;
  }
  return base.$extends({
    client: {
      async $prepareMutation(): Promise<void> {
        assertWritesEnabled();
        // Prepare outside interactive transactions, never consuming a second
        // pool connection while the transaction is waiting for this checkpoint.
        await ensureFirstWriteCheckpoint();
      },
    },
    query: {
      // Worker CAS and future raw mutations share the model operations'
      // maintenance gate and durable PostgreSQL rollback boundary.
      async $executeRaw({ args, query }) {
        assertWritesEnabled();
        await ensureFirstWriteCheckpoint();
        return query(args);
      },
      async $executeRawUnsafe({ args, query }) {
        assertWritesEnabled();
        await ensureFirstWriteCheckpoint();
        return query(args);
      },
      $allModels: {
        async $allOperations({ operation, args, query }) {
          if (!MUTATIONS.has(operation)) return query(args);
          assertWritesEnabled();
          await ensureFirstWriteCheckpoint();
          const result = await query(args);
          if (pg && !checkpoint.firstSuccessfulApplicationMutationLogged) {
            checkpoint.firstSuccessfulApplicationMutationLogged = true;
            // Conservative boundary: a statement inside a later-rolled-back
            // transaction may still log, never the reverse. No row data leaks.
            logger.warn(
              "Migration",
              "First application PostgreSQL mutation observed; SQLite rollback requires reconciliation"
            );
          }
          return result;
        },
      },
    },
  });
}

const globalForPrisma = globalThis as unknown as {
  prisma: ReturnType<typeof createClient> | undefined;
  prismaIdentity?: string;
  prismaCheckpointState?: PrismaCheckpointState;
};

const identity = hashDatabaseConfig(config);
// Separate Next.js server chunks and dev HMR must never reuse a connection to
// a different provider or database.
if (globalForPrisma.prisma && globalForPrisma.prismaIdentity !== identity)
  throw new Error("Database configuration changed; restart the application");

const createdFreshClient = !globalForPrisma.prisma;
const checkpointState: PrismaCheckpointState =
  !createdFreshClient && globalForPrisma.prismaCheckpointState
    ? globalForPrisma.prismaCheckpointState
    : {
        firstSuccessfulApplicationMutationLogged: false,
        checkpointPersisted: false,
        checkpointPending: null,
      };

export const prisma = globalForPrisma.prisma ?? createClient(checkpointState);

// Always share one PrismaClient/pool across Turbopack production chunks
// (`instrumentation.js` and API route bundles) as well as dev HMR.
globalForPrisma.prisma = prisma;
globalForPrisma.prismaIdentity = identity;
globalForPrisma.prismaCheckpointState = checkpointState;

if (process.env.NODE_ENV !== "production" && createdFreshClient) {
  // Invalidate DB-backed process singletons when a test resets `globalThis.prisma`
  // and re-imports `@/lib/db` against the same PostgreSQL schema URL.
  bumpDatabaseRuntimeGeneration();
}

export type PrismaWriteTransactionClient = Parameters<Parameters<typeof prisma.$transaction>[0]>[0];

/**
 * Run an interactive write transaction after preparing the write gate and PostgreSQL
 * first-write checkpoint outside the transaction to prevent pool deadlocks under
 * `connection_limit=1` or concurrent startup writes.
 */
export async function writeTransaction<T>(
  fn: (tx: PrismaWriteTransactionClient) => Promise<T>,
  options?: Parameters<typeof prisma.$transaction>[1]
): Promise<T> {
  await prisma.$prepareMutation();
  return prisma.$transaction(fn, options);
}

/** Provider-specific size queries stay out of the shared route contract. */
export async function databaseSizeBytes(): Promise<number> {
  let bytes: number;
  if (databaseProvider === "postgresql") {
    const [row] = await prisma.$queryRaw<Array<{ bytes: string }>>`
      SELECT pg_database_size(current_database())::text AS bytes
    `;
    bytes = Number(row.bytes);
  } else {
    const [pages] = await prisma.$queryRaw<
      Array<{ page_count: number | bigint }>
    >`PRAGMA page_count`;
    const [size] = await prisma.$queryRaw<Array<{ page_size: number | bigint }>>`PRAGMA page_size`;
    bytes = Number(pages.page_count) * Number(size.page_size);
  }
  if (!Number.isSafeInteger(bytes) || bytes < 0)
    throw new Error("Database size is not representable");
  return bytes;
}

/**
 * Return lightweight read-only connection pool metrics for Prometheus `/api/metrics`.
 * On PostgreSQL queries `pg_stat_activity` for the active database (degrading cleanly to `null`
 * if restricted by role permissions); on SQLite reports the single local connection.
 */
export async function databasePoolMetrics(): Promise<{
  total: number;
  idle: number;
  waiting: number;
} | null> {
  if (databaseProvider !== "postgresql") {
    return { total: 1, idle: 0, waiting: 0 };
  }
  try {
    const [row] = await prisma.$queryRaw<
      Array<{ total: number | bigint; idle: number | bigint; waiting: number | bigint }>
    >`
      SELECT
        COUNT(*)::int AS total,
        COUNT(*) FILTER (WHERE state = 'idle')::int AS idle,
        COUNT(*) FILTER (WHERE state = 'active' AND wait_event_type IS NOT NULL)::int AS waiting
      FROM pg_stat_activity
      WHERE datname = current_database()
    `;
    if (!row) return null;
    return {
      total: Number(row.total ?? 0),
      idle: Number(row.idle ?? 0),
      waiting: Number(row.waiting ?? 0),
    };
  } catch {
    return null;
  }
}

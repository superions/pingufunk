import { lstatSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

const ALLOWED_PG_SSL_MODES = new Set(["disable", "prefer", "require", "verify-ca", "verify-full"]);
// Reject raw `pg-connection-string` TLS override parameters that would silently overwrite
// `poolConfig.ssl` (`?ssl=0`, `?ssl=no-verify`) or trigger unvalidated `fs.readFileSync()`.
const FORBIDDEN_PG_TLS_OVERRIDE_PARAMS = [
  "ssl",
  "sslcert",
  "sslkey",
  "sslpassword",
  "sslcrl",
  "sslnegotiation",
];
const MAX_SSL_ROOT_CERT_BYTES = 1024 * 1024;

function readValidatedSslRootCert(certPath) {
  if (!certPath || !certPath.startsWith("/") || /[\r\n\0]/.test(certPath)) {
    throw new Error("Invalid PostgreSQL TLS root certificate configuration");
  }
  let stat;
  try {
    stat = lstatSync(certPath);
  } catch {
    throw new Error("Invalid PostgreSQL TLS root certificate configuration");
  }
  if (
    stat.isSymbolicLink() ||
    !stat.isFile() ||
    stat.size <= 0 ||
    stat.size > MAX_SSL_ROOT_CERT_BYTES
  ) {
    throw new Error("Invalid PostgreSQL TLS root certificate configuration");
  }
  let pem;
  try {
    pem = readFileSync(certPath, "utf8");
  } catch {
    throw new Error("Invalid PostgreSQL TLS root certificate configuration");
  }
  if (!pem.includes("-----BEGIN CERTIFICATE-----")) {
    throw new Error("Invalid PostgreSQL TLS root certificate configuration");
  }
  return pem;
}

function validatePostgresqlTlsParams(parsed) {
  for (const forbidden of FORBIDDEN_PG_TLS_OVERRIDE_PARAMS) {
    if (parsed.searchParams.has(forbidden)) {
      throw new Error("Invalid PostgreSQL transport configuration");
    }
  }
  const sslModes = parsed.searchParams.getAll("sslmode");
  if (sslModes.length > 1 || (sslModes.length === 1 && !ALLOWED_PG_SSL_MODES.has(sslModes[0]))) {
    throw new Error("Invalid PostgreSQL transport configuration");
  }
  const sslMode = sslModes[0] ?? null;
  if (
    (sslMode === "verify-ca" || sslMode === "verify-full") &&
    parsed.searchParams.has("uselibpqcompat")
  ) {
    throw new Error("Invalid PostgreSQL transport configuration");
  }
  const sslRootCerts = parsed.searchParams.getAll("sslrootcert");
  if (sslRootCerts.length > 1) {
    throw new Error("Invalid PostgreSQL TLS root certificate configuration");
  }
  const sslRootCertPath = sslRootCerts[0] ?? null;
  if (sslMode === "verify-ca" && sslRootCertPath === null) {
    // Disabling hostname checks without a pinned private CA would trust any public-CA cert.
    throw new Error("Invalid PostgreSQL TLS root certificate configuration");
  }
  if (sslRootCertPath !== null) {
    if (sslMode !== "verify-ca" && sslMode !== "verify-full") {
      throw new Error("Invalid PostgreSQL transport configuration");
    }
    return { sslMode, ca: readValidatedSslRootCert(sslRootCertPath) };
  }
  return { sslMode, ca: null };
}

/** Resolve one chosen provider; connection failures must never select another. */
export function resolveDatabaseConfig(env = process.env) {
  const selected = env.DATABASE_PROVIDER;
  if (selected !== undefined && !["sqlite", "postgresql"].includes(selected))
    throw new Error("Invalid database provider");
  const directPresent = env.DATABASE_URL !== undefined;
  const filePresent = env.DATABASE_URL_FILE !== undefined;
  if (directPresent && filePresent) throw new Error("Conflicting database configuration");
  let value = env.DATABASE_URL;
  if (filePresent) {
    const file = env.DATABASE_URL_FILE;
    if (!file || !file.startsWith("/")) throw new Error("Invalid database secret file");
    const stat = lstatSync(file);
    if (stat.isSymbolicLink() || !stat.isFile()) throw new Error("Invalid database secret file");
    const contents = readFileSync(file, "utf8");
    value = contents.endsWith("\n") ? contents.slice(0, -1) : contents;
  }
  if (!directPresent && !filePresent && selected !== "postgresql")
    value = "file:./data/rundfunkarr.db";
  if (!value || /[\r\n\0]/.test(value)) throw new Error("Invalid database connection");
  // Infer from validated configuration, never from connection success. An
  // explicitly selected provider still rejects a conflicting URL protocol.
  const provider = selected ?? (value.startsWith("file:") ? "sqlite" : "postgresql");
  if (provider === "sqlite") {
    if (!value.startsWith("file:")) throw new Error("Database provider and URL disagree");
    const location = value.slice(5);
    const separator = location.indexOf("?");
    const filename = separator < 0 ? location : location.slice(0, separator);
    const parameters = separator < 0 ? undefined : location.slice(separator + 1);
    if (!filename || filename.startsWith("//") || filename === ":memory:")
      throw new Error("Invalid SQLite file configuration");
    // Preserve historical schema-relative URLs after splitting client output.
    const sqlitePath = resolve(process.cwd(), "prisma", filename);
    return {
      provider,
      url: `file:${sqlitePath}${parameters === undefined ? "" : `?${parameters}`}`,
      sqlitePath,
    };
  }
  const parsed = new URL(value);
  if (
    !["postgresql:", "postgres:"].includes(parsed.protocol) ||
    !parsed.hostname ||
    parsed.pathname.length < 2
  )
    throw new Error("Database provider and URL disagree");
  // Bound Prisma 6's process-local pool without assuming a proxy or TLS policy.
  const limits = {
    connection_limit: [5, 20],
    connect_timeout: [5, 30],
    pool_timeout: [10, 60],
    socket_timeout: [30, 120],
  };
  for (const [key, [fallback, maximum]] of Object.entries(limits)) {
    if (!parsed.searchParams.has(key)) parsed.searchParams.set(key, String(fallback));
    const number = Number(parsed.searchParams.get(key));
    if (
      parsed.searchParams.getAll(key).length !== 1 ||
      !Number.isSafeInteger(number) ||
      number < 1 ||
      number > maximum
    )
      throw new Error("Invalid PostgreSQL pool configuration");
  }
  const pgbouncer = parsed.searchParams.getAll("pgbouncer");
  validatePostgresqlTlsParams(parsed);
  const schemas = parsed.searchParams.getAll("schema");
  if (schemas.length > 1 || (schemas.length === 1 && schemas[0] === ""))
    throw new Error("Invalid PostgreSQL schema configuration");
  if (pgbouncer.length > 1 || (pgbouncer.length === 1 && pgbouncer[0] !== "false"))
    throw new Error("Unsupported PostgreSQL pool mode");
  return { provider, url: parsed.toString(), sqlitePath: null };
}

const PG_SCHEMA_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;

const DEFAULT_PG_POOL = Object.freeze({
  connectionLimit: 5,
  maxConnectionLimit: 20,
  connectTimeoutSec: 5,
  maxConnectTimeoutSec: 30,
  poolTimeoutSec: 10,
  maxPoolTimeoutSec: 60,
  socketTimeoutSec: 30,
  maxSocketTimeoutSec: 120,
});

function parseBoundedPositiveInt(raw, fallback, maximum, label) {
  if (raw === null || raw === undefined) return fallback;
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > maximum) {
    throw new Error(`Invalid PostgreSQL ${label} configuration`);
  }
  return parsed;
}

/**
 * Parse a PostgreSQL URL into bounded `pg.Pool` options + `@prisma/adapter-pg`
 * adapter options without ever exposing connection strings or credentials in
 * error messages. Pure Node helper safe for pre-boot scripts (e.g. auto-migrate)
 * without loading generated Prisma clients or native adapters.
 */
export function buildPostgresqlAdapterConfig(rawUrl) {
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error("Invalid PostgreSQL database configuration");
  }
  if (
    !["postgres:", "postgresql:"].includes(parsed.protocol) ||
    !parsed.hostname ||
    parsed.pathname.length < 2
  ) {
    throw new Error("Invalid PostgreSQL database configuration");
  }

  const schemas = parsed.searchParams.getAll("schema");
  if (schemas.length > 1 || (schemas.length === 1 && schemas[0] === "")) {
    throw new Error("Invalid PostgreSQL schema configuration");
  }
  const schema = schemas[0] ?? undefined;
  if (schema !== undefined && !PG_SCHEMA_PATTERN.test(schema)) {
    throw new Error("Invalid PostgreSQL schema configuration");
  }

  const max = parseBoundedPositiveInt(
    parsed.searchParams.get("connection_limit"),
    DEFAULT_PG_POOL.connectionLimit,
    DEFAULT_PG_POOL.maxConnectionLimit,
    "pool"
  );
  const connectTimeoutSec = parseBoundedPositiveInt(
    parsed.searchParams.get("connect_timeout"),
    DEFAULT_PG_POOL.connectTimeoutSec,
    DEFAULT_PG_POOL.maxConnectTimeoutSec,
    "pool"
  );
  const poolTimeoutSec = parseBoundedPositiveInt(
    parsed.searchParams.get("pool_timeout"),
    DEFAULT_PG_POOL.poolTimeoutSec,
    DEFAULT_PG_POOL.maxPoolTimeoutSec,
    "pool"
  );
  const socketTimeoutSec = parseBoundedPositiveInt(
    parsed.searchParams.get("socket_timeout"),
    DEFAULT_PG_POOL.socketTimeoutSec,
    DEFAULT_PG_POOL.maxSocketTimeoutSec,
    "pool"
  );

  const { sslMode, ca } = validatePostgresqlTlsParams(parsed);

  // Strip Prisma-only and custom CA query parameters before handing the URL to `pg`.
  const driverUrl = new URL(parsed.toString());
  for (const param of [
    "schema",
    "connection_limit",
    "connect_timeout",
    "pool_timeout",
    "socket_timeout",
    "pgbouncer",
    "sslrootcert",
  ]) {
    driverUrl.searchParams.delete(param);
  }

  /** @type {import("pg").PoolConfig["ssl"]} */
  let explicitSsl;
  if (sslMode === "verify-ca") {
    // Strip `sslmode` so `pg-connection-string` does not overwrite `poolConfig.ssl` or warn.
    // Verify CA chain strictly while skipping hostname verification (libpq `verify-ca` contract).
    driverUrl.searchParams.delete("sslmode");
    driverUrl.searchParams.delete("uselibpqcompat");
    explicitSsl = {
      rejectUnauthorized: true,
      checkServerIdentity: () => undefined,
      ...(ca ? { ca } : {}),
    };
  } else if (sslMode === "verify-full" && ca) {
    // Strip `sslmode` so `pg` preserves the custom CA bundle alongside full hostname verification.
    driverUrl.searchParams.delete("sslmode");
    driverUrl.searchParams.delete("uselibpqcompat");
    explicitSsl = {
      rejectUnauthorized: true,
      ca,
    };
  } else if (
    (sslMode === "require" || sslMode === "prefer") &&
    !driverUrl.searchParams.has("uselibpqcompat")
  ) {
    // Match libpq's `sslmode=require`/`prefer` semantics so self-signed local/CI
    // TLS certificates work unless strict verification (`verify-ca`/`verify-full`)
    // was explicitly requested.
    driverUrl.searchParams.set("uselibpqcompat", "true");
  }

  /** @type {import("pg").PoolConfig} */
  const poolConfig = {
    connectionString: driverUrl.toString(),
    max,
    connectionTimeoutMillis: Math.min(connectTimeoutSec, poolTimeoutSec) * 1000,
    query_timeout: socketTimeoutSec * 1000,
    idleTimeoutMillis: 30_000,
    allowExitOnIdle: true,
  };
  if (explicitSsl !== undefined) {
    poolConfig.ssl = explicitSsl;
  }
  if (schema) {
    // Ensure raw queries (`current_schema()` in schema/preflight checks) see
    // the exact configured schema alongside Prisma's table-qualified queries.
    poolConfig.options = `-c search_path=${schema}`;
  }

  return {
    poolConfig,
    adapterOptions: schema ? { schema } : undefined,
  };
}

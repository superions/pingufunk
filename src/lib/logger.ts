import { AsyncLocalStorage } from "node:async_hooks";
import { ZodError } from "zod";
import { getLogConfig, SERVER_SECRET_ENVS, type LogLevel } from "./env";
import { createProcessSingleton } from "./process-singleton";

export interface LogCorrelationContext {
  readonly requestId?: string;
  readonly correlationId?: string;
}

const CORRELATION_TOKEN_RE = /^[A-Za-z0-9._-]{1,64}$/;

const correlationStorage = createProcessSingleton(
  "logger.correlationStorage",
  () => new AsyncLocalStorage<LogCorrelationContext>()
);

/** Sanitize an inbound correlation / request ID header so logs never ingest untrusted payloads. */
export function sanitizeCorrelationToken(raw: string | null | undefined): string | undefined {
  const trimmed = raw?.trim();
  if (!trimmed || !CORRELATION_TOKEN_RE.test(trimmed)) return undefined;
  return trimmed;
}

/**
 * Attach optional `requestId` / `correlationId` fields to all structured JSON logs emitted within `fn`.
 * Nested calls merge with the outer context so `withDecisionDiagnostics` preserves an outer `requestId`.
 */
export function withLogCorrelation<T>(ctx: LogCorrelationContext, fn: () => T): T {
  const parent = correlationStorage.getStore();
  const merged: LogCorrelationContext = {
    ...(parent?.requestId ? { requestId: parent.requestId } : {}),
    ...(parent?.correlationId ? { correlationId: parent.correlationId } : {}),
    ...(ctx.requestId ? { requestId: ctx.requestId } : {}),
    ...(ctx.correlationId ? { correlationId: ctx.correlationId } : {}),
  };
  return correlationStorage.run(merged, fn);
}

const REDACTED = "[REDACTED]";

const SENSITIVE_KEY_PATTERN =
  /(?:api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|read[_-]?token|token|secret|password|passwd|authorization|x-api-key|credential|database_?url|proxy_?url)/i;

const QUERY_SECRET_PATTERN =
  /((?:[?&]|\b)(?:apikey|api_key|token|access_token|sig|signature|auth|key|secret|password|passwd)=)[^&\s"'<>]+/gi;

const HEADER_SECRET_PATTERN =
  /\b((?:authorization|proxy-authorization|x-api-key|x-pingufunk-proxy-secret)\s*[:=]\s*(?:(?:bearer|basic)\s+)?)[^\s,"';}]+/gi;

const BEARER_PATTERN = /\b(bearer\s+)[A-Za-z0-9._~+/=-]{6,}/gi;

const URL_USERINFO_PATTERN =
  /\b((?:https?|postgres(?:ql)?(?:\+[a-z0-9]+)?|socks5h?):\/\/)([^@/\s]+)@/gi;

const TELEGRAM_BOT_PATH_PATTERN = /(\/bot)\d+:[A-Za-z0-9_-]{12,}/gi;

const DISCORD_WEBHOOK_PATH_PATTERN = /(\/api(?:\/v\d+)?\/webhooks\/\d+\/)[A-Za-z0-9._-]+/gi;

const MAX_REGISTERED_SECRETS = 192;
const registeredSecrets = createProcessSingleton(
  "logger.registeredSecrets",
  () => new Set<string>()
);

function addSecretToken(token: string): void {
  if (token.length < 4) return;
  if (registeredSecrets.size >= MAX_REGISTERED_SECRETS && !registeredSecrets.has(token)) {
    const oldest = registeredSecrets.values().next().value;
    if (oldest) registeredSecrets.delete(oldest);
  }
  registeredSecrets.add(token);
}

/**
 * Register a resolved server-side or legacy-DB secret (plus URL-encoded and Base64 variants)
 * for automatic log redaction.
 */
export function registerRuntimeSecret(value: string): void {
  const trimmed = value.trim();
  if (trimmed.length < 4) return;
  addSecretToken(trimmed);
  const urlEncoded = encodeURIComponent(trimmed);
  if (urlEncoded !== trimmed) {
    addSecretToken(urlEncoded);
  }
  const base64Encoded = Buffer.from(trimmed, "utf8").toString("base64");
  if (base64Encoded !== trimmed) {
    addSecretToken(base64Encoded);
  }
}

function collectRuntimeSecrets(): string[] {
  const secrets = new Set<string>(registeredSecrets);
  for (const name of SERVER_SECRET_ENVS) {
    const value = process.env[name]?.trim();
    if (value && value.length >= 4) {
      secrets.add(value);
      const urlEncoded = encodeURIComponent(value);
      if (urlEncoded !== value) secrets.add(urlEncoded);
      const base64Encoded = Buffer.from(value, "utf8").toString("base64");
      if (base64Encoded !== value) secrets.add(base64Encoded);
    }
  }
  // Redact longer derived forms (e.g. URL-encoded) before shorter raw substrings.
  return [...secrets].sort((a, b) => b.length - a.length);
}

/** Redact configured env secrets, DB/proxy credentials, auth headers and sensitive query params. */
export function redactText(input: string): string {
  if (!input) return input;
  let output = input;
  for (const secret of collectRuntimeSecrets()) {
    if (output.includes(secret)) {
      output = output.split(secret).join(REDACTED);
    }
  }
  output = output.replace(URL_USERINFO_PATTERN, `$1${REDACTED}@`);
  output = output.replace(TELEGRAM_BOT_PATH_PATTERN, `$1${REDACTED}`);
  output = output.replace(DISCORD_WEBHOOK_PATH_PATTERN, `$1${REDACTED}`);
  output = output.replace(QUERY_SECRET_PATTERN, `$1${REDACTED}`);
  output = output.replace(HEADER_SECRET_PATTERN, `$1${REDACTED}`);
  output = output.replace(BEARER_PATTERN, `$1${REDACTED}`);
  return output;
}

/** Recursively redact sensitive keys and string values before emitting structured logs. */
export function redactContext(value: unknown, depth = 0): unknown {
  if (depth > 5) return "[TRUNCATED]";
  if (value === null || value === undefined) return value;
  if (typeof value === "string") return redactText(value);
  if (typeof value === "number" || typeof value === "boolean") return value;
  if (typeof value === "bigint") return value.toString();
  if (value instanceof Error) return describeError(value);
  if (Array.isArray(value))
    return value.slice(0, 20).map((entry) => redactContext(entry, depth + 1));
  if (typeof value === "object") {
    const result: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      result[key] = SENSITIVE_KEY_PATTERN.test(key) ? REDACTED : redactContext(entry, depth + 1);
    }
    return result;
  }
  return String(value);
}

export interface SafeErrorSummary {
  errorName: string;
  code?: string;
  httpStatus?: number;
  zodIssuePath?: string;
  message?: string;
}

/** Extract actionable diagnostics (Zod path, HTTP status, error code) without leaking secrets. */
export function describeError(error: unknown): SafeErrorSummary {
  if (error instanceof ZodError) {
    const issue = error.issues[0];
    return {
      errorName: "ZodError",
      code: issue?.code,
      zodIssuePath: issue ? issue.path.map(String).join(".") || "(root)" : "(root)",
    };
  }
  if (error instanceof Error) {
    const extra = error as Error & { code?: unknown; status?: unknown; httpStatus?: unknown };
    const status =
      typeof extra.httpStatus === "number" && Number.isFinite(extra.httpStatus)
        ? extra.httpStatus
        : typeof extra.status === "number" && Number.isFinite(extra.status)
          ? extra.status
          : undefined;
    const code = typeof extra.code === "string" && extra.code.length <= 64 ? extra.code : undefined;
    return {
      errorName: error.name || "Error",
      ...(code ? { code } : {}),
      ...(status !== undefined ? { httpStatus: status } : {}),
      ...(error.message ? { message: redactText(error.message).slice(0, 240) } : {}),
    };
  }
  return { errorName: typeof error };
}

const LEVEL_RANK: Record<LogLevel, number> = {
  debug: -1,
  info: 0,
  warn: 1,
  error: 2,
};

type LogContext = Record<string, unknown> | SafeErrorSummary;

function emit(level: LogLevel, scope: string, message: string, context?: LogContext): void {
  const logConfig = getLogConfig();
  if (LEVEL_RANK[level] < LEVEL_RANK[logConfig.level]) return;
  const sink = level === "error" ? console.error : level === "warn" ? console.warn : console.log;
  const redactedMessage = redactText(message);
  const redactedContext =
    context && Object.keys(context).length > 0
      ? (redactContext(context) as Record<string, unknown>)
      : undefined;

  if (logConfig.format === "json") {
    const correlation = correlationStorage.getStore();
    const entry: Record<string, unknown> = {
      ...(correlation?.requestId ? { requestId: correlation.requestId } : {}),
      ...(correlation?.correlationId ? { correlationId: correlation.correlationId } : {}),
      ...redactedContext,
      ts: new Date().toISOString(),
      level,
      scope: redactText(scope),
      msg: redactedMessage,
    };
    sink(JSON.stringify(entry));
    return;
  }

  const safeMessage = `[${scope}] ${redactedMessage}`;
  if (redactedContext) {
    sink(safeMessage, redactedContext);
  } else {
    sink(safeMessage);
  }
}

export const logger = {
  debug(scope: string, message: string, context?: LogContext): void {
    emit("debug", scope, message, context);
  },
  info(scope: string, message: string, context?: LogContext): void {
    emit("info", scope, message, context);
  },
  warn(scope: string, message: string, context?: LogContext): void {
    emit("warn", scope, message, context);
  },
  error(scope: string, message: string, context?: LogContext): void {
    emit("error", scope, message, context);
  },
};

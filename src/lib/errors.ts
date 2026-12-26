export interface PingufunkErrorOptions {
  readonly code: string;
  readonly httpStatus: number;
  readonly retryable?: boolean;
  readonly safeMessage?: string;
  readonly cause?: unknown;
}

/** Base class for typed, HTTP-mappable Pingufunk domain errors (client- and server-safe). */
export class PingufunkError extends Error {
  readonly code: string;
  readonly httpStatus: number;
  readonly retryable: boolean;
  readonly safeMessage: string;

  constructor(message: string, options: PingufunkErrorOptions) {
    super(message, options.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = new.target.name;
    this.code = options.code;
    this.httpStatus = options.httpStatus;
    this.retryable = options.retryable ?? false;
    this.safeMessage = options.safeMessage ?? message;
  }
}

/** Extract a string `code` property from an unknown error without throwing on hostile getters. */
export function getErrorCode(error: unknown): string | null {
  if (!error || typeof error !== "object") return null;
  try {
    const code = Reflect.get(error, "code");
    return typeof code === "string" ? code : null;
  } catch {
    return null;
  }
}

/** Match a specific Prisma error code (or list of codes) safely against an unknown error. */
export function isPrismaErrorCode(error: unknown, code: string | readonly string[]): boolean {
  const actual = getErrorCode(error);
  if (!actual) return false;
  return typeof code === "string" ? actual === code : code.includes(actual);
}

/**
 * Bound read operations against stalled sockets or unavailable databases.
 * Never wrap mutations: a timeout must never imply that a failed write is retry-safe.
 */
export async function boundedRead<T>(
  operation: () => Promise<T>,
  timeoutMs = 8_000,
  timeoutMessage = "Download read deadline exceeded"
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      operation(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () =>
            reject(
              new PingufunkError(timeoutMessage, {
                code: "READ_TIMEOUT",
                httpStatus: 503,
                retryable: true,
              })
            ),
          timeoutMs
        );
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

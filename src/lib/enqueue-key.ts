import { PingufunkError } from "./errors";

export const ENQUEUE_KEY_HEADER = "X-Pingufunk-Enqueue-Key";
export const ENQUEUE_KEY_RETENTION_MS = 7 * 86400_000;

export class EnqueueRequestError extends PingufunkError {
  readonly status: 400 | 408 | 413 | 503;

  constructor(message: string, status: 400 | 408 | 413 | 503 = 400) {
    super(message, { code: "ENQUEUE_REQUEST_ERROR", httpStatus: status });
    this.status = status;
  }
}

export class EnqueueConflictError extends PingufunkError {
  constructor() {
    super("Enqueue key belongs to a different request", {
      code: "ENQUEUE_CONFLICT",
      httpStatus: 409,
    });
  }
}

/** Keys assert a deliberate request identity, not authorization or URL similarity. */
export function parseEnqueueKey(value: string | null | undefined): string | undefined {
  if (value == null) return undefined;
  const match = /^([a-f\d]{8}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{12}):(\d{13})$/i.exec(value);
  if (!match) throw new EnqueueRequestError("Invalid enqueue key");
  const issued = Number(match[2]);
  if (issued > Date.now() + 60_000 || issued + ENQUEUE_KEY_RETENTION_MS <= Date.now())
    throw new EnqueueRequestError(
      "Enqueue key expired or clock invalid; check existing job before a new request"
    );
  return value.toLowerCase();
}

const DEFAULT_TIMEOUT_MS = 15_000;
let lastUnauthorizedRedirectAt = 0;

function redirectToLoginOnSessionExpiry(url: string): void {
  if (typeof window === "undefined") return;
  if (url.startsWith("/api/auth/") || window.location.pathname === "/login") return;
  const now = Date.now();
  if (now - lastUnauthorizedRedirectAt < 2_000) return;
  lastUnauthorizedRedirectAt = now;
  const next = `${window.location.pathname}${window.location.search}`;
  const target = `/login?next=${encodeURIComponent(next)}`;
  try {
    window.location.assign(target);
  } catch {
    /* Non-browser test environments may not implement navigation. */
  }
}

export class ApiClientError extends Error {
  readonly status: number;
  readonly headers: Headers;
  readonly payload: unknown;

  constructor(options: { status: number; message: string; headers: Headers; payload?: unknown }) {
    super(options.message);
    this.name = "ApiClientError";
    this.status = options.status;
    this.headers = options.headers;
    this.payload = options.payload;
  }
}

interface ApiFetchOptions extends Omit<RequestInit, "body"> {
  /** Plain JSON-serializable object/array or raw BodyInit string/FormData/Blob. */
  body?: unknown;
  /** Request timeout in milliseconds (default 15_000). */
  timeoutMs?: number;
}

interface ApiResponse<T> {
  readonly data: T;
  readonly headers: Headers;
  readonly status: number;
}

function isRawBodyInit(body: unknown): body is BodyInit {
  return (
    typeof body === "string" ||
    body instanceof FormData ||
    body instanceof URLSearchParams ||
    body instanceof Blob ||
    body instanceof ArrayBuffer ||
    ArrayBuffer.isView(body)
  );
}

function extractErrorMessage(payload: unknown, status: number): string {
  if (payload && typeof payload === "object") {
    const record = payload as { error?: unknown; message?: unknown };
    if (typeof record.error === "string" && record.error.trim().length > 0) {
      return record.error;
    }
    if (typeof record.message === "string" && record.message.trim().length > 0) {
      return record.message;
    }
  }
  return `HTTP ${status}`;
}

/**
 * Typed client-side API request helper returning `{ data, headers, status }`.
 * Enforces `cache: "no-store"`, combines caller `AbortSignal` with an automatic timeout,
 * parses JSON strictly on 2xx responses (rejecting malformed payloads), redirects to `/login`
 * on expired UI sessions (HTTP 401), and throws `ApiClientError` on non-2xx responses.
 */
export async function apiFetchResponse<T>(
  url: string,
  options: ApiFetchOptions = {}
): Promise<ApiResponse<T>> {
  const { body, timeoutMs = DEFAULT_TIMEOUT_MS, signal, headers: rawHeaders, ...rest } = options;
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  const combinedSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
  const headers = new Headers(rawHeaders);

  let serializedBody: BodyInit | undefined;
  if (body !== undefined && body !== null) {
    if (isRawBodyInit(body)) {
      serializedBody = body;
    } else {
      serializedBody = JSON.stringify(body);
      if (!headers.has("Content-Type")) {
        headers.set("Content-Type", "application/json");
      }
    }
  }

  const response = await fetch(url, {
    ...rest,
    cache: rest.cache ?? "no-store",
    headers,
    signal: combinedSignal,
    ...(serializedBody !== undefined ? { body: serializedBody } : {}),
  });

  if (!response.ok) {
    const payload = (await response.json().catch(() => null)) as unknown;
    if (response.status === 401) {
      redirectToLoginOnSessionExpiry(url);
    }
    throw new ApiClientError({
      status: response.status,
      message: extractErrorMessage(payload, response.status),
      headers: response.headers,
      payload,
    });
  }

  if (response.status === 204) {
    return {
      data: undefined as T,
      headers: response.headers,
      status: response.status,
    };
  }

  let payload: unknown;
  try {
    payload = await response.json();
  } catch {
    throw new ApiClientError({
      status: response.status,
      message: "Ungültige JSON-Antwort vom Server.",
      headers: response.headers,
      payload: null,
    });
  }

  return {
    data: payload as T,
    headers: response.headers,
    status: response.status,
  };
}

/** Convenience wrapper around `apiFetchResponse` returning the parsed JSON payload directly. */
export async function apiFetch<T>(url: string, options?: ApiFetchOptions): Promise<T> {
  const { data } = await apiFetchResponse<T>(url, options);
  return data;
}

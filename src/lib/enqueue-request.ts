import { createGunzip } from "node:zlib";
import { PingufunkError } from "./errors";

export const MAX_NZB_BYTES = 256 * 1024;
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

/**
 * Stream-decompress a gzip payload with a hard decompressed byte ceiling (`MAX_NZB_BYTES`)
 * so gzip bombs are aborted immediately without buffering unbounded output in memory.
 */
async function gunzipBounded(compressed: Uint8Array, maxBytes: number): Promise<Uint8Array> {
  return new Promise<Uint8Array>((resolve, reject) => {
    const gunzip = createGunzip();
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;

    const fail = (error: EnqueueRequestError) => {
      if (settled) return;
      settled = true;
      gunzip.destroy();
      reject(error);
    };

    gunzip.on("data", (chunk: Buffer) => {
      total += chunk.byteLength;
      if (total > maxBytes) {
        fail(new EnqueueRequestError("NZB body too large", 413));
        return;
      }
      chunks.push(chunk);
    });

    gunzip.on("error", () => {
      fail(new EnqueueRequestError("Invalid gzip body", 400));
    });

    gunzip.on("end", () => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks, total));
    });

    gunzip.end(Buffer.from(compressed));
  });
}

/** Read raw request bytes with strict byte limit, timeout, abort and optional bounded gzip decoding. */
async function readBoundedRequestBytes(request: Request): Promise<Uint8Array> {
  const length = request.headers.get("content-length");
  if (length !== null && (!/^\d+$/.test(length) || !Number.isSafeInteger(Number(length))))
    throw new EnqueueRequestError("Invalid body length");
  if (length !== null && Number(length) > MAX_NZB_BYTES)
    throw new EnqueueRequestError("NZB body too large", 413);
  const rawEncoding = request.headers.get("content-encoding")?.trim().toLowerCase() ?? "";
  if (rawEncoding && rawEncoding !== "identity" && rawEncoding !== "gzip")
    throw new EnqueueRequestError("Unsupported body encoding");
  if (!request.body) throw new EnqueueRequestError("Empty NZB body");
  const reader = request.body.getReader();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new EnqueueRequestError("NZB body deadline exceeded", 408)),
      15_000
    );
  });
  let abort!: () => void;
  const aborted = new Promise<never>((_, reject) => {
    abort = () => reject(new EnqueueRequestError("NZB body aborted"));
  });
  request.signal.addEventListener("abort", abort, { once: true });
  let complete = false;
  try {
    const chunks: Uint8Array[] = [];
    let size = 0;
    for (let count = 0; ; count++) {
      if (request.signal.aborted) throw new EnqueueRequestError("NZB body aborted");
      const part = await Promise.race([reader.read(), timeout, aborted]);
      if (part.done) break;
      size += part.value.byteLength;
      if (size > MAX_NZB_BYTES || count >= 4096)
        throw new EnqueueRequestError("NZB body too large", 413);
      chunks.push(part.value);
    }
    if (!size) throw new EnqueueRequestError("Empty NZB body");
    const bytes = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.length;
    }
    complete = true;
    return rawEncoding === "gzip" ? await gunzipBounded(bytes, MAX_NZB_BYTES) : bytes;
  } finally {
    if (timer) clearTimeout(timer);
    request.signal.removeEventListener("abort", abort);
    // A broken stream's cancel promise must not extend the read deadline.
    if (!complete) void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

/** Bound untrusted body bytes before XML/multipart parsing, including chunked and gzip bodies. */
async function readNzbBody(request: Request): Promise<string> {
  const bytes = await readBoundedRequestBytes(request);
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw new EnqueueRequestError("Invalid NZB encoding");
  }
}

export interface ParsedSabPostBody {
  fields: Record<string, string>;
  nzbContent: string | null;
}

function extractMultipartBoundary(contentType: string): string | null {
  const match = contentType.match(/;\s*boundary=(?:"([^"]+)"|([^\s;]+))/i);
  const boundary = (match?.[1] ?? match?.[2] ?? "").trim();
  if (!boundary || boundary.length > 128 || /[\r\n]/.test(boundary)) return null;
  return boundary;
}

function parseContentDisposition(headerValue: string): {
  name: string | null;
  filename: string | null;
} {
  const nameMatch =
    headerValue.match(/;\s*name="([^"]*)"/i) ?? headerValue.match(/;\s*name=([^\s;]+)/i);
  const filenameMatch =
    headerValue.match(/;\s*filename="([^"]*)"/i) ?? headerValue.match(/;\s*filename=([^\s;]+)/i);
  return {
    name: nameMatch?.[1] ?? null,
    filename: filenameMatch?.[1] ?? null,
  };
}

function setFieldStrict(fields: Record<string, string>, key: string, value: string): void {
  if (Object.hasOwn(fields, key) && fields[key] !== value) {
    throw new EnqueueRequestError(`Conflicting form field: ${key}`);
  }
  fields[key] = value;
}

/**
 * Structured RFC 2046 multipart/form-data parser operating on an already size-bounded UTF-8 buffer.
 * Separates file parts (`filename` / `nzbfile` / `application/x-nzb`) from scalar SAB form fields.
 */
function parseMultipartFormData(rawBody: string, boundary: string): ParsedSabPostBody {
  const delimiter = `--${boundary}`;
  const closingDelimiter = `--${boundary}--`;
  const parts = rawBody.split(delimiter);
  if (parts.length < 2) {
    throw new EnqueueRequestError("Malformed multipart/form-data body");
  }

  const fields: Record<string, string> = {};
  let nzbContent: string | null = null;

  for (let i = 1; i < parts.length; i++) {
    let segment = parts[i];
    if (segment.startsWith("--")) break; // Reached closing boundary
    if (segment.startsWith("\r\n")) segment = segment.slice(2);
    else if (segment.startsWith("\n")) segment = segment.slice(1);

    // Strip trailing CRLF/LF belonging to the next boundary delimiter
    if (segment.endsWith("\r\n")) segment = segment.slice(0, -2);
    else if (segment.endsWith("\n")) segment = segment.slice(0, -1);

    const headerSepCrlf = segment.indexOf("\r\n\r\n");
    const headerSepLf = segment.indexOf("\n\n");
    const sepIndex =
      headerSepCrlf !== -1 && (headerSepLf === -1 || headerSepCrlf < headerSepLf)
        ? headerSepCrlf
        : headerSepLf;
    const sepLength = sepIndex === headerSepCrlf ? 4 : 2;
    if (sepIndex === -1) {
      throw new EnqueueRequestError("Malformed multipart part headers");
    }

    const headerBlock = segment.slice(0, sepIndex);
    const body = segment.slice(sepIndex + sepLength);

    let disposition = "";
    let partContentType = "";
    for (const line of headerBlock.split(/\r?\n/)) {
      const colon = line.indexOf(":");
      if (colon === -1) continue;
      const headerName = line.slice(0, colon).trim().toLowerCase();
      const headerVal = line.slice(colon + 1).trim();
      if (headerName === "content-disposition") disposition = headerVal;
      else if (headerName === "content-type") partContentType = headerVal.toLowerCase();
    }

    const { name, filename } = parseContentDisposition(disposition);
    if (!name) continue;

    const isNzbFilePart =
      filename !== null ||
      name === "nzbfile" ||
      partContentType.includes("application/x-nzb") ||
      (name === "name" && body.trimStart().startsWith("<?xml"));

    if (isNzbFilePart) {
      if (nzbContent !== null) {
        throw new EnqueueRequestError("Multiple NZB files in multipart upload");
      }
      nzbContent = body;
    } else {
      setFieldStrict(fields, name, body);
    }
  }

  if (!rawBody.includes(closingDelimiter)) {
    throw new EnqueueRequestError("Truncated multipart/form-data body");
  }

  return { fields, nzbContent };
}

/**
 * Parse a SABnzbd POST body supporting:
 * - `multipart/form-data` (file upload + form fields)
 * - `application/x-www-form-urlencoded` (form fields + optional NZB payload)
 * - Raw `application/x-nzb` / XML / text body
 * Enforces `MAX_NZB_BYTES` (including bounded streaming gzip decompression) before parsing.
 */
export async function parseSabPostBody(request: Request): Promise<ParsedSabPostBody> {
  const contentType = request.headers.get("content-type")?.trim() ?? "";
  const lowerType = contentType.toLowerCase();
  const hasBody = request.body !== null && request.headers.get("content-length") !== "0";

  if (!hasBody) {
    return { fields: {}, nzbContent: null };
  }

  let rawBody: string;
  try {
    rawBody = await readNzbBody(request);
  } catch (error) {
    if (error instanceof EnqueueRequestError && error.message === "Empty NZB body") {
      return { fields: {}, nzbContent: null };
    }
    throw error;
  }

  if (lowerType.startsWith("multipart/form-data")) {
    const boundary = extractMultipartBoundary(contentType);
    if (!boundary) throw new EnqueueRequestError("Missing multipart boundary");
    return parseMultipartFormData(rawBody, boundary);
  }

  if (lowerType.startsWith("application/x-www-form-urlencoded")) {
    // CLI/HTTP clients such as `curl --data-binary` default to form-urlencoded even when posting raw NZB XML.
    const trimmed = rawBody.trimStart();
    if (trimmed.startsWith("<?xml") || trimmed.startsWith("<nzb")) {
      return { fields: {}, nzbContent: rawBody };
    }
    const params = new URLSearchParams(rawBody);
    const fields: Record<string, string> = {};
    for (const [key, value] of params.entries()) {
      setFieldStrict(fields, key, value);
    }
    const nzbCandidate =
      fields.nzbfile ?? (fields.name?.trimStart().startsWith("<?xml") ? fields.name : null);
    return { fields, nzbContent: nzbCandidate };
  }

  return { fields: {}, nzbContent: rawBody };
}

/** Merge a SAB parameter from URL query and optional POST form fields, rejecting conflicting duplicates. */
export function resolveSabParameter(
  searchParams: URLSearchParams,
  formFields: Record<string, string>,
  key: string
): string | null {
  const queryValues = searchParams.getAll(key);
  if (queryValues.length > 1) {
    throw new EnqueueRequestError(`Duplicate ${key} parameter`);
  }
  const queryVal = queryValues[0];
  const hasForm = Object.hasOwn(formFields, key);
  const formVal = hasForm ? formFields[key] : undefined;

  if (queryVal !== undefined && formVal !== undefined && queryVal !== formVal) {
    throw new EnqueueRequestError(`Conflicting query and form parameter: ${key}`);
  }
  const merged = queryVal ?? formVal ?? null;
  return merged;
}

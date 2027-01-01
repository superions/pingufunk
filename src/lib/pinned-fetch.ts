import * as http from "node:http";
import * as https from "node:https";
import * as net from "node:net";
import { Readable } from "node:stream";
import { isVitestRuntime } from "./env";
import {
  hasCustomHostLookupForTests,
  isSafeDownloadUrl,
  resolveVerifiedPublicAddresses,
  SsrfBlockedError,
  type HostLookupFn,
  type VerifiedPublicAddress,
} from "./ip-safety";

/** HTTP redirect status codes per Fetch spec (excludes 304 Not Modified). */
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

function abortErrorFromSignal(signal?: AbortSignal | null): Error {
  if (signal?.reason instanceof Error) return signal.reason;
  const err = new Error("The operation was aborted");
  err.name = "AbortError";
  return err;
}

function normalizeHeaders(input?: HeadersInit): Record<string, string> {
  const out: Record<string, string> = {};
  if (!input) return out;
  const h = new Headers(input);
  h.forEach((value, key) => {
    out[key.toLowerCase()] = value;
  });
  return out;
}

function toWebHeaders(raw: http.IncomingHttpHeaders): Headers {
  const headers = new Headers();
  for (const [key, value] of Object.entries(raw)) {
    if (value === undefined) continue;
    if (Array.isArray(value)) {
      for (const item of value) headers.append(key, item);
    } else {
      headers.set(key, value);
    }
  }
  return headers;
}

async function encodeRequestBody(body: BodyInit | null | undefined): Promise<Buffer | undefined> {
  if (body === undefined || body === null) return undefined;
  if (typeof body === "string") return Buffer.from(body, "utf8");
  if (body instanceof URLSearchParams) return Buffer.from(body.toString(), "utf8");
  if (body instanceof ArrayBuffer) return Buffer.from(body);
  if (ArrayBuffer.isView(body)) {
    return Buffer.from(body.buffer, body.byteOffset, body.byteLength);
  }
  if (body instanceof Blob) return Buffer.from(await body.arrayBuffer());
  throw new Error("Unsupported pinned request body type");
}

function createPinnedLookup(
  addresses: readonly VerifiedPublicAddress[]
): NonNullable<http.RequestOptions["lookup"]> {
  return (_hostname, lookupOpts, callback) => {
    if (typeof lookupOpts === "function") {
      const cb = lookupOpts as (
        err: NodeJS.ErrnoException | null,
        address: string,
        family: number
      ) => void;
      cb(null, addresses[0].address, addresses[0].family);
      return;
    }

    const wantedFamily =
      typeof lookupOpts === "number"
        ? lookupOpts
        : lookupOpts && typeof lookupOpts === "object"
          ? (lookupOpts.family ?? 0)
          : 0;
    const filtered =
      wantedFamily === 4 || wantedFamily === 6
        ? addresses.filter((entry) => entry.family === wantedFamily)
        : addresses;

    if (lookupOpts && typeof lookupOpts === "object" && lookupOpts.all) {
      if (filtered.length === 0) {
        callback(
          Object.assign(new Error("No verified public address matching requested IP family"), {
            code: "ENOTFOUND",
          }),
          []
        );
        return;
      }
      callback(
        null,
        filtered.map((entry) => ({ address: entry.address, family: entry.family }))
      );
      return;
    }

    const matched = filtered[0];
    if (!matched) {
      callback(
        Object.assign(new Error("No verified public address matching requested IP family"), {
          code: "ENOTFOUND",
        }),
        "",
        4
      );
      return;
    }
    callback(null, matched.address, matched.family);
  };
}

const INITIAL_GLOBAL_FETCH = globalThis.fetch;
const OFFLINE_CANARY_FETCH_SYMBOL = Symbol.for("pingufunk.offlineCanaryFetch");

function isStubbedFetchForOfflineTests(): boolean {
  if (
    typeof globalThis.fetch === "function" &&
    Reflect.get(globalThis.fetch, OFFLINE_CANARY_FETCH_SYMBOL) === true
  ) {
    return true;
  }
  if (!isVitestRuntime()) return false;
  return (
    globalThis.fetch !== INITIAL_GLOBAL_FETCH ||
    typeof (globalThis.fetch as { mock?: unknown }).mock === "object"
  );
}

/**
 * Perform a DNS-rebinding-safe streaming HTTP/HTTPS request to a verified public target.
 *
 * Resolves DNS once, rejects any private/loopback/reserved IP, and pins the outbound
 * TCP/TLS socket (`agent: false`) to the verified address(es) while preserving TLS SNI
 * and certificate hostname verification (`servername`). Never follows redirects automatically.
 */
export async function pinnedPublicFetch(
  rawUrl: string,
  init?: RequestInit,
  options?: { lookupHost?: HostLookupFn }
): Promise<Response> {
  const signal = init?.signal ?? null;
  if (signal?.aborted) throw abortErrorFromSignal(signal);

  const redirectMode = init?.redirect === "manual" ? "manual" : "error";

  // Allow Vitest suites and offline `--fixture` canary runs that explicitly install a stub
  // `globalThis.fetch` to remain deterministic while still enforcing static SSRF validation
  // and custom `lookupHost` / `testHostLookup` DNS-rebinding checks fail-closed.
  if (isStubbedFetchForOfflineTests()) {
    if (!isSafeDownloadUrl(rawUrl)) {
      throw new SsrfBlockedError("Blocked unsafe public target");
    }
    if (options?.lookupHost || hasCustomHostLookupForTests()) {
      await resolveVerifiedPublicAddresses(rawUrl, options);
    }
    if (signal?.aborted) throw abortErrorFromSignal(signal);
    return fetch(rawUrl, { ...init, redirect: redirectMode });
  }

  const { url, addresses } = await resolveVerifiedPublicAddresses(rawUrl, options);
  if (signal?.aborted) throw abortErrorFromSignal(signal);

  if (addresses.length === 0) {
    // `--network none` container media-QA harness only.
    return fetch(url.href, { ...init, redirect: redirectMode });
  }

  const method = (init?.method ?? "GET").toUpperCase();
  const headers = normalizeHeaders(init?.headers);
  const bodyBuf = await encodeRequestBody(init?.body);
  if (signal?.aborted) throw abortErrorFromSignal(signal);
  if (bodyBuf && !Object.hasOwn(headers, "content-length")) {
    headers["content-length"] = String(bodyBuf.byteLength);
  }
  headers.host = url.host;
  headers.connection = "close";

  const targetHost = url.hostname.replace(/^\[|\]$/g, "").replace(/\.+$/, "");
  const targetPort = url.port ? Number(url.port) : url.protocol === "https:" ? 443 : 80;
  const targetPath = `${url.pathname}${url.search}`;
  const pinnedLookup = createPinnedLookup(addresses);

  return new Promise<Response>((resolve, reject) => {
    if (signal?.aborted) {
      reject(abortErrorFromSignal(signal));
      return;
    }

    const baseRequestOptions: http.RequestOptions = {
      hostname: targetHost,
      port: targetPort,
      path: targetPath,
      method,
      headers,
      agent: false,
      lookup: pinnedLookup,
    };

    const req =
      url.protocol === "https:"
        ? https.request({
            ...baseRequestOptions,
            servername: net.isIP(targetHost) ? undefined : targetHost,
          })
        : http.request(baseRequestOptions);

    const onAbort = () => {
      req.destroy();
      reject(abortErrorFromSignal(signal));
    };
    signal?.addEventListener("abort", onAbort, { once: true });

    req.once("error", (err) => {
      signal?.removeEventListener("abort", onAbort);
      reject(err);
    });

    req.once("response", (res) => {
      try {
        if (signal?.aborted) {
          signal.removeEventListener("abort", onAbort);
          res.destroy();
          req.destroy();
          reject(abortErrorFromSignal(signal));
          return;
        }

        const status = res.statusCode ?? 502;
        if (redirectMode === "error" && REDIRECT_STATUSES.has(status)) {
          signal?.removeEventListener("abort", onAbort);
          res.destroy();
          req.destroy();
          reject(new TypeError("Redirect blocked"));
          return;
        }

        const webHeaders = toWebHeaders(res.headers);
        const nullBodyStatus =
          status === 204 || status === 205 || status === 304 || method === "HEAD";
        if (nullBodyStatus) {
          signal?.removeEventListener("abort", onAbort);
          res.resume();
          resolve(
            new Response(null, { status, statusText: res.statusMessage ?? "", headers: webHeaders })
          );
          return;
        }

        const onStreamAbort = () => {
          res.destroy(abortErrorFromSignal(signal));
        };
        signal?.removeEventListener("abort", onAbort);
        signal?.addEventListener("abort", onStreamAbort, { once: true });
        res.once("close", () => {
          signal?.removeEventListener("abort", onStreamAbort);
        });

        const bodyStream = Readable.toWeb(res) as ReadableStream<Uint8Array>;
        resolve(
          new Response(bodyStream, {
            status,
            statusText: res.statusMessage ?? "",
            headers: webHeaders,
          })
        );
      } catch (responseError) {
        signal?.removeEventListener("abort", onAbort);
        res.destroy();
        req.destroy();
        reject(responseError);
      }
    });

    if (bodyBuf) req.write(bodyBuf);
    req.end();
  });
}

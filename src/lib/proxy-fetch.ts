import * as http from "node:http";
import * as https from "node:https";
import * as net from "node:net";
import { Readable } from "node:stream";
import * as tls from "node:tls";
import { registerRuntimeSecret } from "./logger";

const SUPPORTED_PROXY_PROTOCOLS = new Set(["http:", "https:", "socks5:", "socks5h:"]);
/** HTTP redirect status codes per Fetch spec (excludes 304 Not Modified). */
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

export interface ParsedProxyUrl {
  readonly href: string;
  readonly protocol: string;
  readonly hostname: string;
  readonly port: number;
  readonly username: string;
  readonly password: string;
  readonly hasCredentials: boolean;
}

function defaultPortForProtocol(protocol: string): number {
  if (protocol === "https:") return 443;
  if (protocol === "http:") return 8080;
  return 1080;
}

/**
 * Validate a streaming proxy URL (with or without credentials) and register any secret
 * material for automatic log redaction. Rejects control characters, whitespace, and quotes.
 */
export function parseProxyUrl(raw: string): ParsedProxyUrl {
  const trimmed = raw.trim();
  if (!trimmed || /[\s"'\\\u0000-\u001f\u007f]/.test(trimmed)) {
    throw new Error("Unsupported proxy configuration");
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error("Unsupported proxy configuration");
  }
  if (!SUPPORTED_PROXY_PROTOCOLS.has(parsed.protocol) || !parsed.hostname) {
    throw new Error("Unsupported proxy configuration");
  }
  const port = parsed.port ? Number(parsed.port) : defaultPortForProtocol(parsed.protocol);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error("Unsupported proxy configuration");
  }
  let username = "";
  let password = "";
  try {
    username = parsed.username ? decodeURIComponent(parsed.username) : "";
    password = parsed.password ? decodeURIComponent(parsed.password) : "";
  } catch {
    throw new Error("Unsupported proxy configuration");
  }
  const hasCredentials = Boolean(parsed.username || parsed.password);
  if (hasCredentials) {
    registerRuntimeSecret(trimmed);
    if (parsed.href !== trimmed) registerRuntimeSecret(parsed.href);
    if (password.length >= 4) registerRuntimeSecret(password);
    if (parsed.password.length >= 4 && parsed.password !== password) {
      registerRuntimeSecret(parsed.password);
    }
  }
  return {
    href: trimmed,
    protocol: parsed.protocol,
    hostname: parsed.hostname.replace(/^\[|\]$/g, ""),
    port,
    username,
    password,
    hasCredentials,
  };
}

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
    out[key] = value;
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

/**
 * Keep a persistent error listener attached to a raw or TLS socket during async handshake steps
 * and microtask handoffs so a peer RST/EPIPE can never crash the process as an unhandled `'error'`.
 */
function attachSocketErrorGuard(socket: net.Socket): {
  throwIfFailed: () => void;
  detach: () => void;
} {
  let caught: Error | null = null;
  const onError = (err: Error) => {
    if (!caught) caught = err;
  };
  socket.on("error", onError);
  return {
    throwIfFailed() {
      if (caught) throw caught;
    },
    detach() {
      socket.off("error", onError);
    },
  };
}

function readExactBytes(
  socket: net.Socket,
  count: number,
  signal?: AbortSignal | null
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(abortErrorFromSignal(signal));
      return;
    }
    const chunks: Buffer[] = [];
    let buffered = 0;

    const cleanup = () => {
      socket.off("readable", onReadable);
      socket.off("error", onError);
      socket.off("end", onClose);
      socket.off("close", onClose);
      signal?.removeEventListener("abort", onAbort);
    };
    const onAbort = () => {
      cleanup();
      socket.destroy();
      reject(abortErrorFromSignal(signal));
    };
    const onError = (err: Error) => {
      cleanup();
      reject(err);
    };
    const onClose = () => {
      cleanup();
      reject(new Error("Proxy connection closed unexpectedly"));
    };
    const onReadable = () => {
      while (buffered < count && socket.readableLength > 0) {
        const chunk = socket.read(
          Math.min(count - buffered, socket.readableLength)
        ) as Buffer | null;
        if (chunk === null) break;
        chunks.push(chunk);
        buffered += chunk.length;
      }
      if (buffered >= count) {
        cleanup();
        resolve(Buffer.concat(chunks, buffered));
      } else if (socket.destroyed || socket.readableEnded) {
        cleanup();
        reject(new Error("Proxy connection closed unexpectedly"));
      }
    };

    signal?.addEventListener("abort", onAbort, { once: true });
    socket.on("readable", onReadable);
    socket.once("error", onError);
    socket.once("end", onClose);
    socket.once("close", onClose);
    onReadable();
  });
}

function encodeSocks5TargetAddress(targetHost: string): Buffer {
  const ipVersion = net.isIP(targetHost);
  if (ipVersion === 4) {
    const octets = targetHost.split(".").map((part) => Number(part));
    return Buffer.from([0x01, ...octets]);
  }
  if (ipVersion === 6) {
    // Handle IPv4-mapped IPv6 literals (e.g. `::ffff:192.0.2.128`) before expanding 16-bit groups.
    let normalized = targetHost;
    const v4TailMatch = /^(.*:)(\d+\.\d+\.\d+\.\d+)$/.exec(normalized);
    if (v4TailMatch) {
      const octets = v4TailMatch[2].split(".").map((part) => Number(part));
      const hi = ((octets[0] << 8) | octets[1]).toString(16);
      const lo = ((octets[2] << 8) | octets[3]).toString(16);
      normalized = `${v4TailMatch[1]}${hi}:${lo}`;
    }
    const halves = normalized.split("::");
    const left = halves[0] ? halves[0].split(":").filter(Boolean) : [];
    const right = halves[1] ? halves[1].split(":").filter(Boolean) : [];
    const missing = 8 - left.length - right.length;
    if (missing < 0 || halves.length > 2) {
      throw new Error("Invalid IPv6 proxy target");
    }
    const groups = [...left, ...Array<string>(missing).fill("0"), ...right];
    const out = Buffer.alloc(1 + 16);
    out[0] = 0x04;
    for (let i = 0; i < 8; i++) {
      out.writeUInt16BE(parseInt(groups[i] || "0", 16), 1 + i * 2);
    }
    return out;
  }
  const hostBuf = Buffer.from(targetHost, "utf8");
  if (hostBuf.length === 0 || hostBuf.length > 255) {
    throw new Error("Target hostname exceeds SOCKS5 limit");
  }
  return Buffer.concat([Buffer.from([0x03, hostBuf.length]), hostBuf]);
}

interface GuardedSocket {
  socket: net.Socket;
  guard: ReturnType<typeof attachSocketErrorGuard>;
}

async function openSocks5Tunnel(
  proxy: ParsedProxyUrl,
  targetHost: string,
  targetPort: number,
  signal?: AbortSignal | null
): Promise<GuardedSocket> {
  const targetAddrBuf = encodeSocks5TargetAddress(targetHost);

  const guarded = await new Promise<GuardedSocket>((resolve, reject) => {
    if (signal?.aborted) {
      reject(abortErrorFromSignal(signal));
      return;
    }
    const s = net.connect({ host: proxy.hostname, port: proxy.port });
    const guard = attachSocketErrorGuard(s);
    const cleanup = () => {
      s.off("connect", onConnect);
      s.off("error", onError);
      signal?.removeEventListener("abort", onAbort);
    };
    const onAbort = () => {
      cleanup();
      guard.detach();
      s.destroy();
      reject(abortErrorFromSignal(signal));
    };
    const onError = (err: Error) => {
      cleanup();
      guard.detach();
      s.destroy();
      reject(err);
    };
    const onConnect = () => {
      cleanup();
      resolve({ socket: s, guard });
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    s.once("connect", onConnect);
    s.once("error", onError);
  });

  const { socket, guard } = guarded;
  try {
    guard.throwIfFailed();
    const methods = proxy.hasCredentials ? [0x00, 0x02] : [0x00];
    socket.write(Buffer.from([0x05, methods.length, ...methods]));
    const greeting = await readExactBytes(socket, 2, signal);
    guard.throwIfFailed();
    if (greeting[0] !== 0x05 || greeting[1] === 0xff) {
      throw new Error("SOCKS5 proxy rejected authentication methods");
    }

    if (greeting[1] === 0x02) {
      if (!proxy.hasCredentials) {
        throw new Error("SOCKS5 proxy requires authentication");
      }
      const userBuf = Buffer.from(proxy.username, "utf8");
      const passBuf = Buffer.from(proxy.password, "utf8");
      if (userBuf.length > 255 || passBuf.length > 255) {
        throw new Error("SOCKS5 credentials exceed 255 bytes");
      }
      socket.write(
        Buffer.concat([
          Buffer.from([0x01, userBuf.length]),
          userBuf,
          Buffer.from([passBuf.length]),
          passBuf,
        ])
      );
      const authReply = await readExactBytes(socket, 2, signal);
      guard.throwIfFailed();
      if (authReply[0] !== 0x01 || authReply[1] !== 0x00) {
        throw new Error("SOCKS5 proxy authentication failed");
      }
    } else if (greeting[1] !== 0x00) {
      throw new Error("SOCKS5 proxy selected unsupported authentication method");
    }

    // Use ATYP 0x03 for domain names (remote proxy DNS, zero local DNS leaks) and 0x01/0x04 for IP literals.
    const portBuf = Buffer.alloc(2);
    portBuf.writeUInt16BE(targetPort, 0);
    socket.write(Buffer.concat([Buffer.from([0x05, 0x01, 0x00]), targetAddrBuf, portBuf]));

    const replyHead = await readExactBytes(socket, 4, signal);
    guard.throwIfFailed();
    if (replyHead[0] !== 0x05 || replyHead[1] !== 0x00) {
      throw new Error(`SOCKS5 CONNECT failed (code ${replyHead[1]})`);
    }
    const atyp = replyHead[3];
    if (atyp === 0x01) {
      await readExactBytes(socket, 4 + 2, signal);
    } else if (atyp === 0x04) {
      await readExactBytes(socket, 16 + 2, signal);
    } else if (atyp === 0x03) {
      const lenBuf = await readExactBytes(socket, 1, signal);
      await readExactBytes(socket, lenBuf[0] + 2, signal);
    } else {
      throw new Error("SOCKS5 proxy returned unsupported address type");
    }
    guard.throwIfFailed();
    return guarded;
  } catch (error) {
    socket.destroy();
    guard.detach();
    throw error;
  }
}

async function openHttpConnectTunnel(
  proxy: ParsedProxyUrl,
  targetHost: string,
  targetPort: number,
  signal?: AbortSignal | null
): Promise<GuardedSocket> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(abortErrorFromSignal(signal));
      return;
    }
    const hostPart = net.isIP(targetHost) === 6 ? `[${targetHost}]` : targetHost;
    const authority = `${hostPart}:${targetPort}`;
    const headers: Record<string, string> = { Host: authority };
    if (proxy.hasCredentials) {
      headers["Proxy-Authorization"] =
        `Basic ${Buffer.from(`${proxy.username}:${proxy.password}`).toString("base64")}`;
    }
    const transport = proxy.protocol === "https:" ? https : http;
    const req = transport.request({
      host: proxy.hostname,
      port: proxy.port,
      method: "CONNECT",
      path: authority,
      headers,
      agent: false,
    });

    const cleanup = () => {
      signal?.removeEventListener("abort", onAbort);
    };
    const onAbort = () => {
      cleanup();
      req.destroy();
      reject(abortErrorFromSignal(signal));
    };
    signal?.addEventListener("abort", onAbort, { once: true });

    req.once("connect", (res, socket, head) => {
      cleanup();
      const guard = attachSocketErrorGuard(socket);
      if (res.statusCode !== 200) {
        socket.destroy();
        guard.detach();
        reject(new Error(`HTTP proxy CONNECT failed with status ${res.statusCode ?? 0}`));
        return;
      }
      if (head && head.length > 0) socket.unshift(head);
      resolve({ socket, guard });
    });
    req.once("error", (err) => {
      cleanup();
      reject(err);
    });
    req.end();
  });
}

async function upgradeSocketToTls(
  raw: GuardedSocket,
  servername: string,
  signal?: AbortSignal | null
): Promise<GuardedSocket> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      raw.socket.destroy();
      raw.guard.detach();
      reject(abortErrorFromSignal(signal));
      return;
    }
    try {
      raw.guard.throwIfFailed();
    } catch (err) {
      raw.socket.destroy();
      raw.guard.detach();
      reject(err);
      return;
    }
    const tlsSocket = tls.connect({
      socket: raw.socket,
      host: servername,
      servername: net.isIP(servername) ? undefined : servername,
    });
    const tlsGuard = attachSocketErrorGuard(tlsSocket);
    raw.guard.detach();

    const cleanup = () => {
      tlsSocket.off("secureConnect", onSecure);
      tlsSocket.off("error", onError);
      signal?.removeEventListener("abort", onAbort);
    };
    const onAbort = () => {
      cleanup();
      tlsSocket.destroy();
      tlsGuard.detach();
      reject(abortErrorFromSignal(signal));
    };
    const onError = (err: Error) => {
      cleanup();
      tlsSocket.destroy();
      tlsGuard.detach();
      reject(err);
    };
    const onSecure = () => {
      cleanup();
      resolve({ socket: tlsSocket, guard: tlsGuard });
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    tlsSocket.once("secureConnect", onSecure);
    tlsSocket.once("error", onError);
  });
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
  throw new Error("Unsupported proxied request body type");
}

/**
 * Perform a streaming HTTP/HTTPS request through an HTTP, HTTPS, or SOCKS5/SOCKS5h proxy
 * using pure Node.js built-ins (zero external packages). Never auto-follows redirects.
 */
export async function proxiedFetch(
  targetUrl: string,
  init: RequestInit | undefined,
  proxyUrl: string
): Promise<Response> {
  const signal = init?.signal ?? null;
  if (signal?.aborted) throw abortErrorFromSignal(signal);

  const target = new URL(targetUrl);
  if (target.protocol !== "http:" && target.protocol !== "https:") {
    throw new Error("Proxied fetch supports HTTP(S) targets only");
  }
  const proxy = parseProxyUrl(proxyUrl);
  const method = (init?.method ?? "GET").toUpperCase();
  const redirectMode = init?.redirect ?? "manual";
  const headers = normalizeHeaders(init?.headers);
  const bodyBuf = await encodeRequestBody(init?.body);
  if (signal?.aborted) throw abortErrorFromSignal(signal);
  if (bodyBuf && !Object.keys(headers).some((k) => k.toLowerCase() === "content-length")) {
    headers["content-length"] = String(bodyBuf.byteLength);
  }

  const targetHost = target.hostname.replace(/^\[|\]$/g, "");
  const targetPort = target.port ? Number(target.port) : target.protocol === "https:" ? 443 : 80;
  const targetPath = `${target.pathname}${target.search}`;

  let guardedTunnel: GuardedSocket | undefined;
  let req: http.ClientRequest;

  try {
    if (proxy.protocol === "socks5:" || proxy.protocol === "socks5h:") {
      const rawTunnel = await openSocks5Tunnel(proxy, targetHost, targetPort, signal);
      guardedTunnel =
        target.protocol === "https:"
          ? await upgradeSocketToTls(rawTunnel, targetHost, signal)
          : rawTunnel;
      guardedTunnel.guard.throwIfFailed();
      if (signal?.aborted) throw abortErrorFromSignal(signal);
      // Use `http.request` directly over the already-connected (and TLS-upgraded when https:)
      // tunnel socket, omitting `agent: false` so Node calls `createConnection` with zero DNS.
      req = http.request({
        path: targetPath,
        method,
        headers: { host: target.host, ...headers, connection: "close" },
        createConnection: () => guardedTunnel!.socket,
      });
      guardedTunnel.guard.detach();
    } else if (target.protocol === "https:") {
      const rawTunnel = await openHttpConnectTunnel(proxy, targetHost, targetPort, signal);
      guardedTunnel = await upgradeSocketToTls(rawTunnel, targetHost, signal);
      guardedTunnel.guard.throwIfFailed();
      if (signal?.aborted) throw abortErrorFromSignal(signal);
      req = http.request({
        path: targetPath,
        method,
        headers: { host: target.host, ...headers, connection: "close" },
        createConnection: () => guardedTunnel!.socket,
      });
      guardedTunnel.guard.detach();
    } else {
      const proxyHeaders: Record<string, string> = {
        host: target.host,
        ...headers,
        connection: "close",
      };
      if (proxy.hasCredentials) {
        proxyHeaders["proxy-authorization"] =
          `Basic ${Buffer.from(`${proxy.username}:${proxy.password}`).toString("base64")}`;
      }
      const transport = proxy.protocol === "https:" ? https : http;
      req = transport.request({
        host: proxy.hostname,
        port: proxy.port,
        path: `${target.origin}${target.pathname}${target.search}`,
        method,
        headers: proxyHeaders,
        agent: false,
      });
    }
  } catch (error) {
    guardedTunnel?.socket.destroy();
    guardedTunnel?.guard.detach();
    throw error;
  }

  const tunnelSocket = guardedTunnel?.socket;
  return new Promise<Response>((resolve, reject) => {
    if (signal?.aborted) {
      req.destroy();
      tunnelSocket?.destroy();
      reject(abortErrorFromSignal(signal));
      return;
    }

    const onAbort = () => {
      req.destroy();
      tunnelSocket?.destroy();
      reject(abortErrorFromSignal(signal));
    };
    signal?.addEventListener("abort", onAbort, { once: true });

    req.once("error", (err) => {
      signal?.removeEventListener("abort", onAbort);
      tunnelSocket?.destroy();
      reject(err);
    });

    req.once("response", (res) => {
      if (signal?.aborted) {
        signal.removeEventListener("abort", onAbort);
        res.destroy();
        req.destroy();
        tunnelSocket?.destroy();
        reject(abortErrorFromSignal(signal));
        return;
      }
      const status = res.statusCode ?? 502;
      if (redirectMode === "error" && REDIRECT_STATUSES.has(status)) {
        signal?.removeEventListener("abort", onAbort);
        res.destroy();
        req.destroy();
        tunnelSocket?.destroy();
        reject(new TypeError("Redirect blocked"));
        return;
      }

      const webHeaders = toWebHeaders(res.headers);
      const nullBodyStatus =
        status === 204 || status === 205 || status === 304 || method === "HEAD";
      if (nullBodyStatus) {
        signal?.removeEventListener("abort", onAbort);
        res.once("close", () => {
          tunnelSocket?.destroy();
        });
        res.resume();
        resolve(
          new Response(null, { status, statusText: res.statusMessage ?? "", headers: webHeaders })
        );
        return;
      }

      const onStreamAbort = () => {
        res.destroy(abortErrorFromSignal(signal));
        tunnelSocket?.destroy();
      };
      signal?.removeEventListener("abort", onAbort);
      signal?.addEventListener("abort", onStreamAbort, { once: true });
      res.once("close", () => {
        signal?.removeEventListener("abort", onStreamAbort);
        tunnelSocket?.destroy();
      });

      const bodyStream = Readable.toWeb(res) as ReadableStream<Uint8Array>;
      resolve(
        new Response(bodyStream, {
          status,
          statusText: res.statusMessage ?? "",
          headers: webHeaders,
        })
      );
    });

    if (bodyBuf) req.write(bodyBuf);
    req.end();
  });
}

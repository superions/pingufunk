import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiClientError, apiFetch, apiFetchResponse } from "./api-client";

describe("api-client (apiFetch & apiFetchResponse) (E4.5)", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("sets cache: no-store, serializes JSON objects, and forwards response headers via apiFetchResponse", async () => {
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      expect(init?.cache).toBe("no-store");
      expect(new Headers(init?.headers).get("content-type")).toBe("application/json");
      expect(init?.body).toBe(JSON.stringify({ hello: "world" }));
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: {
          "Content-Type": "application/json",
          "X-Pingufunk-Api-Key-Status": "present",
        },
      });
    });
    vi.stubGlobal("fetch", fetchMock);

    const res = await apiFetchResponse<{ ok: boolean }>("/api/settings", {
      method: "POST",
      body: { hello: "world" },
    });
    expect(res.status).toBe(200);
    expect(res.data).toEqual({ ok: true });
    expect(res.headers.get("X-Pingufunk-Api-Key-Status")).toBe("present");
  });

  it("throws ApiClientError with extracted JSON message or HTTP fallback on non-JSON error responses", async () => {
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValueOnce(
          new Response(JSON.stringify({ error: "Ungültige Eingabe", detail: "x" }), {
            status: 400,
            headers: { "Content-Type": "application/json" },
          })
        )
        .mockResolvedValueOnce(new Response("<html>502 Bad Gateway</html>", { status: 502 }))
    );

    await expect(apiFetch("/api/test")).rejects.toMatchObject({
      name: "ApiClientError",
      status: 400,
      message: "Ungültige Eingabe",
      payload: { error: "Ungültige Eingabe", detail: "x" },
    });

    let err502: unknown;
    try {
      await apiFetch("/api/test");
    } catch (error) {
      err502 = error;
    }
    expect(err502).toBeInstanceOf(ApiClientError);
    expect(err502).toMatchObject({ status: 502, message: "HTTP 502", payload: null });
  });

  it("forwards caller AbortSignal and aborts stalled requests on timeoutMs", async () => {
    const fetchMock = vi.fn(
      (_input: RequestInfo | URL, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          const signal = init?.signal;
          if (signal?.aborted) {
            reject(signal.reason ?? new Error("Aborted"));
            return;
          }
          signal?.addEventListener("abort", () => reject(signal.reason ?? new Error("Aborted")), {
            once: true,
          });
        })
    );
    vi.stubGlobal("fetch", fetchMock);

    // Caller abort propagates immediately
    const controller = new AbortController();
    const pendingCaller = apiFetch("/api/slow", { signal: controller.signal, timeoutMs: 5_000 });
    controller.abort(new DOMException("User cancelled", "AbortError"));
    await expect(pendingCaller).rejects.toThrow();

    // Timeout aborts automatically
    await expect(apiFetch("/api/hang", { timeoutMs: 25 })).rejects.toThrow();
  });

  it("rejects malformed JSON on HTTP 200 and handles HTTP 204 without throwing", async () => {
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValueOnce(new Response("<html>proxy login</html>", { status: 200 }))
        .mockResolvedValueOnce(new Response(null, { status: 204 }))
    );

    await expect(apiFetch("/api/system")).rejects.toMatchObject({
      name: "ApiClientError",
      status: 200,
      payload: null,
    });

    const empty = await apiFetchResponse<void>("/api/empty");
    expect(empty.status).toBe(204);
    expect(empty.data).toBeUndefined();
  });

  it("redirects protected API 401s to /login while skipping /api/auth/* routes", async () => {
    const assign = vi.fn();
    vi.stubGlobal("window", {
      location: { pathname: "/settings", search: "?tab=system", assign },
    });
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValueOnce(
          new Response(JSON.stringify({ error: "Auth required" }), { status: 401 })
        )
        .mockResolvedValueOnce(
          new Response(JSON.stringify({ error: "Bad password" }), { status: 401 })
        )
    );

    await expect(apiFetch("/api/auth/login", { method: "POST" })).rejects.toMatchObject({
      status: 401,
    });
    expect(assign).not.toHaveBeenCalled();

    await expect(apiFetch("/api/settings")).rejects.toMatchObject({ status: 401 });
    expect(assign).toHaveBeenCalledWith("/login?next=%2Fsettings%3Ftab%3Dsystem");
  });
});

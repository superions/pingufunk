import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ENQUEUE_KEY_HEADER } from "./enqueue-key";
import { enqueueUiNzb, UiEnqueueError } from "./ui-enqueue";

const FINGERPRINT = "a".repeat(64);
const REQUEST = {
  nzb: "<nzb></nzb>",
  fingerprint: FINGERPRINT,
  category: "sonarr",
};

function makeStorage(): Storage {
  const map = new Map<string, string>();
  return {
    get length() {
      return map.size;
    },
    clear: () => map.clear(),
    getItem: (key) => map.get(key) ?? null,
    key: (idx) => [...map.keys()][idx] ?? null,
    removeItem: (key) => {
      map.delete(key);
    },
    setItem: (key, value) => {
      map.set(key, value);
    },
  };
}

describe("enqueueUiNzb deterministic vs uncertain error semantics (P3.1 + R6.3)", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("clears idempotency key and sets uncertain=false on deterministic 400/401/403/503 rejections while retaining key & uncertain=true on 409/502", async () => {
    const storage = makeStorage();
    const assignSpy = vi.fn();
    Object.defineProperty(window, "location", {
      configurable: true,
      value: {
        pathname: "/search",
        search: "?q=tatort",
        assign: assignSpy,
      },
    });

    const sentKeys: string[] = [];
    const fetchMock = vi
      .fn<typeof globalThis.fetch>()
      .mockImplementationOnce(async (_url, init) => {
        sentKeys.push(new Headers(init?.headers).get(ENQUEUE_KEY_HEADER) ?? "");
        return new Response(JSON.stringify({ error: "Authentication required" }), { status: 401 });
      })
      .mockImplementationOnce(async (_url, init) => {
        sentKeys.push(new Headers(init?.headers).get(ENQUEUE_KEY_HEADER) ?? "");
        return new Response(JSON.stringify({ error: "CSRF blocked" }), { status: 403 });
      })
      .mockImplementationOnce(async (_url, init) => {
        sentKeys.push(new Headers(init?.headers).get(ENQUEUE_KEY_HEADER) ?? "");
        return new Response(JSON.stringify({ error: "Maintenance" }), { status: 503 });
      })
      .mockImplementationOnce(async (_url, init) => {
        sentKeys.push(new Headers(init?.headers).get(ENQUEUE_KEY_HEADER) ?? "");
        return new Response(JSON.stringify({ error: "Bad gateway" }), { status: 502 });
      })
      .mockImplementationOnce(async (_url, init) => {
        sentKeys.push(new Headers(init?.headers).get(ENQUEUE_KEY_HEADER) ?? "");
        return new Response(JSON.stringify({ error: "Conflict" }), { status: 409 });
      })
      .mockImplementationOnce(async (_url, init) => {
        sentKeys.push(new Headers(init?.headers).get(ENQUEUE_KEY_HEADER) ?? "");
        return new Response(JSON.stringify({ status: true, nzo_ids: ["job-ok-1"] }), {
          status: 200,
        });
      });
    vi.stubGlobal("fetch", fetchMock);

    // 401 redirects, clears key, uncertain === false
    await expect(enqueueUiNzb(REQUEST, false, storage)).rejects.toMatchObject({
      uncertain: false,
    });
    expect(assignSpy).toHaveBeenCalledWith("/login?next=%2Fsearch%3Fq%3Dtatort");
    expect(storage.getItem("pingufunk.enqueue.v1")).toBe("{}");

    // 403 clears key, uncertain === false
    await expect(enqueueUiNzb(REQUEST, false, storage)).rejects.toMatchObject({
      uncertain: false,
      message: expect.stringMatching(/CSRF/),
    });
    expect(storage.getItem("pingufunk.enqueue.v1")).toBe("{}");

    // 503 maintenance clears key, uncertain === false
    await expect(enqueueUiNzb(REQUEST, false, storage)).rejects.toMatchObject({
      uncertain: false,
      message: expect.stringMatching(/Wartungsmodus aktiv/),
    });
    expect(storage.getItem("pingufunk.enqueue.v1")).toBe("{}");

    // 502 preserves key, uncertain === true
    await expect(enqueueUiNzb(REQUEST, false, storage)).rejects.toMatchObject({
      uncertain: true,
    });
    const keyAfter502 = sentKeys[3];

    // 409 reuses exact same key from 502 and keeps uncertain === true
    await expect(enqueueUiNzb(REQUEST, false, storage)).rejects.toMatchObject({
      uncertain: true,
      message: expect.stringMatching(/Auftragsschlüssel-Konflikt/),
    });
    expect(sentKeys[4]).toBe(keyAfter502);

    // Subsequent confirmed enqueue reuses the preserved key and clears storage on success
    const id = await enqueueUiNzb(REQUEST, false, storage);
    expect(id).toBe("job-ok-1");
    expect(sentKeys[5]).toBe(keyAfter502);
    expect(storage.getItem("pingufunk.enqueue.v1")).toBe("{}");
    expect(new UiEnqueueError("test").uncertain).toBe(true);
  });
});

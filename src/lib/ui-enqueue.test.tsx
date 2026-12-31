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

describe("enqueueUiNzb via apiFetch (P3.1)", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("triggers unified 401 login redirect via apiFetch and preserves idempotency key + 409/503 messages", async () => {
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
        return new Response(JSON.stringify({ error: "Conflict" }), { status: 409 });
      })
      .mockImplementationOnce(async (_url, init) => {
        sentKeys.push(new Headers(init?.headers).get(ENQUEUE_KEY_HEADER) ?? "");
        return new Response(JSON.stringify({ error: "Maintenance" }), { status: 503 });
      })
      .mockImplementationOnce(async (_url, init) => {
        sentKeys.push(new Headers(init?.headers).get(ENQUEUE_KEY_HEADER) ?? "");
        return new Response(JSON.stringify({ status: true, nzo_ids: ["job-ok-1"] }), {
          status: 200,
        });
      });
    vi.stubGlobal("fetch", fetchMock);

    // 401 redirects to /login?next=... and retains the same idempotency key.
    await expect(enqueueUiNzb(REQUEST, false, storage)).rejects.toThrow(UiEnqueueError);
    expect(assignSpy).toHaveBeenCalledWith("/login?next=%2Fsearch%3Fq%3Dtatort");

    // 409 preserves exact conflict message and reuses the same key.
    await expect(enqueueUiNzb(REQUEST, false, storage)).rejects.toThrow(
      /Auftragsschlüssel-Konflikt/
    );

    // 503 preserves exact maintenance-mode message and reuses the same key.
    await expect(enqueueUiNzb(REQUEST, false, storage)).rejects.toThrow(/Wartungsmodus aktiv/);

    // Subsequent confirmed enqueue succeeds with the same key and clears it from storage.
    const id = await enqueueUiNzb(REQUEST, false, storage);
    expect(id).toBe("job-ok-1");
    expect(sentKeys).toHaveLength(4);
    expect(new Set(sentKeys).size).toBe(1);
    expect(storage.getItem("pingufunk.enqueue.v1")).toBe("{}");
  });
});

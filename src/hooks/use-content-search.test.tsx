import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, renderHook } from "@testing-library/react";

const { apiFetchMock } = vi.hoisted(() => ({
  apiFetchMock: vi.fn(),
}));

vi.mock("@/lib/api-client", async () => {
  const actual = await vi.importActual<typeof import("@/lib/api-client")>("@/lib/api-client");
  return {
    ...actual,
    apiFetch: apiFetchMock,
  };
});

import { ApiClientError } from "@/lib/api-client";
import { useContentSearch } from "./use-content-search";
import { testProviderConnection } from "@/app/setup/setup-validation-step";

describe("useContentSearch & testProviderConnection error transparency (P3.2)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    cleanup();
  });

  it("surfaces real ApiClientError.message on search failure", async () => {
    apiFetchMock.mockRejectedValueOnce(
      new ApiClientError({
        status: 503,
        message: "Lokaler Katalog wird initialisiert.",
        headers: new Headers(),
      })
    );

    const { result } = renderHook(() => useContentSearch("all"));
    await act(async () => {
      await result.current.search("Tatort");
    });

    expect(result.current.error).toBe("Lokaler Katalog wird initialisiert.");
    expect(result.current.isSearching).toBe(false);
  });

  it("falls back to safe German message when search fails due to non-API network error", async () => {
    apiFetchMock.mockRejectedValueOnce(new TypeError("Failed to fetch"));

    const { result } = renderHook(() => useContentSearch("all"));
    await act(async () => {
      await result.current.search("Tatort");
    });

    expect(result.current.error).toBe("Die Suche ist fehlgeschlagen. Bitte erneut versuchen.");
  });

  it("surfaces real ApiClientError.message in Setup testProviderConnection", async () => {
    apiFetchMock.mockRejectedValueOnce(
      new ApiClientError({
        status: 503,
        message: "TVDB-API derzeit nicht erreichbar.",
        headers: new Headers(),
      })
    );

    const result = await testProviderConnection("tvdb", true);
    expect(result).toEqual({
      state: "error",
      detail: "TVDB-API derzeit nicht erreichbar.",
    });
  });
});

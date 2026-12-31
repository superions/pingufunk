import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render, renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";

const { pathnameState, apiFetchMock, apiFetchResponseMock } = vi.hoisted(() => ({
  pathnameState: { value: "/settings" },
  apiFetchMock: vi.fn(),
  apiFetchResponseMock: vi.fn(),
}));

vi.mock("next/navigation", () => ({
  usePathname: () => pathnameState.value,
}));

vi.mock("@/lib/api-client", async () => {
  const actual = await vi.importActual<typeof import("@/lib/api-client")>("@/lib/api-client");
  return {
    ...actual,
    apiFetch: apiFetchMock,
    apiFetchResponse: apiFetchResponseMock,
  };
});

import { ApiClientError } from "@/lib/api-client";
import { Sidebar } from "@/components/layout/sidebar";
import { SettingsProvider, useSettings } from "./settings-context";

const wrapper = ({ children }: { children: ReactNode }) => (
  <SettingsProvider>{children}</SettingsProvider>
);

function makeSettingsResponse(overrides: Record<string, string> = {}) {
  return {
    data: {
      "download.path": "/downloads",
      "download.quality": "all",
      "download.parallel.mp4": "4",
      "download.parallel.hls": "1",
      "download.parallel.youtube": "1",
      "system.setupComplete": "true",
      ...overrides,
    },
    status: 200,
    headers: new Headers({
      "X-Pingufunk-Invalid-Settings": "download.path,unknown.ignored",
      "X-Pingufunk-Arr-Credentials": "sonarr=present,radarr=missing",
      "X-Pingufunk-Api-Key-Status": "present",
      "X-Pingufunk-Ui-Auth-Status": "missing",
      "X-Pingufunk-Webhook-Status": "invalid",
      "X-Pingufunk-Secret-Statuses":
        "PINGUFUNK_TMDB_READ_TOKEN=invalid,PINGUFUNK_FORWARD_AUTH_SECRET=present",
    }),
  };
}

describe("SettingsProvider / useSettings", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    pathnameState.value = "/settings";
  });

  afterEach(() => {
    cleanup();
  });

  it("parses all 5 X-Pingufunk-* response headers and exposes credential/invalid status", async () => {
    apiFetchResponseMock.mockResolvedValueOnce(makeSettingsResponse());

    const { result } = renderHook(() => useSettings(), { wrapper });
    await waitFor(() => expect(result.current.isLoading).toBe(false));

    expect(apiFetchResponseMock).toHaveBeenCalledWith("/api/settings");
    expect(result.current.settings?.["download.path"]).toBe("/downloads");
    expect(result.current.invalidKeys).toEqual(["download.path"]);
    expect(result.current.arrCredentials).toEqual({ sonarr: "present", radarr: "missing" });
    expect(result.current.pingufunkApiKeyStatus).toBe("present");
    expect(result.current.uiAuthStatus).toBe("missing");
    expect(result.current.forwardAuthStatus).toBe("present");
    expect(result.current.webhookStatus).toBe("invalid");
    expect(result.current.secretStatuses.PINGUFUNK_TMDB_READ_TOKEN).toBe("invalid");
  });

  it("skips fetching /api/settings on /login and settles isLoading=false", async () => {
    pathnameState.value = "/login";

    const { result } = renderHook(() => useSettings(), { wrapper });
    await waitFor(() => expect(result.current.isLoading).toBe(false));

    expect(apiFetchResponseMock).not.toHaveBeenCalled();
    expect(result.current.settings).toBeNull();
  });

  it("does not refetch /api/settings across authenticated route changes, but refetches after leaving /login", async () => {
    pathnameState.value = "/";
    apiFetchResponseMock
      .mockResolvedValueOnce(makeSettingsResponse())
      .mockResolvedValueOnce(makeSettingsResponse({ "download.path": "/after-login" }));

    const { result, rerender } = renderHook(() => useSettings(), { wrapper });
    await waitFor(() => expect(result.current.isLoading).toBe(false));
    expect(apiFetchResponseMock).toHaveBeenCalledTimes(1);

    // Navigating across authenticated pages must not re-trigger GET /api/settings.
    pathnameState.value = "/downloads";
    rerender();
    pathnameState.value = "/settings";
    rerender();
    await Promise.resolve();
    expect(apiFetchResponseMock).toHaveBeenCalledTimes(1);

    // Entering /login resets the session flag; returning fetches once.
    pathnameState.value = "/login";
    rerender();
    pathnameState.value = "/";
    rerender();
    await waitFor(() => {
      expect(apiFetchResponseMock).toHaveBeenCalledTimes(2);
      expect(result.current.settings?.["download.path"]).toBe("/after-login");
    });
  });

  it("does not refetch /api/auth/session in Sidebar across authenticated route changes", async () => {
    pathnameState.value = "/";
    apiFetchMock.mockResolvedValue({ enabled: true, authenticated: true });

    const { rerender } = render(<Sidebar />);
    await waitFor(() => expect(apiFetchMock).toHaveBeenCalledTimes(1));
    expect(apiFetchMock).toHaveBeenCalledWith("/api/auth/session");

    pathnameState.value = "/downloads";
    rerender(<Sidebar />);
    pathnameState.value = "/settings";
    rerender(<Sidebar />);
    await Promise.resolve();
    expect(apiFetchMock).toHaveBeenCalledTimes(1);

    // Leaving /login triggers a fresh check once.
    pathnameState.value = "/login";
    rerender(<Sidebar />);
    pathnameState.value = "/";
    rerender(<Sidebar />);
    await waitFor(() => expect(apiFetchMock).toHaveBeenCalledTimes(2));
  });

  it("serializes overlapping writes via SettingsResponseOrder and surfaces ApiClientError messages with confirmation prefix", async () => {
    apiFetchResponseMock.mockResolvedValueOnce(makeSettingsResponse());
    const { result } = renderHook(() => useSettings(), { wrapper });
    await waitFor(() => expect(result.current.isLoading).toBe(false));

    const callOrder: string[] = [];
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });

    apiFetchMock
      .mockImplementationOnce(async (_url: string, opts: { body: Record<string, string> }) => {
        callOrder.push(`start:${opts.body["download.path"]}`);
        await firstGate;
        callOrder.push(`end:${opts.body["download.path"]}`);
        return { success: true, updated: 1, settings: { "download.path": "/first" } };
      })
      .mockImplementationOnce(async (_url: string, opts: { body: Record<string, string> }) => {
        callOrder.push(`start:${opts.body["download.path"]}`);
        return { success: true, updated: 1, settings: { "download.path": "/second" } };
      })
      .mockRejectedValueOnce(
        new ApiClientError({
          status: 503,
          message: "Wartungsmodus aktiv: Schreibzugriffe sind gesperrt.",
          headers: new Headers(),
        })
      )
      .mockResolvedValueOnce({
        success: true,
        updated: 1,
        settings: { "download.path": "/recovered" },
      });

    let p1!: Promise<void>;
    let p2!: Promise<void>;
    act(() => {
      p1 = result.current.updateSetting("download.path", "/first");
      p2 = result.current.updateSetting("download.path", "/second");
    });

    await waitFor(() => expect(callOrder).toEqual(["start:/first"]));
    releaseFirst();
    await act(async () => {
      await Promise.all([p1, p2]);
    });

    expect(callOrder).toEqual(["start:/first", "end:/first", "start:/second"]);
    expect(result.current.settings?.["download.path"]).toBe("/second");
    expect(result.current.invalidKeys).toEqual([]);

    // Failed write rejects with both the safety prefix and the real server error message.
    await act(async () => {
      await expect(result.current.updateSetting("download.path", "/boom")).rejects.toThrow(
        /Speichern nicht bestätigt.*Wartungsmodus aktiv/
      );
    });
    expect(result.current.error).toContain("Speichern nicht bestätigt");
    expect(result.current.error).toContain("Wartungsmodus aktiv");

    await act(async () => {
      await result.current.updateSetting("download.path", "/recovered");
    });
    expect(result.current.error).toBeNull();
    expect(result.current.settings?.["download.path"]).toBe("/recovered");
  });

  it("serializes resetSetting(key) via DELETE /api/settings?key=… through SettingsResponseOrder and restores product default (R6.6)", async () => {
    apiFetchResponseMock.mockResolvedValueOnce(
      makeSettingsResponse({ "cache.ttl.metadata": "1200" })
    );
    const { result } = renderHook(() => useSettings(), { wrapper });
    await waitFor(() => expect(result.current.isLoading).toBe(false));

    const order: string[] = [];
    let releasePost!: () => void;
    const postGate = new Promise<void>((resolve) => {
      releasePost = resolve;
    });

    apiFetchMock
      .mockImplementationOnce(async () => {
        order.push("post:start");
        await postGate;
        order.push("post:end");
        return { success: true, updated: 1, settings: { "cache.ttl.metadata": "3600" } };
      })
      .mockImplementationOnce(async (url: string, opts: { method?: string }) => {
        order.push(`${opts.method}:${url}`);
        return { success: true, key: "cache.ttl.metadata" };
      });

    let pPost!: Promise<void>;
    let pReset!: Promise<void>;
    act(() => {
      pPost = result.current.updateSetting("cache.ttl.metadata", "3600");
      pReset = result.current.resetSetting("cache.ttl.metadata");
    });

    await waitFor(() => expect(order).toEqual(["post:start"]));
    releasePost();
    await act(async () => {
      await Promise.all([pPost, pReset]);
    });

    expect(order).toEqual([
      "post:start",
      "post:end",
      "DELETE:/api/settings?key=cache.ttl.metadata",
    ]);
    expect(result.current.settings?.["cache.ttl.metadata"]).toBe("86400");
  });
});

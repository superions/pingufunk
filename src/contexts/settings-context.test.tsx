import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";

const { pathnameState, apiFetchMock, apiFetchResponseMock } = vi.hoisted(() => ({
  pathnameState: { value: "/settings" },
  apiFetchMock: vi.fn(),
  apiFetchResponseMock: vi.fn(),
}));

vi.mock("next/navigation", () => ({
  usePathname: () => pathnameState.value,
}));

vi.mock("@/lib/api-client", () => ({
  apiFetch: apiFetchMock,
  apiFetchResponse: apiFetchResponseMock,
}));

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
    expect(result.current.webhookStatus).toBe("invalid");
  });

  it("skips fetching /api/settings on /login and settles isLoading=false", async () => {
    pathnameState.value = "/login";

    const { result } = renderHook(() => useSettings(), { wrapper });
    await waitFor(() => expect(result.current.isLoading).toBe(false));

    expect(apiFetchResponseMock).not.toHaveBeenCalled();
    expect(result.current.settings).toBeNull();
  });

  it("serializes overlapping writes via SettingsResponseOrder and propagates failures without poisoning queue", async () => {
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
      .mockRejectedValueOnce(new Error("HTTP 503"))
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

    // Failed write rejects and sets error, then subsequent write still succeeds
    await act(async () => {
      await expect(result.current.updateSetting("download.path", "/boom")).rejects.toThrow(
        "Speichern nicht bestätigt"
      );
    });
    expect(result.current.error).toContain("Speichern nicht bestätigt");

    await act(async () => {
      await result.current.updateSetting("download.path", "/recovered");
    });
    expect(result.current.error).toBeNull();
    expect(result.current.settings?.["download.path"]).toBe("/recovered");
  });
});

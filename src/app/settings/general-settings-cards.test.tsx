import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { DEFAULT_PRODUCT_SETTINGS, type WritableSettingKey } from "@/lib/settings-schema";
import { useSettingsForm } from "@/hooks/use-settings-form";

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

vi.mock("@/contexts/settings-context", () => ({
  useSettings: () => ({
    settings: null,
    arrCredentials: { sonarr: "unknown", radarr: "unknown" },
    pingufunkApiKeyStatus: "unknown",
    uiAuthStatus: "unknown",
    webhookStatus: "unknown",
    refreshSettings: vi.fn(async () => undefined),
  }),
}));

import { ApiClientError } from "@/lib/api-client";
import { GeneralSettingsCards } from "./general-settings-cards";
import { SystemInfoCard } from "./system-info-card";

type SettingsMap = Record<WritableSettingKey, string> & {
  "download.proxyUrl"?: string;
};

describe("GeneralSettingsCards & SystemInfoCard backend wiring (P3.4)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    cleanup();
  });

  it("saves provider.srf.enabled toggle and tests configured streaming proxy via POST /api/proxy-test", async () => {
    const updateSettings = vi.fn(async () => undefined);
    apiFetchMock.mockResolvedValueOnce({ success: true });

    function Harness() {
      const settings: SettingsMap = {
        ...DEFAULT_PRODUCT_SETTINGS,
        "provider.srf.enabled": "false",
        "download.proxyUrl": "••••••••",
      };
      const form = useSettingsForm({ settings, updateSettings });
      return <GeneralSettingsCards form={form} settings={settings} webhookStatus="missing" />;
    }

    render(<Harness />);

    const srfToggle = screen.getByRole("checkbox", {
      name: /SRF-Suche aktivieren/i,
    }) as HTMLInputElement;
    expect(srfToggle.checked).toBe(false);
    fireEvent.click(srfToggle);
    expect(srfToggle.checked).toBe(true);

    const saveButtons = screen.getAllByRole("button", { name: /^Speichern$/i });
    fireEvent.click(saveButtons[saveButtons.length - 2]!);
    await waitFor(() => {
      expect(updateSettings).toHaveBeenCalledWith({ "provider.srf.enabled": "true" });
    });

    const proxyButton = screen.getByRole("button", { name: /Proxy testen/i }) as HTMLButtonElement;
    expect(proxyButton.disabled).toBe(false);
    fireEvent.click(proxyButton);
    await waitFor(() => {
      expect(apiFetchMock).toHaveBeenCalledWith("/api/proxy-test", { method: "POST" });
      expect(screen.getByText(/Proxy erreichbar/i)).toBeTruthy();
    });
  });

  it("disables Proxy testen when no streaming proxy is configured and renders database provider in SystemInfoCard", () => {
    function Harness() {
      const settings: SettingsMap = {
        ...DEFAULT_PRODUCT_SETTINGS,
        "download.proxyUrl": "",
      };
      const form = useSettingsForm({ settings, updateSettings: vi.fn(async () => undefined) });
      return <GeneralSettingsCards form={form} settings={settings} webhookStatus="missing" />;
    }

    const { unmount } = render(<Harness />);
    expect(
      (screen.getByRole("button", { name: /Proxy testen/i }) as HTMLButtonElement).disabled
    ).toBe(true);
    unmount();

    render(
      <SystemInfoCard
        systemInfo={{
          version: {
            app: "1.0.0",
            node: "v26.10.0",
            ffmpeg: "7.1",
            ffprobe: "7.1",
            ytdlp: "2026.01.01",
          },
          capabilities: {
            ffmpeg: { state: "ok", version: "7.1" },
            ffprobe: { state: "ok", version: "7.1" },
            ytdlp: { state: "ok", version: "2026.01.01" },
          },
          database: {
            provider: "postgresql",
            sizeBytes: 1048576,
            shows: 4,
            episodes: 20,
            configEntries: 12,
            historicalMetadata: true,
          },
          downloads: { completed: 5, inQueue: 1, failed: 0 },
          runtime: {
            liveness: "alive",
            schema: { ready: true, state: "compatible" },
            writesEnabled: true,
            worker: { state: "idle", configuredConcurrency: 6, exclusiveOwnership: "held" },
          },
          uptime: 3600,
        }}
        systemError={null}
        isReadingSystem={false}
        onRefresh={vi.fn()}
      />
    );
    expect(screen.getByText("PostgreSQL")).toBeTruthy();
  });

  it("renders read-only PINGUFUNK_YTDLP_PATH guidance without an editable input and surfaces proxy test failure details", async () => {
    apiFetchMock
      .mockResolvedValueOnce({ success: false, error: "Connection timeout" })
      .mockRejectedValueOnce(
        new ApiClientError({
          status: 500,
          message: "Proxy-Test serverseitig fehlgeschlagen.",
          headers: new Headers(),
        })
      );

    function Harness() {
      const settings: SettingsMap = {
        ...DEFAULT_PRODUCT_SETTINGS,
        "download.proxyUrl": "••••••••",
      };
      const form = useSettingsForm({ settings, updateSettings: vi.fn(async () => undefined) });
      return <GeneralSettingsCards form={form} settings={settings} webhookStatus="missing" />;
    }

    const { container } = render(<Harness />);
    expect(screen.getByText("PINGUFUNK_YTDLP_PATH")).toBeTruthy();
    expect(container.querySelector("input[id*='ytdlp']")).toBeNull();

    const proxyButton = screen.getByRole("button", { name: /Proxy testen/i });
    fireEvent.click(proxyButton);
    await waitFor(() => expect(screen.getByText("Connection timeout")).toBeTruthy());

    fireEvent.click(proxyButton);
    await waitFor(() =>
      expect(screen.getByText("Proxy-Test serverseitig fehlgeschlagen.")).toBeTruthy()
    );
  });

  it("supports per-sender proxy scope selection and badges even when global proxy is unset (R1.2)", async () => {
    apiFetchMock.mockResolvedValueOnce({ success: true, scope: "orf" });

    function Harness() {
      const settings: SettingsMap = {
        ...DEFAULT_PRODUCT_SETTINGS,
        "download.proxyUrl": "",
      };
      const form = useSettingsForm({ settings, updateSettings: vi.fn(async () => undefined) });
      return (
        <GeneralSettingsCards
          form={form}
          settings={settings}
          webhookStatus="missing"
          secretStatuses={{
            PINGUFUNK_STREAMING_PROXY_URL: "missing",
            PINGUFUNK_PROXY_ORF_URL: "present",
          }}
        />
      );
    }

    render(<Harness />);
    expect(screen.getByText("ORF: Konfiguriert")).toBeTruthy();
    const proxyButton = screen.getByRole("button", { name: /Proxy testen/i }) as HTMLButtonElement;
    // Global default scope is disabled when global proxy is missing...
    expect(proxyButton.disabled).toBe(true);

    // ...switching to ORF enables the test button and sends `{ scope: "orf" }`.
    const scopeSelect = screen.getByLabelText(/Proxy-Scope für Verbindungstest/i);
    fireEvent.change(scopeSelect, { target: { value: "orf" } });
    expect(proxyButton.disabled).toBe(false);

    fireEvent.click(proxyButton);
    await waitFor(() => {
      expect(apiFetchMock).toHaveBeenCalledWith("/api/proxy-test", {
        method: "POST",
        body: { scope: "orf" },
      });
      expect(screen.getByText(/Proxy erreichbar/i)).toBeTruthy();
    });
  });
});

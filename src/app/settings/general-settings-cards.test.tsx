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
    invalidCredentials: [],
    arrCredentials: { sonarr: "unknown", radarr: "unknown" },
    pingufunkApiKeyStatus: "unknown",
    uiAuthStatus: "unknown",
    webhookStatus: "unknown",
    refreshSettings: vi.fn(async () => undefined),
  }),
}));

import { ApiClientError } from "@/lib/api-client";
import { ApiKeysCards } from "./api-keys-card";
import { GeneralSettingsCards } from "./general-settings-cards";
import { SystemInfoCard } from "./system-info-card";

type SettingsMap = Record<WritableSettingKey, string> & {
  "download.proxyUrl"?: string;
  "download.proxyUrl.orf"?: string;
  "download.proxyUrl.srf"?: string;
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
      expect(apiFetchMock).toHaveBeenCalledWith("/api/proxy-test", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ scope: "default" }),
      });
      expect(screen.getByText(/Proxy erreichbar/i)).toBeTruthy();
    });
  });

  it("recognizes ORF/SRF-only proxy overrides and flags invalid per-broadcaster proxy configs", async () => {
    apiFetchMock.mockResolvedValue({ success: true });
    const updateSettings = vi.fn(async () => undefined);

    function OrfOnlyHarness() {
      const settings: SettingsMap = {
        ...DEFAULT_PRODUCT_SETTINGS,
        "download.proxyUrl": "",
        "download.proxyUrl.orf": "••••••••",
        "download.proxyUrl.srf": "",
      };
      const form = useSettingsForm({ settings, updateSettings });
      return <GeneralSettingsCards form={form} settings={settings} webhookStatus="missing" />;
    }

    const { unmount } = render(<OrfOnlyHarness />);
    const proxyButton = screen.getByRole("button", { name: /Proxy testen/i }) as HTMLButtonElement;
    expect(proxyButton.disabled).toBe(false);
    fireEvent.click(proxyButton);
    await waitFor(() => {
      expect(apiFetchMock).toHaveBeenCalledWith("/api/proxy-test", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ scope: "orf" }),
      });
    });
    unmount();

    function InvalidSrfHarness() {
      const settings: SettingsMap = {
        ...DEFAULT_PRODUCT_SETTINGS,
        "download.proxyUrl": "",
        "download.proxyUrl.orf": "",
        "download.proxyUrl.srf": "",
      };
      const form = useSettingsForm({ settings, updateSettings });
      return (
        <GeneralSettingsCards
          form={form}
          settings={settings}
          webhookStatus="missing"
          invalidCredentials={["download.proxyUrl.srf"]}
        />
      );
    }

    render(<InvalidSrfHarness />);
    expect(screen.getByText("Fehlkonfiguriert")).toBeTruthy();
    expect(screen.getByRole("alert").textContent).toContain("PINGUFUNK_PROXY_SRF_URL_FILE");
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

  it("renders Fehlkonfiguriert badges and alerts for invalid TVDB, TMDB, SRG-SSR, and Proxy credentials", () => {
    function Harness() {
      const settings: SettingsMap = {
        ...DEFAULT_PRODUCT_SETTINGS,
        "download.proxyUrl": "",
      };
      const form = useSettingsForm({ settings, updateSettings: vi.fn(async () => undefined) });
      return (
        <>
          <GeneralSettingsCards
            form={form}
            settings={settings}
            webhookStatus="missing"
            invalidCredentials={["download.proxyUrl"]}
          />
          <ApiKeysCards
            settings={settings}
            pingufunkApiKeyStatus="missing"
            uiAuthStatus="missing"
            webhookStatus="missing"
            invalidCredentials={["api.tvdb.key", "api.tmdb.key", "api.srgssr.consumerKey"]}
          />
        </>
      );
    }

    render(<Harness />);
    expect(screen.getAllByText("Fehlkonfiguriert")).toHaveLength(4);
    expect(screen.getByText(/alten v3-API-Key/i)).toBeTruthy();
    expect(
      (screen.getByRole("button", { name: /Proxy testen/i }) as HTMLButtonElement).disabled
    ).toBe(true);
  });

  it("saves download.autoRetryOnRestart toggle and renders read-only YouTube cookies status badge and alert (W2.1)", async () => {
    const updateSettings = vi.fn(async () => undefined);

    function Harness({ cookiesStatus }: { cookiesStatus: "present" | "missing" | "invalid" }) {
      const settings: SettingsMap = {
        ...DEFAULT_PRODUCT_SETTINGS,
        "download.autoRetryOnRestart": "false",
      };
      const form = useSettingsForm({ settings, updateSettings });
      return (
        <GeneralSettingsCards
          form={form}
          settings={settings}
          webhookStatus="missing"
          youtubeCookiesStatus={cookiesStatus}
        />
      );
    }

    const { rerender } = render(<Harness cookiesStatus="present" />);
    const retryToggle = screen.getByRole("checkbox", {
      name: /Unterbrochene Downloads nach Neustart automatisch fortsetzen/i,
    }) as HTMLInputElement;
    expect(retryToggle.checked).toBe(false);
    fireEvent.click(retryToggle);
    expect(retryToggle.checked).toBe(true);

    const saveButtons = screen.getAllByRole("button", { name: /^Speichern$/i });
    fireEvent.click(saveButtons[0]!);
    await waitFor(() => {
      expect(updateSettings).toHaveBeenCalledWith({ "download.autoRetryOnRestart": "true" });
    });

    expect(screen.getByText("PINGUFUNK_YTDLP_COOKIES_FILE")).toBeTruthy();
    expect(screen.getByText("Konfiguriert")).toBeTruthy();

    rerender(<Harness cookiesStatus="invalid" />);
    expect(screen.getByText("Fehlkonfiguriert")).toBeTruthy();
    expect(screen.getByRole("alert").textContent).toContain("PINGUFUNK_YTDLP_COOKIES_FILE");
  });
});

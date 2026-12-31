import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  act,
  cleanup,
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor,
} from "@testing-library/react";
import { DEFAULT_PRODUCT_SETTINGS, type WritableSettingKey } from "@/lib/settings-schema";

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
import { useSettingsForm } from "./use-settings-form";
import { NotificationsSettingsCard } from "@/app/settings/notifications-settings-card";
import { SyncStatusCard } from "@/app/settings/sync-status-card";
import { ArrIntegrationCard } from "@/app/settings/arr-integration-card";
import { MatchingCoreCard } from "@/app/settings/matching-core-card";
import { CatalogueSyncCard } from "@/app/settings/matching-settings-cards";
import { SettingsSaveBanner } from "@/app/settings/settings-save-banner";

function makeBaseSettings(
  overrides: Partial<Record<WritableSettingKey, string>> = {}
): Record<WritableSettingKey, string> {
  return {
    ...DEFAULT_PRODUCT_SETTINGS,
    ...overrides,
  };
}

describe("useSettingsForm & Settings UX (P3.2)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    cleanup();
  });

  it("propagates real 503 server error message with confirmation prefix and keeps draft intact", async () => {
    const updateSettings = vi.fn(async () => {
      throw new Error(
        "Speichern nicht bestätigt: Wartungsmodus aktiv; Einstellungen neu laden, bevor du erneut speicherst"
      );
    });
    const settings = makeBaseSettings({ "download.path": "/downloads" });
    const { result } = renderHook(() => useSettingsForm({ settings, updateSettings }));

    act(() => {
      result.current.setFieldValue("download.path", "/srv/media");
    });
    expect(result.current.hasUnsavedChanges(["download.path"])).toBe(true);
    expect(result.current.hasUnsavedChanges(["download.quality"])).toBe(false);

    let ok = true;
    await act(async () => {
      ok = await result.current.handleSave(["download.path"]);
    });
    expect(ok).toBe(false);
    expect(result.current.saveFeedback?.error).toBe(true);
    expect(result.current.saveFeedback?.message).toContain("Speichern nicht bestätigt");
    expect(result.current.saveFeedback?.message).toContain("Wartungsmodus aktiv");
    // Unsaved draft stays available for correction
    expect(result.current.getFieldValue("download.path")).toBe("/srv/media");

    act(() => {
      result.current.dismissSaveFeedback();
    });
    expect(result.current.saveFeedback).toBeNull();
  });

  it("allows clearing notifications.expiringDays via Backspace without snapping back to 3 and shows dirty hint", () => {
    function Harness() {
      const settings = makeBaseSettings({ "notifications.expiringDays": "3" });
      const form = useSettingsForm({
        settings,
        updateSettings: vi.fn(async () => undefined),
      });
      return <NotificationsSettingsCard form={form} webhookStatus="present" />;
    }

    render(<Harness />);
    const input = screen.getByLabelText(/Vorlaufzeit für Ablauf-Warnung/i) as HTMLInputElement;
    expect(input.value).toBe("3");
    expect(screen.queryByText(/Verbindungstest prüft den zuletzt gespeicherten Stand/i)).toBeNull();

    fireEvent.change(input, { target: { value: "" } });
    expect(input.value).toBe("");
    expect(input.getAttribute("aria-invalid")).toBe("true");
    expect(screen.getByText(/Verbindungstest prüft den zuletzt gespeicherten Stand/i)).toBeTruthy();
    const saveButton = screen.getByRole("button", { name: /^Speichern$/i }) as HTMLButtonElement;
    expect(saveButton.disabled).toBe(true);

    fireEvent.change(input, { target: { value: "7" } });
    expect(input.value).toBe("7");
    expect(saveButton.disabled).toBe(false);
  });

  it("allows clearing inventory.syncIntervalMinutes in SyncStatusCard without snapping back to defaultInputValue", async () => {
    apiFetchMock.mockResolvedValueOnce({});
    function Harness() {
      const settings = makeBaseSettings({ "inventory.syncIntervalMinutes": "15" });
      const form = useSettingsForm({
        settings,
        updateSettings: vi.fn(async () => undefined),
      });
      return (
        <SyncStatusCard
          form={form}
          title="Arr-Bestand"
          description="Test"
          endpoint="/api/inventory/sync"
          fallbackError="Fehler"
          renderTiles={() => []}
          settingKey="inventory.syncIntervalMinutes"
          defaultInputValue="15"
          inputId="inventory-sync-interval"
          inputLabel="Sync-Intervall (Minuten)"
          inputMin={1}
          inputMax={1440}
          inputHelp="1–1440 Minuten"
          saveLabel="Intervall speichern"
          syncLabel="Jetzt synchronisieren"
        />
      );
    }

    render(<Harness />);
    await waitFor(() => expect(apiFetchMock).toHaveBeenCalledWith("/api/inventory/sync"));
    const input = screen.getByLabelText(/Sync-Intervall/i) as HTMLInputElement;
    expect(input.value).toBe("15");

    fireEvent.change(input, { target: { value: "" } });
    expect(input.value).toBe("");
    expect(input.getAttribute("aria-invalid")).toBe("true");
    const saveButton = screen.getByRole("button", {
      name: /Intervall speichern/i,
    }) as HTMLButtonElement;
    expect(saveButton.disabled).toBe(true);
  });

  it("shows dirty hint in ArrIntegrationCard and surfaces ApiClientError.message from ConnectionTestButton", async () => {
    apiFetchMock.mockRejectedValueOnce(
      new ApiClientError({
        status: 400,
        message: "Sonarr-URL zeigt auf blockierte Link-Local-Adresse.",
        headers: new Headers(),
      })
    );

    function Harness() {
      const settings = makeBaseSettings({
        "integration.sonarr.enabled": "true",
        "integration.sonarr.url": "http://sonarr.local:8989",
      });
      const form = useSettingsForm({
        settings,
        updateSettings: vi.fn(async () => undefined),
      });
      return <ArrIntegrationCard target="sonarr" form={form} credentialStatus="present" />;
    }

    render(<Harness />);
    expect(screen.queryByText(/Verbindungstest prüft den zuletzt gespeicherten Stand/i)).toBeNull();

    const urlInput = screen.getByLabelText(/Sonarr-Basis-URL/i);
    fireEvent.change(urlInput, { target: { value: "http://sonarr-new.local:8989" } });
    expect(screen.getByText(/Verbindungstest prüft den zuletzt gespeicherten Stand/i)).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: /Verbindung testen/i }));
    await waitFor(() => {
      expect(
        screen.getByText(/Sonarr-URL zeigt auf blockierte Link-Local-Adresse\./i)
      ).toBeTruthy();
    });
  });

  it("renders, validates, and saves integration.sonarr.inventoryMaxMiB inside ArrIntegrationCard (R2.4a)", async () => {
    const updateSettings = vi.fn(async () => undefined);
    function Harness() {
      const settings = makeBaseSettings({
        "integration.sonarr.enabled": "true",
        "integration.sonarr.url": "http://sonarr.local:8989",
        "integration.sonarr.inventoryMaxMiB": "16",
      });
      const form = useSettingsForm({ settings, updateSettings });
      return <ArrIntegrationCard target="sonarr" form={form} credentialStatus="present" />;
    }

    render(<Harness />);
    const maxMibInput = screen.getByLabelText(/Maximales Sonarr-Inventar/i) as HTMLInputElement;
    expect(maxMibInput.value).toBe("16");

    const saveBtn = screen.getByRole("button", {
      name: /Sonarr-Einstellungen speichern/i,
    }) as HTMLButtonElement;

    // Out-of-bounds value (>64 MiB) disables save button and marks field invalid.
    fireEvent.change(maxMibInput, { target: { value: "128" } });
    expect(maxMibInput.getAttribute("aria-invalid")).toBe("true");
    expect(saveBtn.disabled).toBe(true);

    // Valid value (32 MiB) enables save and persists integration.sonarr.inventoryMaxMiB.
    fireEvent.change(maxMibInput, { target: { value: "32" } });
    expect(maxMibInput.getAttribute("aria-invalid")).toBe("false");
    expect(saveBtn.disabled).toBe(false);

    fireEvent.click(saveBtn);
    await waitFor(() => {
      expect(updateSettings).toHaveBeenCalledWith({
        "integration.sonarr.inventoryMaxMiB": "32",
      });
    });
  });

  it("renders, validates, and saves tagFilter and inventory.includeCutoffUnmet in ArrIntegrationCard (R2.4b)", async () => {
    const updateSettings = vi.fn(async () => undefined);
    function Harness() {
      const settings = makeBaseSettings({
        "integration.radarr.enabled": "true",
        "integration.radarr.url": "http://radarr.local:7878",
        "integration.radarr.tagFilter": "",
        "inventory.includeCutoffUnmet": "false",
      });
      const form = useSettingsForm({ settings, updateSettings });
      return <ArrIntegrationCard target="radarr" form={form} credentialStatus="present" />;
    }

    render(<Harness />);
    const tagInput = screen.getByLabelText(/Tag-Filter/i) as HTMLInputElement;
    const cutoffCheckbox = screen.getByRole("checkbox", {
      name: /Cutoff-Upgrades einbeziehen/i,
    }) as HTMLInputElement;
    const saveBtn = screen.getByRole("button", {
      name: /Radarr-Einstellungen speichern/i,
    }) as HTMLButtonElement;

    // Invalid tag characters disable saving.
    fireEvent.change(tagInput, { target: { value: "bad<tag>" } });
    expect(tagInput.getAttribute("aria-invalid")).toBe("true");
    expect(saveBtn.disabled).toBe(true);

    // Valid comma-separated tags + cutoff toggle persist cleanly.
    fireEvent.change(tagInput, { target: { value: "mediathek, deutsch" } });
    fireEvent.click(cutoffCheckbox);
    expect(tagInput.getAttribute("aria-invalid")).toBe("false");
    expect(saveBtn.disabled).toBe(false);

    fireEvent.click(saveBtn);
    await waitFor(() => {
      expect(updateSettings).toHaveBeenCalledWith({
        "integration.radarr.tagFilter": "mediathek, deutsch",
        "inventory.includeCutoffUnmet": "true",
      });
    });
  });

  it("renders SettingsSaveBanner with proper ARIA role and dismiss action", () => {
    const onDismiss = vi.fn();
    render(
      <SettingsSaveBanner
        feedback={{ error: true, message: "Speichern nicht bestätigt: Wartungsmodus aktiv." }}
        onDismiss={onDismiss}
      />
    );
    const alert = screen.getByRole("alert");
    expect(alert.textContent).toContain("Wartungsmodus aktiv");
    fireEvent.click(screen.getByRole("button", { name: /Hinweis schließen/i }));
    expect(onDismiss).toHaveBeenCalledTimes(1);
  });

  it("clears unsaved drafts via resetDraft(), validates matching.threshold with aria-invalid, and sends { mode: 'full' } on Voll-Sync erzwingen (R6.6)", async () => {
    const updateSettings = vi.fn(async () => undefined);
    const resetSetting = vi.fn(async () => undefined);
    const settings = makeBaseSettings({ "matching.threshold": "0.8" });

    const { result } = renderHook(() =>
      useSettingsForm({ settings, updateSettings, resetSetting })
    );
    act(() => {
      result.current.setFieldValue("matching.threshold", "0.9");
    });
    expect(result.current.dirtyKeys).toEqual(["matching.threshold"]);
    act(() => {
      result.current.resetDraft();
    });
    expect(result.current.dirtyKeys).toEqual([]);
    expect(result.current.getFieldValue("matching.threshold")).toBe("0.8");

    // MatchingCoreCard invalid threshold marks aria-invalid="true" & disables Save
    function MatchingHarness() {
      const form = useSettingsForm({ settings, updateSettings, resetSetting });
      return <MatchingCoreCard form={form} />;
    }
    const { unmount } = render(<MatchingHarness />);
    const thresholdInput = screen.getByLabelText("Schwellwert") as HTMLInputElement;
    const saveBtn = screen.getByRole("button", { name: /^Speichern$/i }) as HTMLButtonElement;
    fireEvent.change(thresholdInput, { target: { value: "2.5" } });
    expect(thresholdInput.getAttribute("aria-invalid")).toBe("true");
    expect(saveBtn.disabled).toBe(true);
    unmount();

    // CatalogueSyncCard "Voll-Sync erzwingen" posts { mode: "full" }
    apiFetchMock
      .mockResolvedValueOnce({
        itemCount: 100,
        backend: "sqlite",
        lastFullSyncAt: null,
        lastDiffSyncAt: null,
        lastError: null,
      })
      .mockResolvedValueOnce({
        status: {
          itemCount: 200,
          backend: "sqlite",
          lastFullSyncAt: null,
          lastDiffSyncAt: null,
          lastError: null,
        },
      });
    function CatalogueHarness() {
      const form = useSettingsForm({ settings, updateSettings, resetSetting });
      return (
        <CatalogueSyncCard
          form={form}
          settings={settings}
          arrCredentials={{ sonarr: "missing", radarr: "missing" }}
        />
      );
    }
    render(<CatalogueHarness />);
    await waitFor(() => expect(apiFetchMock).toHaveBeenCalledWith("/api/catalogue/sync"));
    fireEvent.click(screen.getByRole("button", { name: /Voll-Sync erzwingen/i }));
    await waitFor(() =>
      expect(apiFetchMock).toHaveBeenCalledWith("/api/catalogue/sync", {
        method: "POST",
        body: { mode: "full" },
      })
    );
  });
});

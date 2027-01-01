import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";

const { refreshSettingsMock, updateSettingsMock, resetSettingMock, youtubeMountCount } = vi.hoisted(
  () => ({
    refreshSettingsMock: vi.fn(async (): Promise<boolean> => true),
    updateSettingsMock: vi.fn(async () => undefined),
    resetSettingMock: vi.fn(async () => undefined),
    youtubeMountCount: { current: 0 },
  })
);

let currentSettings: Record<string, string> = {
  "download.path": "/downloads",
  "matching.strategy": "fuzzy",
  "matching.threshold": "0.6",
  "matching.minDuration": "300",
  "cache.ttl.metadata": "86400",
};
let currentInvalidKeys: string[] = [];

vi.mock("@/contexts/settings-context", () => ({
  useSettings: () => ({
    settings: currentSettings,
    isLoading: false,
    error: null,
    invalidKeys: currentInvalidKeys,
    invalidCredentials: [],
    arrCredentials: { sonarr: "missing", radarr: "missing" },
    pingufunkApiKeyStatus: "missing",
    uiAuthStatus: "missing",
    webhookStatus: "missing",
    writesEnabled: true,
    updateSettings: updateSettingsMock,
    resetSetting: resetSettingMock,
    refreshSettings: refreshSettingsMock,
  }),
}));

vi.mock("./youtube-settings", () => ({
  YoutubeSettings: function MockYoutubeSettings() {
    const [draftNote, setDraftNote] = useState("");
    const [mountedOnce] = useState(() => {
      youtubeMountCount.current += 1;
      return true;
    });
    return (
      <div data-mounted={String(mountedOnce)}>
        <label htmlFor="yt-draft-note">YouTube-Entwurf</label>
        <input
          id="yt-draft-note"
          value={draftNote}
          onChange={(e) => setDraftNote(e.target.value)}
        />
      </div>
    );
  },
}));

vi.mock("./general-settings-cards", () => ({
  GeneralSettingsCards: ({
    form,
  }: {
    form: {
      getFieldValue: (key: "download.path" | "matching.minDuration") => string;
      setFieldValue: (key: "download.path" | "matching.minDuration", value: string) => void;
    };
  }) => (
    <div>
      <label htmlFor="mock-download-path">Download-Pfad</label>
      <input
        id="mock-download-path"
        value={form.getFieldValue("download.path")}
        onChange={(e) => form.setFieldValue("download.path", e.target.value)}
      />
      <label htmlFor="mock-min-duration">Mindestdauer-Entwurf</label>
      <input
        id="mock-min-duration"
        value={form.getFieldValue("matching.minDuration")}
        onChange={(e) => form.setFieldValue("matching.minDuration", e.target.value)}
      />
    </div>
  ),
}));

vi.mock("./api-keys-card", () => ({ ApiKeysCards: () => <div>API Keys</div> }));
vi.mock("./system-info-card", () => ({
  SystemInfoCard: ({ onSettingsRestored }: { onSettingsRestored?: () => Promise<void> | void }) => (
    <div>
      System Info
      <button type="button" onClick={() => void onSettingsRestored?.()}>
        Backup wiederhergestellt
      </button>
    </div>
  ),
}));
vi.mock("./orphan-files-card", () => ({ OrphanFilesCard: () => <div>Orphans</div> }));
vi.mock("./providers-status-card", () => ({ ProvidersStatusCard: () => <div>Providers</div> }));
vi.mock("./enrichment-cache-card", () => ({ EnrichmentCacheCard: () => <div>Enrichment</div> }));
vi.mock("./matching-settings-cards", () => ({
  CatalogueSyncCard: () => null,
  ToleranceSettingsCard: () => null,
  SonarrMetadataCard: () => null,
  RadarrMetadataCard: () => null,
  InventorySyncCard: () => null,
  LanguageSettingsCard: () => null,
}));

import SettingsPage from "./page";

describe("SettingsPage (/settings) draft reset & YouTube tab persistence", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    youtubeMountCount.current = 0;
    currentInvalidKeys = [];
    currentSettings = {
      "download.path": "/downloads",
      "matching.strategy": "fuzzy",
      "matching.threshold": "0.6",
      "matching.minDuration": "300",
      "cache.ttl.metadata": "86400",
    };
    refreshSettingsMock.mockResolvedValue(true);
  });

  afterEach(() => {
    cleanup();
  });

  it("clears unsaved local drafts when reloading saved settings succeeds, and preserves them when reload fails", async () => {
    const user = userEvent.setup();
    render(<SettingsPage />);

    const pathInput = screen.getByLabelText("Download-Pfad") as HTMLInputElement;
    expect(pathInput.value).toBe("/downloads");

    await user.clear(pathInput);
    await user.type(pathInput, "/unsaved-edit");
    expect(pathInput.value).toBe("/unsaved-edit");

    // Failed reload keeps user draft intact.
    refreshSettingsMock.mockResolvedValueOnce(false);
    await user.click(screen.getByRole("button", { name: "Gespeicherten Stand neu laden" }));
    await waitFor(() => expect(refreshSettingsMock).toHaveBeenCalledTimes(1));
    expect(pathInput.value).toBe("/unsaved-edit");

    // Successful reload discards pre-reload dirty draft and displays persisted server value.
    refreshSettingsMock.mockResolvedValueOnce(true);
    await user.click(screen.getByRole("button", { name: "Gespeicherten Stand neu laden" }));
    await waitFor(() => expect(pathInput.value).toBe("/downloads"));

    // Concurrent edit typed while reload is in flight survives while pre-reload dirty field resets.
    const minDurationInput = screen.getByLabelText("Mindestdauer-Entwurf") as HTMLInputElement;
    await user.clear(minDurationInput);
    await user.type(minDurationInput, "999");
    expect(minDurationInput.value).toBe("999");

    let resolveReload!: (ok: boolean) => void;
    refreshSettingsMock.mockImplementationOnce(
      () =>
        new Promise<boolean>((resolve) => {
          resolveReload = resolve;
        })
    );
    await user.click(screen.getByRole("button", { name: "Gespeicherten Stand neu laden" }));
    await user.clear(pathInput);
    await user.type(pathInput, "/typed-during-reload");
    await act(async () => {
      resolveReload(true);
      await Promise.resolve();
    });
    await waitFor(() => expect(minDurationInput.value).toBe("300"));
    expect(pathInput.value).toBe("/typed-during-reload");

    // Restoring a config backup via SystemInfoCard -> ConfigBackupCard also clears dirty drafts.
    refreshSettingsMock.mockResolvedValueOnce(true);
    await user.click(screen.getByRole("tab", { name: /System/i }));
    await user.click(screen.getByRole("button", { name: "Backup wiederhergestellt" }));
    await user.click(screen.getByRole("tab", { name: /Allgemein/i }));
    await waitFor(() =>
      expect((screen.getByLabelText("Download-Pfad") as HTMLInputElement).value).toBe("/downloads")
    );
  });

  it("lazy-mounts YouTube tab once on first open, hides inactive panel natively, and preserves unsaved YouTube edits across tab switches", async () => {
    const user = userEvent.setup();
    render(<SettingsPage />);

    // Not mounted on initial General tab load (no eager /api/youtube/catalogue request).
    expect(youtubeMountCount.current).toBe(0);

    await user.click(screen.getByRole("tab", { name: "YouTube" }));
    expect(youtubeMountCount.current).toBe(1);
    const ytInput = screen.getByLabelText("YouTube-Entwurf") as HTMLInputElement;
    await user.type(ytInput, "Neuer Kanal-Entwurf");
    expect(ytInput.value).toBe("Neuer Kanal-Entwurf");

    // Switch to Allgemein: YouTube tabpanel carries native [hidden] while staying mounted.
    await user.click(screen.getByRole("tab", { name: /Allgemein/i }));
    expect(ytInput.closest('[role="tabpanel"]')?.hasAttribute("hidden")).toBe(true);

    // Switch back to YouTube: component stayed mounted, unhidden, edits preserved.
    await user.click(screen.getByRole("tab", { name: "YouTube" }));
    expect(youtubeMountCount.current).toBe(1);
    expect(ytInput.closest('[role="tabpanel"]')?.hasAttribute("hidden")).toBe(false);
    expect((screen.getByLabelText("YouTube-Entwurf") as HTMLInputElement).value).toBe(
      "Neuer Kanal-Entwurf"
    );
  });

  it("shows unsaved-changes badge when dirty and lets users reset invalid keys to defaults", async () => {
    const user = userEvent.setup();
    currentInvalidKeys = ["matching.minDuration"];
    render(<SettingsPage />);

    const resetInvalidBtn = screen.getByRole("button", {
      name: /matching\.minDuration zurücksetzen/i,
    });
    await user.click(resetInvalidBtn);
    await waitFor(() => expect(resetSettingMock).toHaveBeenCalledWith("matching.minDuration"));

    expect(screen.queryByText(/ungespeicherte Änderung/i)).toBeNull();
    const pathInput = screen.getByLabelText("Download-Pfad") as HTMLInputElement;
    await user.clear(pathInput);
    await user.type(pathInput, "/neu");
    expect(screen.getByText("1 ungespeicherte Änderung")).toBeTruthy();
  });
});

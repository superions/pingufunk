import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";

const { apiFetchMock, refreshSettingsMock } = vi.hoisted(() => ({
  apiFetchMock: vi.fn(),
  refreshSettingsMock: vi.fn(async () => undefined),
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
    settings: {
      "api.tvdb.key": "••••••••",
      "api.tmdb.key": "",
      "api.srgssr.consumerKey": "",
      "api.srgssr.consumerSecret": "",
      "download.proxyUrl": "",
    },
    arrCredentials: { sonarr: "present", radarr: "invalid" },
    pingufunkApiKeyStatus: "missing",
    uiAuthStatus: "present",
    webhookStatus: "missing",
    refreshSettings: refreshSettingsMock,
  }),
}));

import { ConfigBackupCard } from "./config-backup-card";

const sampleDiff = {
  mode: "merge" as const,
  settingsChanged: [{ key: "download.quality", before: "all", after: "hd" }],
  settingsUnchanged: 40,
  settingsReset: [] as string[],
  rulesetsAdded: 1,
  rulesetsUpdated: 0,
  rulesetsUnchanged: 0,
  rulesetsDeleted: 0,
  youtubeChannels: 0,
  youtubeMappings: 0,
  youtubeChanged: false,
};

function createJsonFile(content: string, name = "backup.json"): File {
  const file = new File([content], name, { type: "application/json" });
  Object.defineProperty(file, "text", {
    value: async () => content,
  });
  return file;
}

describe("ConfigBackupCard file-input reset & import lifecycle (P3.2)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    cleanup();
  });

  it("resets the file input value after preview and cancel so the same file can be selected again", async () => {
    apiFetchMock
      .mockResolvedValueOnce({ ok: true, diff: sampleDiff })
      .mockResolvedValueOnce({ ok: true, diff: sampleDiff })
      .mockResolvedValueOnce({ ok: true, diff: sampleDiff });

    render(<ConfigBackupCard />);
    const input = screen.getByLabelText(/Backup-JSON-Datei auswählen/i) as HTMLInputElement;
    const sameFile = createJsonFile('{"schema":"pingufunk_config_v1"}');

    fireEvent.change(input, { target: { files: [sameFile] } });
    await waitFor(() => {
      expect(screen.getByText(/Dry-Run-Vorschau für/i)).toBeTruthy();
    });
    expect(input.value).toBe("");
    // Missing/invalid secrets checklist renders alongside dry-run preview
    expect(screen.getByText(/Serverseitige Secrets \(nicht im Backup enthalten\)/i)).toBeTruthy();
    expect(screen.getByText("TMDB Read Access Token")).toBeTruthy();
    expect(screen.getByText("Radarr API-Key")).toBeTruthy();
    expect(screen.getByText("Fehlkonfiguriert")).toBeTruthy();
    expect(screen.getByText("Pingufunk API-Key")).toBeTruthy();
    expect(screen.queryByText("TVDB API-Key")).toBeNull();
    expect(screen.queryByText("Sonarr API-Key")).toBeNull();

    // Cancel and re-select the exact same File instance.
    fireEvent.click(screen.getByRole("button", { name: /^Abbrechen$/i }));
    expect(screen.queryByText(/Dry-Run-Vorschau für/i)).toBeNull();
    expect(input.value).toBe("");

    fireEvent.change(input, { target: { files: [sameFile] } });
    await waitFor(() => {
      expect(screen.getByText(/Dry-Run-Vorschau für/i)).toBeTruthy();
    });
    expect(apiFetchMock).toHaveBeenCalledTimes(2);

    // Apply import and verify refreshSettings is called.
    fireEvent.click(screen.getByRole("button", { name: /Import atomar anwenden/i }));
    await waitFor(() => {
      expect(screen.getByText(/Konfiguration atomar importiert und aktiviert/i)).toBeTruthy();
    });
    expect(refreshSettingsMock).toHaveBeenCalledTimes(1);
    expect(input.value).toBe("");
  });

  it("re-runs dry-run when switching to replace mode and commits using the previewed mode", async () => {
    const replaceDiff = {
      ...sampleDiff,
      mode: "replace" as const,
      settingsReset: ["download.historyMaxEntries"],
      rulesetsDeleted: 2,
    };
    apiFetchMock
      .mockResolvedValueOnce({ ok: true, diff: sampleDiff })
      .mockResolvedValueOnce({ ok: true, diff: replaceDiff })
      .mockResolvedValueOnce({ ok: true, diff: replaceDiff });

    render(<ConfigBackupCard />);
    const input = screen.getByLabelText(/Backup-JSON-Datei auswählen/i) as HTMLInputElement;
    fireEvent.change(input, {
      target: { files: [createJsonFile('{"schema":"pingufunk_config_v1"}')] },
    });
    await waitFor(() => {
      expect(screen.getByText(/Dry-Run-Vorschau für/i)).toBeTruthy();
    });

    const modeSelect = screen.getByLabelText(/Import-Modus/i) as HTMLSelectElement;
    fireEvent.change(modeSelect, { target: { value: "replace" } });
    await waitFor(() => {
      expect(screen.getByText(/auf Standard zurückgesetzt/i)).toBeTruthy();
    });
    expect(apiFetchMock).toHaveBeenNthCalledWith(
      2,
      "/api/settings/import?dryRun=1&mode=replace",
      expect.objectContaining({ method: "POST" })
    );

    fireEvent.click(screen.getByRole("button", { name: /Import atomar anwenden/i }));
    await waitFor(() => {
      expect(screen.getByText(/Konfiguration atomar importiert und aktiviert/i)).toBeTruthy();
    });
    expect(apiFetchMock).toHaveBeenNthCalledWith(
      3,
      "/api/settings/import?mode=replace",
      expect.objectContaining({ method: "POST" })
    );
  });
});

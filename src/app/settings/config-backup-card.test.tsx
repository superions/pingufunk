import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { ConfigBackupDiff } from "@/lib/config-backup";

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

const sampleDiff: ConfigBackupDiff = {
  mode: "merge",
  settingsChanged: [{ key: "download.quality", before: "all", after: "hd" }],
  settingsRemoved: [],
  settingsUnchanged: 40,
  rulesetsAdded: 1,
  rulesetsUpdated: 0,
  rulesetsRemoved: [],
  rulesetsUnchanged: 0,
  youtubeChannels: 0,
  youtubeMappings: 0,
  youtubeChanged: false,
};

const sampleReplaceDiff: ConfigBackupDiff = {
  mode: "replace",
  settingsChanged: [{ key: "download.quality", before: "all", after: "hd" }],
  settingsRemoved: [{ key: "download.categories", before: "dokus" }],
  settingsUnchanged: 39,
  rulesetsAdded: 0,
  rulesetsUpdated: 0,
  rulesetsRemoved: [{ id: "rule-obsolete", tvdbId: 83214, topic: "Tatort", showName: "Tatort" }],
  rulesetsUnchanged: 1,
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

describe("ConfigBackupCard file-input reset, online SQLite backup & replace import (P3.2 / R7.3)", () => {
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
    expect(apiFetchMock).toHaveBeenCalledWith(
      "/api/settings/import?dryRun=1&mode=merge",
      expect.objectContaining({ method: "POST" })
    );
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

    // Apply import in merge mode and verify refreshSettings is called.
    fireEvent.click(screen.getByRole("button", { name: /Import atomar anwenden/i }));
    await waitFor(() => {
      expect(screen.getByText(/Konfiguration atomar importiert und aktiviert/i)).toBeTruthy();
    });
    expect(apiFetchMock).toHaveBeenLastCalledWith(
      "/api/settings/import?mode=merge",
      expect.objectContaining({ method: "POST" })
    );
    expect(refreshSettingsMock).toHaveBeenCalledTimes(1);
    expect(input.value).toBe("");
  });

  it("shows an error alert instead of downloading an error JSON when /api/settings/export fails (R6.6)", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      new Response(JSON.stringify({ error: "Export wegen DB-Fehler fehlgeschlagen." }), {
        status: 500,
        headers: { "content-type": "application/json" },
      })
    );
    const createObjectUrlSpy = vi.spyOn(URL, "createObjectURL");

    try {
      render(<ConfigBackupCard />);
      fireEvent.click(screen.getByRole("button", { name: /Konfiguration exportieren/i }));
      expect((await screen.findByRole("alert")).textContent).toContain(
        "Export wegen DB-Fehler fehlgeschlagen."
      );
      expect(createObjectUrlSpy).not.toHaveBeenCalled();
    } finally {
      fetchSpy.mockRestore();
      createObjectUrlSpy.mockRestore();
    }
  });

  it("downloads an online SQLite backup via /api/system/backup and disables the action on PostgreSQL (R7.3)", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const createObjectUrlSpy = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:sqlite-test");
    const revokeObjectUrlSpy = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
    const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});

    try {
      // 1. Success download on SQLite
      fetchSpy.mockResolvedValueOnce(
        new Response(new Uint8Array([83, 81, 76, 105, 116, 101]), {
          status: 200,
          headers: {
            "content-type": "application/vnd.sqlite3",
            "content-disposition": 'attachment; filename="pingufunk-backup-20261231-120000.sqlite"',
          },
        })
      );
      const { unmount } = render(<ConfigBackupCard databaseProvider="sqlite" />);
      fireEvent.click(screen.getByRole("button", { name: /Datenbank-Backup \(\.sqlite\)/i }));
      await waitFor(() => {
        expect(createObjectUrlSpy).toHaveBeenCalledTimes(1);
      });
      expect(clickSpy).toHaveBeenCalledTimes(1);
      expect(revokeObjectUrlSpy).toHaveBeenCalledWith("blob:sqlite-test");

      // 2. Server error shows alert and does not trigger a broken download
      fetchSpy.mockResolvedValueOnce(
        new Response(JSON.stringify({ error: "Online-Backup fehlgeschlagen (Temp voll)." }), {
          status: 500,
          headers: { "content-type": "application/json" },
        })
      );
      fireEvent.click(screen.getByRole("button", { name: /Datenbank-Backup \(\.sqlite\)/i }));
      expect((await screen.findByRole("alert")).textContent).toContain(
        "Online-Backup fehlgeschlagen (Temp voll)."
      );
      expect(createObjectUrlSpy).toHaveBeenCalledTimes(1);
      unmount();

      // 3. PostgreSQL disables the SQLite backup button and displays pg_dump guidance
      render(<ConfigBackupCard databaseProvider="postgresql" />);
      const pgBtn = screen.getByRole("button", {
        name: /Datenbank-Backup \(\.sqlite\)/i,
      }) as HTMLButtonElement;
      expect(pgBtn.disabled).toBe(true);
      expect(screen.getByText(/pg_dump/i)).toBeTruthy();
    } finally {
      fetchSpy.mockRestore();
      createObjectUrlSpy.mockRestore();
      revokeObjectUrlSpy.mockRestore();
      clickSpy.mockRestore();
    }
  });

  it("re-runs dryRun on mode=replace toggle, displays deletions, and requires ConfirmDialog approval before applying (R7.3)", async () => {
    apiFetchMock
      .mockResolvedValueOnce({ ok: true, diff: sampleDiff })
      .mockResolvedValueOnce({ ok: true, diff: sampleReplaceDiff })
      .mockResolvedValueOnce({ ok: true, diff: sampleReplaceDiff });

    render(<ConfigBackupCard databaseProvider="sqlite" />);
    const input = screen.getByLabelText(/Backup-JSON-Datei auswählen/i) as HTMLInputElement;
    fireEvent.change(input, {
      target: { files: [createJsonFile('{"schema":"pingufunk_config_v1"}')] },
    });
    await waitFor(() => {
      expect(screen.getByText(/Dry-Run-Vorschau für/i)).toBeTruthy();
    });

    // Switch to replace mode -> triggers dry-run preview with mode=replace and shows deletions.
    fireEvent.change(screen.getByLabelText(/Import-Modus/i), { target: { value: "replace" } });
    await waitFor(() => {
      expect(screen.getByText(/download\.categories \(dokus\)/i)).toBeTruthy();
    });
    expect(screen.getByText(/Ruleset: Tatort \/ Tatort \(TVDB 83214\)/i)).toBeTruthy();
    expect(apiFetchMock).toHaveBeenNthCalledWith(
      2,
      "/api/settings/import?dryRun=1&mode=replace",
      expect.objectContaining({ method: "POST" })
    );

    // Clicking Apply opens destructive ConfirmDialog without firing the write request yet.
    fireEvent.click(screen.getByRole("button", { name: /Import atomar anwenden/i }));
    expect(await screen.findByText(/Konfiguration im Ersetzen-Modus importieren\?/i)).toBeTruthy();
    expect(apiFetchMock).toHaveBeenCalledTimes(2);

    // Confirming inside the dialog executes POST /api/settings/import?mode=replace.
    fireEvent.click(screen.getByRole("button", { name: /Ja, ersetzen & anwenden/i }));
    await waitFor(() => {
      expect(
        screen.getByText(/Konfiguration im Ersetzen-Modus atomar importiert und aktiviert/i)
      ).toBeTruthy();
    });
    expect(apiFetchMock).toHaveBeenNthCalledWith(
      3,
      "/api/settings/import?mode=replace",
      expect.objectContaining({ method: "POST" })
    );
    expect(refreshSettingsMock).toHaveBeenCalledTimes(1);
  });
});

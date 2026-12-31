import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { DEFAULT_PRODUCT_SETTINGS } from "@/lib/settings-schema";

const { refreshSettingsMock, updateSettingsMock, resetSettingMock, youtubeMountCounter } =
  vi.hoisted(() => ({
    refreshSettingsMock: vi.fn(async () => undefined),
    updateSettingsMock: vi.fn(async () => undefined),
    resetSettingMock: vi.fn(async () => undefined),
    youtubeMountCounter: { mounts: 0 },
  }));

vi.mock("@/contexts/settings-context", () => ({
  useSettings: () => ({
    settings: { ...DEFAULT_PRODUCT_SETTINGS },
    isLoading: false,
    error: null,
    invalidKeys: [],
    arrCredentials: { sonarr: "missing", radarr: "missing" },
    pingufunkApiKeyStatus: "missing",
    uiAuthStatus: "missing",
    forwardAuthStatus: "missing",
    webhookStatus: "missing",
    secretStatuses: {},
    updateSettings: updateSettingsMock,
    updateSetting: vi.fn(async () => undefined),
    resetSetting: resetSettingMock,
    refreshSettings: refreshSettingsMock,
  }),
}));

vi.mock("./youtube-settings", () => ({
  YoutubeSettings: function MockYoutubeSettings() {
    const [draftNote, setDraftNote] = useStateOnce();
    return (
      <div>
        <label htmlFor="yt-mock-draft">YouTube Entwurf</label>
        <input
          id="yt-mock-draft"
          value={draftNote}
          onChange={(e) => setDraftNote(e.target.value)}
        />
      </div>
    );
  },
}));

import { useEffect, useState } from "react";
function useStateOnce() {
  useEffect(() => {
    youtubeMountCounter.mounts += 1;
  }, []);
  return useState("");
}

import SettingsPage from "./page";

describe("SettingsPage state retention, reload resetDraft & URL tab sync (R6.6)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    youtubeMountCounter.mounts = 0;
    window.history.replaceState(null, "", "/settings");
  });

  afterEach(() => {
    cleanup();
  });

  it("resets unsaved drafts on 'Gespeicherten Stand neu laden' and preserves YoutubeSettings state across tab switches", async () => {
    const user = userEvent.setup();
    render(<SettingsPage />);

    // Modify download.path -> StickySaveBar appears -> clicking Reload discards draft!
    const pathInput = screen.getByLabelText("Download-Pfad") as HTMLInputElement;
    fireEvent.change(pathInput, { target: { value: "/unsaved/draft" } });
    expect(pathInput.value).toBe("/unsaved/draft");
    expect(screen.getByRole("region", { name: "Ungespeicherte Änderungen" }).textContent).toContain(
      "1 ungespeicherte Änderung"
    );

    await user.click(screen.getByRole("button", { name: /Gespeicherten Stand neu laden/i }));
    await waitFor(() => expect(refreshSettingsMock).toHaveBeenCalledTimes(1));
    expect((screen.getByLabelText("Download-Pfad") as HTMLInputElement).value).toBe("/downloads");

    // Switch to YouTube tab, enter draft text, switch to Matching, switch back to YouTube -> draft preserved!
    await user.click(screen.getByRole("tab", { name: /YouTube/i }));
    const ytInput = screen.getByLabelText("YouTube Entwurf") as HTMLInputElement;
    fireEvent.change(ytInput, { target: { value: "Mein Kanal-Entwurf" } });
    expect(window.location.search).toBe("?tab=youtube");

    await user.click(screen.getByRole("tab", { name: /Matching/i }));
    expect(window.location.search).toBe("?tab=matching");

    await user.click(screen.getByRole("tab", { name: /YouTube/i }));
    expect((screen.getByLabelText("YouTube Entwurf") as HTMLInputElement).value).toBe(
      "Mein Kanal-Entwurf"
    );
    // Mounted exactly once (never unmounted on tab switch)
    expect(youtubeMountCounter.mounts).toBe(1);
  });
});

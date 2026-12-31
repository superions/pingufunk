import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";

const { apiFetchMock, pushMock, updateSettingsMock, settingsMockState } = vi.hoisted(() => ({
  apiFetchMock: vi.fn(),
  pushMock: vi.fn(),
  updateSettingsMock: vi.fn(async () => undefined),
  settingsMockState: { isLoading: false },
}));

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: pushMock }),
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
      "download.path": "/downloads",
      "api.tvdb.key": "configured",
      "api.tmdb.key": "configured",
    },
    pingufunkApiKeyStatus: "present",
    isLoading: settingsMockState.isLoading,
    updateSettings: updateSettingsMock,
    refreshSettings: vi.fn(async () => undefined),
  }),
}));

import SetupPage from "./page";

describe("SetupPage step 1 immediate save, unified API test, clickable steps & copy buttons (P3.1 / R6.6)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    settingsMockState.isLoading = false;
    apiFetchMock.mockImplementation(
      async (url: string, options?: { body?: { target?: string } }) => {
        if (url === "/api/system") return { publicUrl: "https://pingufunk.example" };
        if (url === "/api/settings/test-connection") {
          const target = options?.body?.target;
          if (target === "tvdb") {
            return { ok: true, detail: "TVDB Verbindung ok.", latencyMs: 42 };
          }
          if (target === "tmdb") {
            return { ok: false, detail: "TMDB Token ungültig." };
          }
        }
        return {};
      }
    );
  });

  afterEach(() => {
    cleanup();
  });

  it("saves download.path on step 1, runs unified API tests on step 2, supports clickable steps & CopyButtons in *arr setup without isLoading wipe", async () => {
    const { rerender } = render(<SetupPage />);

    // Step 0 -> Step 1 (Pfade)
    fireEvent.click(screen.getByRole("button", { name: /Los geht's/i }));
    const pathInput = screen.getByLabelText("Download-Pfad") as HTMLInputElement;
    fireEvent.change(pathInput, { target: { value: "/srv/mediathek" } });

    // Saving step 1 persists download.path immediately before advancing to step 2
    fireEvent.click(screen.getByRole("button", { name: /Weiter/i }));
    await waitFor(() =>
      expect(updateSettingsMock).toHaveBeenCalledWith({ "download.path": "/srv/mediathek" })
    );

    expect(await screen.findByRole("heading", { name: "API-Keys" })).toBeTruthy();

    // Mid-wizard isLoading=true while settings exist must NOT wipe the current step!
    settingsMockState.isLoading = true;
    rerender(<SetupPage />);
    expect(screen.getByRole("heading", { name: "API-Keys" })).toBeTruthy();

    // Unified connection test renders inline results
    fireEvent.click(screen.getByRole("button", { name: /APIs testen/i }));
    await waitFor(() => {
      expect(screen.getByText("TVDB Verbindung ok.")).toBeTruthy();
      expect(screen.getByText("TMDB Token ungültig.")).toBeTruthy();
    });
    expect(screen.getByText(/Verbunden \(42 ms\)/)).toBeTruthy();
    expect(screen.getByText("Fehler")).toBeTruthy();

    // Jump directly via clickable step indicator to Step 4 (*arr Setup) and verify accessible CopyButtons
    fireEvent.click(screen.getByRole("button", { name: /Schritt 4: \*arr Setup/i }));
    expect(screen.getByRole("button", { name: "Port kopieren" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Kategorie kopieren" })).toBeTruthy();
    expect(screen.getAllByRole("button", { name: "API-Key-Hinweis kopieren" }).length).toBe(2);
  });
});

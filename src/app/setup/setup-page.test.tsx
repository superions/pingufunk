import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";

const { apiFetchMock, pushMock } = vi.hoisted(() => ({
  apiFetchMock: vi.fn(),
  pushMock: vi.fn(),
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
    isLoading: false,
    updateSettings: vi.fn(async () => undefined),
    refreshSettings: vi.fn(async () => undefined),
  }),
}));

import SetupPage from "./page";

describe("SetupPage step 2 inline API validation feedback (P3.1)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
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

  it("renders inline tvdbResult and tmdbResult immediately in step 2 after clicking APIs testen", async () => {
    render(<SetupPage />);

    // Step 0 -> Step 1 -> Step 2 (API-Keys)
    fireEvent.click(screen.getByRole("button", { name: /Los geht's/i }));
    fireEvent.click(screen.getByRole("button", { name: /Weiter/i }));

    expect(screen.getByRole("heading", { name: "API-Keys" })).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: /APIs testen/i }));

    await waitFor(() => {
      expect(screen.getByText("TVDB Verbindung ok.")).toBeTruthy();
      expect(screen.getByText("TMDB Token ungültig.")).toBeTruthy();
    });
    expect(screen.getByText(/Verbunden \(42 ms\)/)).toBeTruthy();
    expect(screen.getByText("Fehler")).toBeTruthy();
  });
});

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";

const { apiFetchMock } = vi.hoisted(() => ({
  apiFetchMock: vi.fn(),
}));

vi.mock("next/navigation", () => ({
  useSearchParams: () => new URLSearchParams("next=%2Fdownloads"),
}));

vi.mock("@/lib/api-client", async () => {
  const actual = await vi.importActual<typeof import("@/lib/api-client")>("@/lib/api-client");
  return {
    ...actual,
    apiFetch: apiFetchMock,
  };
});

import LoginPage from "./page";

describe("LoginPage (/login) checking-state lock (P3.3)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    cleanup();
  });

  it("disables password input and submit button while sessionState is checking and enables once ready", async () => {
    let resolveSession!: (value: { enabled: boolean; authenticated: boolean }) => void;
    const sessionPromise = new Promise<{ enabled: boolean; authenticated: boolean }>((resolve) => {
      resolveSession = resolve;
    });

    apiFetchMock.mockImplementation((url: string) => {
      if (url === "/api/auth/session") return sessionPromise;
      return Promise.resolve({ success: true });
    });

    render(<LoginPage />);

    const passwordInput = screen.getByLabelText("Passwort") as HTMLInputElement;
    const submitButton = screen.getByRole("button", {
      name: /Prüfe Sitzung/i,
    }) as HTMLButtonElement;
    expect(passwordInput.disabled).toBe(true);
    expect(submitButton.disabled).toBe(true);
    expect(screen.getByRole("status").textContent).toContain("Sitzungsstatus wird geprüft");

    resolveSession({ enabled: true, authenticated: false });

    await waitFor(() => {
      expect(passwordInput.disabled).toBe(false);
      expect(screen.getByRole("button", { name: /^Anmelden$/i })).toBeTruthy();
    });

    fireEvent.change(passwordInput, { target: { value: "secret" } });
    expect(
      (screen.getByRole("button", { name: /^Anmelden$/i }) as HTMLButtonElement).disabled
    ).toBe(false);
  });
});

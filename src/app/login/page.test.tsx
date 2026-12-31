import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";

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

import { ApiClientError } from "@/lib/api-client";
import LoginPage from "./page";

describe("LoginPage (/login) non-flickering checking state, password toggle, and 429 Retry-After countdown (R6.1a)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.useRealTimers();
    cleanup();
  });

  it("renders calm checking state without flashing a disabled form, supports password visibility toggle, and shows live 429 countdown", async () => {
    let resolveSession!: (value: { enabled: boolean; authenticated: boolean }) => void;
    const sessionPromise = new Promise<{ enabled: boolean; authenticated: boolean }>((resolve) => {
      resolveSession = resolve;
    });

    apiFetchMock.mockImplementation((url: string) => {
      if (url === "/api/auth/session") return sessionPromise;
      return Promise.reject(
        new ApiClientError({
          status: 429,
          message: "Zu viele Fehlversuche.",
          headers: new Headers({ "retry-after": "3" }),
        })
      );
    });

    render(<LoginPage />);

    // No disabled password form flicker while session status is being verified.
    expect(screen.getByRole("status").textContent).toContain("Sitzungsstatus wird geprüft");
    expect(screen.queryByLabelText("Passwort")).toBeNull();

    resolveSession({ enabled: true, authenticated: false });

    const passwordInput = (await screen.findByLabelText("Passwort")) as HTMLInputElement;
    expect(passwordInput.type).toBe("password");

    // Toggle password visibility on and back off.
    const toggleBtn = screen.getByRole("button", { name: "Passwort anzeigen" });
    fireEvent.click(toggleBtn);
    expect(passwordInput.type).toBe("text");
    expect(screen.getByRole("button", { name: "Passwort verbergen" })).toBeTruthy();

    // Submit triggers 429 with Retry-After: 3 -> live countdown disables button until 0.
    fireEvent.change(passwordInput, { target: { value: "wrong-pass" } });
    vi.useFakeTimers();
    fireEvent.click(screen.getByRole("button", { name: /^Anmelden$/i }));

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(screen.getByRole("status").textContent).toContain("Bitte in 3 s erneut versuchen");
    const waitingBtn = screen.getByRole("button", { name: /Warten \(3 s\)/i }) as HTMLButtonElement;
    expect(waitingBtn.disabled).toBe(true);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_000);
    });
    expect(screen.getByRole("status").textContent).toContain("Bitte in 1 s erneut versuchen");

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_000);
    });
    expect(screen.getByRole("button", { name: /^Anmelden$/i })).toBeTruthy();
    expect(
      (screen.getByRole("button", { name: /^Anmelden$/i }) as HTMLButtonElement).disabled
    ).toBe(false);
  });

  it("surfaces Forward-Auth notice without rendering password form when forward-auth mode is active", async () => {
    apiFetchMock.mockResolvedValueOnce({
      enabled: true,
      authenticated: false,
      mode: "forward-auth",
    });

    render(<LoginPage />);

    await waitFor(() => {
      expect(screen.getByRole("alert").textContent).toContain("Forward-Auth");
    });
    expect(screen.queryByLabelText("Passwort")).toBeNull();
  });
});

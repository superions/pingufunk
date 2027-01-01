import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { ReactNode } from "react";

vi.mock("next/navigation", () => ({
  usePathname: () => "/",
}));

vi.mock("next/link", () => ({
  default: ({ href, children, ...props }: { href: string; children: ReactNode }) => (
    <a href={href} {...props}>
      {children}
    </a>
  ),
}));

vi.mock("@/lib/api-client", () => ({
  apiFetch: vi.fn(async () => ({ enabled: false, authenticated: false })),
}));

import { THEME_STORAGE_KEY } from "@/lib/theme";
import { Sidebar } from "./sidebar";

describe("Sidebar theme switcher & keyboard expansion (P4)", () => {
  let prefersDark = false;
  let changeListeners: Array<() => void> = [];

  beforeEach(() => {
    prefersDark = false;
    changeListeners = [];
    window.localStorage.clear();
    document.documentElement.classList.remove("dark");
    delete document.documentElement.dataset.theme;
    Object.defineProperty(window, "matchMedia", {
      writable: true,
      value: vi.fn(() => ({
        get matches() {
          return prefersDark;
        },
        addEventListener: (_type: string, cb: () => void) => {
          changeListeners.push(cb);
        },
        removeEventListener: (_type: string, cb: () => void) => {
          changeListeners = changeListeners.filter((fn) => fn !== cb);
        },
      })),
    });
  });

  afterEach(() => {
    cleanup();
  });

  it("persists Light/Dark/System theme choice, reacts to live OS scheme changes only in system mode, and exposes focus-within expansion", async () => {
    const { container } = render(<Sidebar />);
    await act(async () => {
      await Promise.resolve();
    });

    const aside = container.querySelector("aside");
    expect(aside?.className).toContain("focus-within:w-60");

    const darkBtn = screen.getByRole("button", { name: "Design: Dunkel" });
    const lightBtn = screen.getByRole("button", { name: "Design: Hell" });
    const systemBtn = screen.getByRole("button", { name: "Design: System" });

    // Default is system (prefersDark = false)
    expect(systemBtn.getAttribute("aria-pressed")).toBe("true");
    expect(document.documentElement.classList.contains("dark")).toBe(false);

    // Explicit dark overrides light OS
    fireEvent.click(darkBtn);
    expect(window.localStorage.getItem(THEME_STORAGE_KEY)).toBe("dark");
    expect(document.documentElement.classList.contains("dark")).toBe(true);
    expect(darkBtn.getAttribute("aria-pressed")).toBe("true");

    // Explicit light overrides dark OS
    prefersDark = true;
    fireEvent.click(lightBtn);
    expect(window.localStorage.getItem(THEME_STORAGE_KEY)).toBe("light");
    expect(document.documentElement.classList.contains("dark")).toBe(false);

    // Returning to system tracks live OS color-scheme change events
    fireEvent.click(systemBtn);
    expect(window.localStorage.getItem(THEME_STORAGE_KEY)).toBe("system");
    expect(document.documentElement.classList.contains("dark")).toBe(true);

    prefersDark = false;
    for (const cb of changeListeners) cb();
    expect(document.documentElement.classList.contains("dark")).toBe(false);
  });

  it("does not briefly strip dark class on mount when stored theme is dark and OS prefers light (no FOUC)", async () => {
    prefersDark = false;
    window.localStorage.setItem(THEME_STORAGE_KEY, "dark");
    document.documentElement.classList.add("dark");

    const toggleSpy = vi.spyOn(document.documentElement.classList, "toggle");
    render(<Sidebar />);
    await act(async () => {
      await Promise.resolve();
    });

    // Must never toggle .dark to false during hydration when stored preference is dark.
    expect(toggleSpy).not.toHaveBeenCalledWith("dark", false);
    expect(document.documentElement.classList.contains("dark")).toBe(true);
    toggleSpy.mockRestore();
  });
});

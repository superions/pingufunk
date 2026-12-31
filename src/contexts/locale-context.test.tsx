import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { AppearanceLanguageCard } from "@/app/settings/appearance-language-card";
import { Sidebar } from "@/components/layout/sidebar";
import { LocaleToggle } from "@/components/shared/locale-toggle";
import { getStatusBadge } from "@/components/shared/status-badge";
import { ThemeProvider } from "@/contexts/theme-context";
import { formatExpiryBadge } from "@/lib/expiry-format";
import { formatDate, formatDateShort } from "@/lib/formatters";
import { DE_MESSAGES } from "@/lib/i18n/de";
import { EN_MESSAGES } from "@/lib/i18n/en";
import {
  DEFAULT_LOCALE,
  formatNumberForLocale,
  formatTimeForLocale,
  isLocale,
  LOCALE_STORAGE_KEY,
  translate,
} from "@/lib/i18n";
import { LocaleProvider, useLocale } from "./locale-context";

vi.mock("next/navigation", () => ({
  usePathname: () => "/",
}));

vi.mock("@/lib/api-client", async () => {
  const actual = await vi.importActual<typeof import("@/lib/api-client")>("@/lib/api-client");
  return {
    ...actual,
    apiFetch: vi.fn(async () => ({ enabled: false, authenticated: false, mode: "none" })),
  };
});

function LocaleProbe() {
  const { locale, intlLocale, t, formatNumber } = useLocale();
  return (
    <div>
      <span data-testid="locale">{locale}</span>
      <span data-testid="intl">{intlLocale}</span>
      <span data-testid="nav-settings">{t("nav.settings")}</span>
      <span data-testid="formatted-num">{formatNumber(12345)}</span>
    </div>
  );
}

describe("i18n DE/EN dictionary parity, locale-aware formatting & persisted switching (R6.7)", () => {
  beforeEach(() => {
    window.localStorage.clear();
    document.documentElement.lang = "de";
  });

  afterEach(() => {
    cleanup();
  });

  it("maintains 100% key parity and non-empty strings across de.ts and en.ts with placeholder parity", () => {
    const deKeys = Object.keys(DE_MESSAGES).sort();
    const enKeys = Object.keys(EN_MESSAGES).sort();
    expect(enKeys).toEqual(deKeys);

    const placeholderRe = /\{([a-zA-Z0-9_]+)\}/g;
    for (const key of deKeys as Array<keyof typeof DE_MESSAGES>) {
      expect(DE_MESSAGES[key].trim().length).toBeGreaterThan(0);
      expect(EN_MESSAGES[key].trim().length).toBeGreaterThan(0);
      const dePlaceholders = [...DE_MESSAGES[key].matchAll(placeholderRe)].map((m) => m[1]).sort();
      const enPlaceholders = [...EN_MESSAGES[key].matchAll(placeholderRe)].map((m) => m[1]).sort();
      expect(enPlaceholders).toEqual(dePlaceholders);
    }

    expect(isLocale("de")).toBe(true);
    expect(isLocale("en")).toBe(true);
    expect(isLocale("fr")).toBe(false);
    expect(DEFAULT_LOCALE).toBe("de");
    expect(translate("de", "dashboard.quickDownloadsSummary", { active: 2, history: 10 })).toBe(
      "2 aktiv, 10 in History"
    );
    expect(translate("en", "dashboard.quickDownloadsSummary", { active: 2, history: 10 })).toBe(
      "2 active, 10 in history"
    );
    // Unmatched placeholder token stays intact instead of throwing or dropping text.
    expect(translate("en", "expiry.days", {})).toBe("Expires in {days} days");
  });

  it("formats dates, times, numbers, expiry badges and status pills per locale (de-DE vs en-US)", () => {
    const unixTs = Math.floor(Date.UTC(2026, 11, 31, 14, 5, 0) / 1000);
    expect(formatDate(unixTs, "de")).not.toBe(formatDate(unixTs, "en"));
    expect(formatDateShort(unixTs, "de")).toContain(".");
    expect(formatDateShort(unixTs, "en")).toContain("/");
    expect(formatTimeForLocale(unixTs * 1000, "de", true)).toContain(":");
    expect(formatNumberForLocale(123456, "de")).not.toBe(formatNumberForLocale(123456, "en"));

    const nowMs = Date.UTC(2026, 11, 1, 12, 0, 0);
    expect(formatExpiryBadge(new Date(nowMs + 3_600_000).toISOString(), nowMs, "de")?.label).toBe(
      "Läuft heute ab"
    );
    expect(formatExpiryBadge(new Date(nowMs + 3_600_000).toISOString(), nowMs, "en")?.label).toBe(
      "Expires today"
    );
    expect(
      formatExpiryBadge(new Date(nowMs + 3 * 86_400_000).toISOString(), nowMs, "en")?.label
    ).toBe("Expires in 3 days");

    const { container: deBadge } = render(getStatusBadge("completed", "de"));
    expect(deBadge.textContent).toBe("Abgeschlossen");
    cleanup();
    const { container: enBadge } = render(getStatusBadge("completed", "en"));
    expect(enBadge.textContent).toBe("Completed");
  });

  it("defaults to German, switches live via Sidebar & Settings toggles, persists in localStorage and syncs <html lang>", () => {
    const { unmount } = render(
      <LocaleProvider>
        <ThemeProvider>
          <LocaleProbe />
          <Sidebar />
          <AppearanceLanguageCard />
        </ThemeProvider>
      </LocaleProvider>
    );

    expect(screen.getByTestId("locale").textContent).toBe("de");
    expect(screen.getByTestId("intl").textContent).toBe("de-DE");
    expect(screen.getByTestId("nav-settings").textContent).toBe("Einstellungen");
    expect(document.documentElement.lang).toBe("de");
    expect(screen.getByRole("heading", { name: "Darstellung & Sprache" })).toBeTruthy();

    // Switch to English using the segmented LocaleToggle inside Sidebar/Settings
    const englishButtons = screen.getAllByRole("button", { name: "English" });
    fireEvent.click(englishButtons[0]);

    expect(screen.getByTestId("locale").textContent).toBe("en");
    expect(screen.getByTestId("intl").textContent).toBe("en-US");
    expect(screen.getByTestId("nav-settings").textContent).toBe("Settings");
    expect(document.documentElement.lang).toBe("en");
    expect(window.localStorage.getItem(LOCALE_STORAGE_KEY)).toBe("en");
    expect(screen.getByRole("heading", { name: "Appearance & Language" })).toBeTruthy();
    expect(screen.getByRole("link", { name: "Library" })).toBeTruthy();
    expect(screen.getByRole("link", { name: "Diagnostics" })).toBeTruthy();

    // Remount from persisted localStorage value ("en") and verify collapsed toggle switches back to "de"
    unmount();
    render(
      <LocaleProvider>
        <LocaleProbe />
        <LocaleToggle collapsed />
      </LocaleProvider>
    );

    expect(screen.getByTestId("locale").textContent).toBe("en");
    const collapsedToggle = screen.getByRole("button", { name: /Switch language/i });
    expect(collapsedToggle.textContent).toBe("EN");
    fireEvent.click(collapsedToggle);
    expect(screen.getByTestId("locale").textContent).toBe("de");
    expect(window.localStorage.getItem(LOCALE_STORAGE_KEY)).toBe("de");
  });
});

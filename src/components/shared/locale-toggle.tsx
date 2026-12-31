"use client";

import { Languages } from "lucide-react";
import { useLocale } from "@/contexts/locale-context";
import type { Locale } from "@/lib/i18n";
import { cn } from "@/lib/utils";

const LOCALE_OPTIONS: ReadonlyArray<{
  locale: Locale;
  code: string;
  labelKey: "locale.de" | "locale.en";
}> = [
  { locale: "de", code: "DE", labelKey: "locale.de" },
  { locale: "en", code: "EN", labelKey: "locale.en" },
];

/** Desktop DE / EN language switcher supporting full segmented and collapsed sidebar toggle modes. */
export function LocaleToggle({
  collapsed = false,
  compact = false,
}: {
  collapsed?: boolean;
  compact?: boolean;
}) {
  const { locale, setLocale, t } = useLocale();

  if (collapsed) {
    const next: Locale = locale === "de" ? "en" : "de";
    const currentLabel = t(locale === "de" ? "locale.de" : "locale.en");
    const nextLabel = t(next === "de" ? "locale.de" : "locale.en");
    return (
      <button
        type="button"
        onClick={() => setLocale(next)}
        title={t("locale.collapsedTitle", { current: currentLabel, next: nextLabel })}
        aria-label={t("locale.collapsedAria", { current: currentLabel })}
        className="w-full flex items-center justify-center rounded-lg p-2 text-xs font-semibold text-muted-foreground hover:bg-sidebar-accent hover:text-sidebar-accent-foreground transition-colors cursor-pointer"
      >
        {locale.toUpperCase()}
      </button>
    );
  }

  return (
    <fieldset
      aria-label={t("locale.ariaGroup")}
      className={cn(
        "grid grid-cols-2 gap-1 rounded-lg bg-muted/80 p-1 border-0 m-0",
        compact && "inline-grid w-auto"
      )}
    >
      {LOCALE_OPTIONS.map(({ locale: entryLocale, code, labelKey }) => {
        const active = locale === entryLocale;
        return (
          <button
            key={entryLocale}
            type="button"
            aria-pressed={active}
            onClick={() => setLocale(entryLocale)}
            className={cn(
              "flex items-center justify-center gap-1.5 rounded-md px-2 py-1.5 text-xs font-medium transition-colors cursor-pointer",
              active
                ? "bg-background text-foreground shadow-xs"
                : "text-muted-foreground hover:text-foreground"
            )}
          >
            {!compact && entryLocale === "de" && <Languages className="w-3.5 h-3.5 shrink-0" />}
            <span>{compact ? code : t(labelKey)}</span>
          </button>
        );
      })}
    </fieldset>
  );
}

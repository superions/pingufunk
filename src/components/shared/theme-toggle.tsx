"use client";

import { Monitor, Moon, Sun } from "lucide-react";
import { useLocale } from "@/contexts/locale-context";
import { useTheme, type ThemeMode } from "@/contexts/theme-context";
import { cn } from "@/lib/utils";

const OPTIONS: ReadonlyArray<{
  mode: ThemeMode;
  labelKey: "theme.light" | "theme.dark" | "theme.system";
  icon: typeof Sun;
}> = [
  { mode: "light", labelKey: "theme.light", icon: Sun },
  { mode: "dark", labelKey: "theme.dark", icon: Moon },
  { mode: "system", labelKey: "theme.system", icon: Monitor },
];

/** Desktop Light / Dark / System switcher supporting both full segmented and collapsed cycle modes. */
export function ThemeToggle({ collapsed = false }: { collapsed?: boolean }) {
  const { theme, setTheme } = useTheme();
  const { t } = useLocale();

  if (collapsed) {
    const idx = OPTIONS.findIndex((entry) => entry.mode === theme);
    const current = OPTIONS[idx] ?? OPTIONS[2];
    const next = OPTIONS[(idx + 1) % OPTIONS.length];
    const Icon = current.icon;
    const currentLabel = t(current.labelKey);
    const nextLabel = t(next.labelKey);
    return (
      <button
        type="button"
        onClick={() => setTheme(next.mode)}
        title={t("theme.collapsedTitle", { current: currentLabel, next: nextLabel })}
        aria-label={t("theme.collapsedAria", { current: currentLabel })}
        className="w-full flex items-center justify-center rounded-lg p-2 text-muted-foreground hover:bg-sidebar-accent hover:text-sidebar-accent-foreground transition-colors cursor-pointer"
      >
        <Icon className="w-4 h-4" />
      </button>
    );
  }

  return (
    <fieldset
      aria-label={t("theme.ariaGroup")}
      className="grid grid-cols-3 gap-1 rounded-lg bg-muted/80 p-1 border-0 m-0"
    >
      {OPTIONS.map(({ mode, labelKey, icon: Icon }) => {
        const active = theme === mode;
        return (
          <button
            key={mode}
            type="button"
            aria-pressed={active}
            onClick={() => setTheme(mode)}
            className={cn(
              "flex items-center justify-center gap-1 rounded-md px-2 py-1.5 text-xs font-medium transition-colors cursor-pointer",
              active
                ? "bg-background text-foreground shadow-xs"
                : "text-muted-foreground hover:text-foreground"
            )}
          >
            <Icon className="w-3.5 h-3.5 shrink-0" />
            <span>{t(labelKey)}</span>
          </button>
        );
      })}
    </fieldset>
  );
}

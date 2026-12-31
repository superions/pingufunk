"use client";

import { Monitor, Moon, Sun } from "lucide-react";
import { useTheme, type ThemeMode } from "@/contexts/theme-context";
import { cn } from "@/lib/utils";

const OPTIONS: ReadonlyArray<{
  mode: ThemeMode;
  label: string;
  icon: typeof Sun;
}> = [
  { mode: "light", label: "Hell", icon: Sun },
  { mode: "dark", label: "Dunkel", icon: Moon },
  { mode: "system", label: "System", icon: Monitor },
];

/** Desktop Light / Dark / System switcher supporting both full segmented and collapsed cycle modes. */
export function ThemeToggle({ collapsed = false }: { collapsed?: boolean }) {
  const { theme, setTheme } = useTheme();

  if (collapsed) {
    const idx = OPTIONS.findIndex((entry) => entry.mode === theme);
    const current = OPTIONS[idx] ?? OPTIONS[2];
    const next = OPTIONS[(idx + 1) % OPTIONS.length];
    const Icon = current.icon;
    return (
      <button
        type="button"
        onClick={() => setTheme(next.mode)}
        title={`Farbschema: ${current.label} (klicken für ${next.label})`}
        aria-label={`Farbschema wechseln (aktuell ${current.label})`}
        className="w-full flex items-center justify-center rounded-lg p-2 text-muted-foreground hover:bg-sidebar-accent hover:text-sidebar-accent-foreground transition-colors cursor-pointer"
      >
        <Icon className="w-4 h-4" />
      </button>
    );
  }

  return (
    <fieldset
      aria-label="Farbschema wählen"
      className="grid grid-cols-3 gap-1 rounded-lg bg-muted/80 p-1 border-0 m-0"
    >
      {OPTIONS.map(({ mode, label, icon: Icon }) => {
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
            <span>{label}</span>
          </button>
        );
      })}
    </fieldset>
  );
}

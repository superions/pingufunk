"use client";

import { useEffect, useRef, useState } from "react";
import { Brand } from "@/components/brand";
import Link from "next/link";
import { usePathname } from "next/navigation";
import {
  LayoutDashboard,
  Search,
  Download,
  Tv,
  Settings2,
  Settings,
  Wand2,
  FileSearch,
  LogOut,
  Monitor,
  Moon,
  Sun,
} from "lucide-react";
import { apiFetch } from "@/lib/api-client";
import {
  applyThemePreference,
  persistThemePreference,
  readStoredTheme,
  type ThemePreference,
} from "@/lib/theme";
import { cn } from "@/lib/utils";

interface NavItem {
  href: string;
  label: string;
  icon: React.ComponentType<{ className?: string }>;
}

const navGroups: { items: NavItem[] }[] = [
  {
    items: [
      { href: "/", label: "Dashboard", icon: LayoutDashboard },
      { href: "/search", label: "Suche", icon: Search },
      { href: "/downloads", label: "Downloads", icon: Download },
      { href: "/logs", label: "Diagnose", icon: FileSearch },
    ],
  },
  {
    items: [
      { href: "/shows", label: "Bestand", icon: Tv },
      { href: "/rulesets", label: "Rulesets", icon: Settings2 },
    ],
  },
  {
    items: [
      { href: "/settings", label: "Einstellungen", icon: Settings },
      { href: "/setup", label: "Setup", icon: Wand2 },
    ],
  },
];

const THEME_OPTIONS: Array<{
  value: ThemePreference;
  label: string;
  icon: React.ComponentType<{ className?: string }>;
}> = [
  { value: "light", label: "Hell", icon: Sun },
  { value: "dark", label: "Dunkel", icon: Moon },
  { value: "system", label: "System", icon: Monitor },
];

interface SidebarProps {
  className?: string;
}

export function Sidebar({ className }: SidebarProps) {
  const pathname = usePathname();
  const [canLogout, setCanLogout] = useState(false);
  const [loggingOut, setLoggingOut] = useState(false);
  // Null until post-mount hydration so Effect 2 never briefly applies "system" over a stored "dark"/"light" preference.
  const [theme, setTheme] = useState<ThemePreference | null>(null);
  const checkedSession = useRef(false);

  useEffect(() => {
    const initial = readStoredTheme();
    setTheme(initial);
    applyThemePreference(initial);
  }, []);

  useEffect(() => {
    if (theme === null) return;
    applyThemePreference(theme);
    if (theme !== "system" || typeof window === "undefined" || !window.matchMedia) return;
    const media = window.matchMedia("(prefers-color-scheme: dark)");
    const handleChange = () => applyThemePreference("system");
    if (typeof media.addEventListener === "function") {
      media.addEventListener("change", handleChange);
      return () => media.removeEventListener("change", handleChange);
    }
    return undefined;
  }, [theme]);

  useEffect(() => {
    if (pathname === "/login") {
      checkedSession.current = false;
      setCanLogout(false);
      return;
    }
    if (checkedSession.current) return;
    let cancelled = false;
    void (async () => {
      try {
        const data = await apiFetch<{ enabled?: boolean; authenticated?: boolean }>(
          "/api/auth/session"
        );
        if (!cancelled) {
          checkedSession.current = true;
          setCanLogout(Boolean(data?.enabled && data?.authenticated));
        }
      } catch {
        // Ignore transient session lookup failures; proxy enforces auth server-side.
        if (!cancelled) {
          checkedSession.current = true;
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [pathname]);

  if (pathname === "/login") {
    return null;
  }

  const activeTheme: ThemePreference = theme ?? "system";

  const handleSelectTheme = (next: ThemePreference) => {
    setTheme(next);
    persistThemePreference(next);
  };

  const handleLogout = async () => {
    if (loggingOut) return;
    setLoggingOut(true);
    try {
      await apiFetch("/api/auth/logout", { method: "POST" });
    } catch {
      /* Redirect to /login even if session was already invalidated. */
    } finally {
      window.location.assign("/login");
    }
  };

  const labelRevealClass =
    "whitespace-nowrap opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 lg:opacity-100 transition-opacity";

  return (
    <aside
      className={cn(
        "group flex flex-col bg-card border-r border-border h-full shrink-0",
        // Compact desktop width: icons only, expand on hover or keyboard focus-within; wide desktop: full sidebar
        "w-16 hover:w-60 focus-within:w-60 transition-all duration-300 overflow-hidden lg:w-60",
        className
      )}
    >
      {/* Logo */}
      <div className="p-4 border-b border-border">
        <Link href="/" className="flex items-center gap-3" title="Pingufunk Dashboard">
          <Brand wordmarkClassName={labelRevealClass} />
        </Link>
      </div>

      {/* Navigation */}
      <nav aria-label="Hauptnavigation" className="flex-1 p-2 space-y-4 overflow-y-auto">
        {navGroups.map((group, groupIndex) => (
          <div key={groupIndex} className="space-y-1">
            {groupIndex > 0 && <div className="h-px bg-border mx-2 my-2" />}
            {group.items.map((item) => {
              const isActive = pathname === item.href;
              return (
                <Link
                  key={item.href}
                  href={item.href}
                  title={item.label}
                  aria-current={isActive ? "page" : undefined}
                  className={cn(
                    "flex items-center gap-3 px-3 py-2 rounded-lg transition-colors",
                    "hover:bg-accent hover:text-accent-foreground",
                    isActive && "bg-accent text-accent-foreground font-medium"
                  )}
                >
                  <item.icon className="w-5 h-5 flex-shrink-0" />
                  <span className={labelRevealClass}>{item.label}</span>
                </Link>
              );
            })}
          </div>
        ))}
      </nav>

      {/* Footer: Theme switcher + optional Logout */}
      <div className="p-2 border-t border-border space-y-1">
        <fieldset className="border-0 p-0 m-0 min-w-0">
          <legend className="sr-only">Darstellung wählen</legend>
          <div className="flex flex-col lg:flex-row group-hover:flex-row group-focus-within:flex-row items-stretch gap-1 rounded-lg bg-muted/50 p-1">
            {THEME_OPTIONS.map((opt) => {
              const Icon = opt.icon;
              const active = activeTheme === opt.value;
              return (
                <button
                  key={opt.value}
                  type="button"
                  title={`Design: ${opt.label}`}
                  aria-label={`Design: ${opt.label}`}
                  aria-pressed={active}
                  onClick={() => handleSelectTheme(opt.value)}
                  className={cn(
                    "flex flex-auto items-center justify-center gap-1 rounded-md px-1.5 py-1.5 text-[11px] whitespace-nowrap transition-colors",
                    active
                      ? "bg-background text-foreground font-medium shadow-xs"
                      : "text-muted-foreground hover:text-foreground"
                  )}
                >
                  <Icon className="w-3.5 h-3.5 shrink-0" />
                  <span className="hidden lg:inline group-hover:inline group-focus-within:inline">
                    {opt.label}
                  </span>
                </button>
              );
            })}
          </div>
        </fieldset>

        {canLogout && (
          <button
            type="button"
            title="Abmelden"
            onClick={() => void handleLogout()}
            disabled={loggingOut}
            className={cn(
              "w-full flex items-center gap-3 px-3 py-2 rounded-lg transition-colors text-left text-sm",
              "text-muted-foreground hover:bg-accent hover:text-accent-foreground disabled:opacity-50"
            )}
          >
            <LogOut className="w-5 h-5 flex-shrink-0" />
            <span className={labelRevealClass}>Abmelden</span>
          </button>
        )}
      </div>
    </aside>
  );
}

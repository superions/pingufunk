"use client";

import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import {
  Download,
  FileSearch,
  LayoutDashboard,
  LogOut,
  PanelLeftClose,
  PanelLeftOpen,
  Search,
  Settings,
  Settings2,
  Tv,
  Wand2,
} from "lucide-react";
import { Brand } from "@/components/brand";
import { ThemeToggle } from "@/components/shared/theme-toggle";
import {
  LIVE_STATUS_LABELS,
  useLiveEventsStatus,
  type LiveConnectionStatus,
} from "@/contexts/live-events-context";
import { apiFetch } from "@/lib/api-client";
import { cn } from "@/lib/utils";

interface NavItem {
  href: string;
  label: string;
  icon: React.ComponentType<{ className?: string }>;
  badgeKey?: "activeDownloads" | "expiringSoon";
}

const navGroups: { label: string; items: NavItem[] }[] = [
  {
    label: "Betrieb",
    items: [
      { href: "/", label: "Dashboard", icon: LayoutDashboard },
      { href: "/search", label: "Suche", icon: Search },
      { href: "/downloads", label: "Downloads", icon: Download, badgeKey: "activeDownloads" },
      { href: "/logs", label: "Diagnose", icon: FileSearch },
    ],
  },
  {
    label: "Bibliothek",
    items: [
      { href: "/shows", label: "Bestand", icon: Tv, badgeKey: "expiringSoon" },
      { href: "/rulesets", label: "Rulesets", icon: Settings2 },
    ],
  },
  {
    label: "System",
    items: [
      { href: "/settings", label: "Einstellungen", icon: Settings },
      { href: "/setup", label: "Setup", icon: Wand2 },
    ],
  },
];

const SIDEBAR_COLLAPSED_KEY = "pingufunk-sidebar-collapsed";

const SSE_DOT_CLASS: Record<LiveConnectionStatus, string> = {
  connected: "bg-status-success",
  connecting: "bg-status-warning animate-pulse",
  limit_reached: "bg-status-error",
  polling: "bg-muted-foreground",
};

interface SidebarProps {
  className?: string;
}

export function Sidebar({ className }: SidebarProps) {
  const pathname = usePathname();
  const { status: sseStatus, badges } = useLiveEventsStatus();
  const [collapsed, setCollapsed] = useState(false);
  const [canLogout, setCanLogout] = useState(false);
  const [loggingOut, setLoggingOut] = useState(false);
  const checkedSession = useRef(false);

  useEffect(() => {
    try {
      const saved = window.localStorage.getItem(SIDEBAR_COLLAPSED_KEY);
      if (saved === "1") setCollapsed(true);
      else if (saved === "0") setCollapsed(false);
      else if (
        typeof window.innerWidth === "number" &&
        window.innerWidth > 0 &&
        window.innerWidth < 1024
      ) {
        setCollapsed(true);
      }
    } catch {
      /* Ignore storage restrictions in headless/test environments. */
    }
  }, []);

  // Global desktop keyboard shortcut: `/` focuses page search input or jumps to `/search`.
  useEffect(() => {
    if (pathname === "/login") return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.metaKey || event.ctrlKey || event.altKey) return;
      const target = event.target as HTMLElement | null;
      const isEditable =
        target &&
        (target.tagName === "INPUT" ||
          target.tagName === "TEXTAREA" ||
          target.tagName === "SELECT" ||
          target.isContentEditable);

      if (event.key === "/" && !isEditable) {
        const searchInput = document.querySelector<HTMLInputElement>(
          'input[data-search-input="true"], input[type="search"]'
        );
        if (searchInput) {
          event.preventDefault();
          searchInput.focus();
          searchInput.select();
        } else if (pathname !== "/search") {
          event.preventDefault();
          const navLink = document.querySelector<HTMLAnchorElement>('nav a[href="/search"]');
          if (navLink) navLink.click();
          else window.location.assign("/search");
        }
      } else if (event.key === "Escape" && target?.matches?.('input[data-search-input="true"]')) {
        target.blur();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [pathname]);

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
        const data = await apiFetch<{
          enabled?: boolean;
          authenticated?: boolean;
          mode?: "none" | "password" | "forward-auth";
        }>("/api/auth/session");
        if (!cancelled) {
          checkedSession.current = true;
          setCanLogout(
            Boolean(data?.enabled && data?.authenticated && data?.mode !== "forward-auth")
          );
        }
      } catch {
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

  const toggleCollapsed = () => {
    setCollapsed((prev) => {
      const next = !prev;
      try {
        window.localStorage.setItem(SIDEBAR_COLLAPSED_KEY, next ? "1" : "0");
      } catch {
        /* Ignore storage errors. */
      }
      return next;
    });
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

  return (
    <aside
      aria-label="Hauptnavigation"
      className={cn(
        "flex flex-col bg-sidebar text-sidebar-foreground border-r border-sidebar-border h-full shrink-0 transition-[width] duration-200 focus-within:outline-none",
        collapsed ? "w-16" : "w-60",
        className
      )}
    >
      {/* Header with Brand + explicit collapse/expand toggle (no jarring hover layout shift) */}
      <div
        className={cn(
          "flex items-center border-b border-sidebar-border h-16 px-3",
          collapsed ? "justify-center" : "justify-between gap-2"
        )}
      >
        <Link
          href="/"
          title="Pingufunk Dashboard"
          className={cn("flex items-center gap-2.5 min-w-0", collapsed && "sr-only")}
        >
          <Brand />
        </Link>
        <button
          type="button"
          onClick={toggleCollapsed}
          aria-expanded={!collapsed}
          aria-label={collapsed ? "Seitenleiste ausklappen" : "Seitenleiste einklappen"}
          title={collapsed ? "Seitenleiste ausklappen" : "Seitenleiste einklappen"}
          className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-sidebar-accent hover:text-sidebar-accent-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sidebar-ring cursor-pointer"
        >
          {collapsed ? (
            <PanelLeftOpen className="h-4 w-4" />
          ) : (
            <PanelLeftClose className="h-4 w-4" />
          )}
        </button>
      </div>

      {/* Navigation */}
      <nav aria-label="Bereiche" className="flex-1 p-2 space-y-4 overflow-y-auto">
        {navGroups.map((group, groupIndex) => (
          <div key={group.label} className="space-y-1">
            {groupIndex > 0 && <div className="h-px bg-sidebar-border mx-2 my-2" />}
            {!collapsed && (
              <p className="px-3 pb-1 text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
                {group.label}
              </p>
            )}
            {group.items.map((item) => {
              const isActive =
                item.href === "/"
                  ? pathname === "/"
                  : pathname === item.href || pathname.startsWith(`${item.href}/`);
              const count = item.badgeKey ? badges[item.badgeKey] : 0;
              return (
                <Link
                  key={item.href}
                  href={item.href}
                  aria-current={isActive ? "page" : undefined}
                  title={collapsed ? item.label : undefined}
                  className={cn(
                    "relative flex items-center gap-3 rounded-lg px-3 py-2 text-sm transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sidebar-ring",
                    collapsed && "justify-center px-2",
                    isActive
                      ? "bg-sidebar-accent text-sidebar-accent-foreground font-medium"
                      : "text-sidebar-foreground/85 hover:bg-sidebar-accent/70 hover:text-sidebar-accent-foreground"
                  )}
                >
                  <item.icon className="h-4 w-4 shrink-0" />
                  <span className={cn("truncate flex-1", collapsed && "sr-only")}>
                    {item.label}
                  </span>
                  {count > 0 && !collapsed && (
                    <span
                      className={cn(
                        "rounded-full px-1.5 py-0.5 text-[11px] font-semibold tabular-nums leading-none",
                        item.badgeKey === "expiringSoon"
                          ? "bg-status-warning-surface text-status-warning border border-status-warning-border"
                          : "bg-status-info-surface text-status-info border border-status-info-border"
                      )}
                    >
                      {count}
                    </span>
                  )}
                  {count > 0 && collapsed && (
                    <span
                      aria-hidden="true"
                      className={cn(
                        "absolute right-1.5 top-1.5 h-2 w-2 rounded-full",
                        item.badgeKey === "expiringSoon" ? "bg-status-warning" : "bg-status-info"
                      )}
                    />
                  )}
                </Link>
              );
            })}
          </div>
        ))}
      </nav>

      {/* Footer: SSE status + Theme Switcher + optional Logout */}
      <div className="p-2.5 border-t border-sidebar-border space-y-2">
        <div
          title={`Live-Updates: ${LIVE_STATUS_LABELS[sseStatus]}`}
          className={cn(
            "flex items-center gap-2 rounded-md px-2 py-1 text-xs text-muted-foreground",
            collapsed && "justify-center px-0"
          )}
        >
          <span
            aria-hidden="true"
            className={cn("h-2 w-2 shrink-0 rounded-full", SSE_DOT_CLASS[sseStatus])}
          />
          {!collapsed && <span className="truncate">Live: {LIVE_STATUS_LABELS[sseStatus]}</span>}
        </div>

        <ThemeToggle collapsed={collapsed} />

        {canLogout && (
          <button
            type="button"
            onClick={() => void handleLogout()}
            disabled={loggingOut}
            title={collapsed ? "Abmelden" : undefined}
            aria-label="Abmelden"
            className={cn(
              "w-full flex items-center gap-3 px-3 py-2 rounded-lg transition-colors text-left text-sm cursor-pointer",
              "text-muted-foreground hover:bg-sidebar-accent hover:text-sidebar-accent-foreground disabled:opacity-50",
              collapsed && "justify-center px-2"
            )}
          >
            <LogOut className="h-4 w-4 shrink-0" />
            <span className={cn("whitespace-nowrap", collapsed && "sr-only")}>Abmelden</span>
          </button>
        )}
      </div>
    </aside>
  );
}

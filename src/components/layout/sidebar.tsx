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
} from "lucide-react";
import { apiFetch } from "@/lib/api-client";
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

interface SidebarProps {
  className?: string;
}

export function Sidebar({ className }: SidebarProps) {
  const pathname = usePathname();
  const [canLogout, setCanLogout] = useState(false);
  const [loggingOut, setLoggingOut] = useState(false);
  const checkedSession = useRef(false);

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
      className={cn(
        "group flex flex-col bg-card border-r border-border h-full shrink-0",
        // Compact desktop width: icons only, expand on hover; wide desktop: full sidebar
        "w-16 hover:w-60 transition-all duration-300 overflow-hidden lg:w-60",
        className
      )}
    >
      {/* Logo */}
      <div className="p-4 border-b border-border">
        <Link href="/" className="flex items-center gap-3">
          <Brand wordmarkClassName="opacity-0 group-hover:opacity-100 lg:opacity-100 transition-opacity" />
        </Link>
      </div>

      {/* Navigation */}
      <nav className="flex-1 p-2 space-y-4 overflow-y-auto">
        {navGroups.map((group, groupIndex) => (
          <div key={groupIndex} className="space-y-1">
            {groupIndex > 0 && <div className="h-px bg-border mx-2 my-2" />}
            {group.items.map((item) => {
              const isActive = pathname === item.href;
              return (
                <Link
                  key={item.href}
                  href={item.href}
                  className={cn(
                    "flex items-center gap-3 px-3 py-2 rounded-lg transition-colors",
                    "hover:bg-accent hover:text-accent-foreground",
                    isActive && "bg-accent text-accent-foreground font-medium"
                  )}
                >
                  <item.icon className="w-5 h-5 flex-shrink-0" />
                  <span className="whitespace-nowrap opacity-0 group-hover:opacity-100 lg:opacity-100 transition-opacity">
                    {item.label}
                  </span>
                </Link>
              );
            })}
          </div>
        ))}
      </nav>

      {canLogout && (
        <div className="p-2 border-t border-border">
          <button
            type="button"
            onClick={() => void handleLogout()}
            disabled={loggingOut}
            className={cn(
              "w-full flex items-center gap-3 px-3 py-2 rounded-lg transition-colors text-left text-sm",
              "text-muted-foreground hover:bg-accent hover:text-accent-foreground disabled:opacity-50"
            )}
          >
            <LogOut className="w-5 h-5 flex-shrink-0" />
            <span className="whitespace-nowrap opacity-0 group-hover:opacity-100 lg:opacity-100 transition-opacity">
              Abmelden
            </span>
          </button>
        </div>
      )}
    </aside>
  );
}

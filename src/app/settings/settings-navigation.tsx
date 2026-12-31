"use client";

import { useMemo } from "react";
import { Database, Info, Key, PlaySquare, Search, Settings, Sliders } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { TabsList, TabsTrigger } from "@/components/ui/tabs";
import { searchSettingsSections, type SettingsTab } from "./settings-search-index";

interface SettingsSearchBarProps {
  searchQuery: string;
  activeTab: SettingsTab;
  onSearchChange: (value: string) => void;
  onSelectTab: (tab: SettingsTab) => void;
}

export function SettingsSearchBar({
  searchQuery,
  activeTab,
  onSearchChange,
  onSelectTab,
}: SettingsSearchBarProps) {
  const searchMatches = useMemo(() => searchSettingsSections(searchQuery), [searchQuery]);

  return (
    <div className="space-y-2">
      <div className="relative max-w-xl">
        <Search className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-muted-foreground" />
        <Input
          aria-label="Einstellungen durchsuchen"
          placeholder="Einstellung suchen (z. B. Proxy, Sonarr, SponsorBlock, Backup)…"
          value={searchQuery}
          onChange={(e) => onSearchChange(e.target.value)}
          className="pl-9"
        />
      </div>
      {searchQuery.trim() !== "" && (
        <div className="flex flex-wrap items-center gap-2 text-xs">
          {searchMatches.length === 0 ? (
            <span className="text-muted-foreground">
              Keine passende Einstellungs-Sektion gefunden.
            </span>
          ) : (
            searchMatches.map((match) => (
              <Button
                key={`${match.tab}-${match.label}`}
                type="button"
                size="xs"
                variant={activeTab === match.tab ? "secondary" : "outline"}
                onClick={() => onSelectTab(match.tab)}
              >
                {match.label}
                <Badge variant="outline" className="ml-1 text-[10px]">
                  {match.tab}
                </Badge>
              </Button>
            ))
          )}
        </div>
      )}
    </div>
  );
}

const TAB_ITEMS: readonly { value: SettingsTab; label: string; icon: typeof Settings }[] = [
  { value: "general", label: "Allgemein", icon: Settings },
  { value: "api", label: "API-Keys", icon: Key },
  { value: "matching", label: "Matching", icon: Sliders },
  { value: "youtube", label: "YouTube", icon: PlaySquare },
  { value: "cache", label: "Cache", icon: Database },
  { value: "system", label: "System", icon: Info },
];

export function SettingsTabsBar({
  dirtyTabs,
}: {
  dirtyTabs: Partial<Record<SettingsTab, number>>;
}) {
  return (
    <TabsList className="grid w-full grid-cols-6">
      {TAB_ITEMS.map(({ value, label, icon: Icon }) => (
        <TabsTrigger key={value} value={value} className="flex items-center gap-1.5">
          <Icon className="w-4 h-4" />
          <span>{label}</span>
          {dirtyTabs[value] ? (
            <span
              aria-label={`${dirtyTabs[value]} ungespeicherte Änderungen`}
              className="ml-1 inline-flex h-2 w-2 rounded-full bg-status-warning"
            />
          ) : null}
        </TabsTrigger>
      ))}
    </TabsList>
  );
}

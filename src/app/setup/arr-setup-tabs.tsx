"use client";

import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Button } from "@/components/ui/button";
import { Copy } from "lucide-react";
import type { PingufunkApiKeyStatus } from "@/contexts/settings-context";

interface ArrTabConfig {
  id: "sonarr" | "radarr" | "prowlarr";
  label: string;
  indexerNav: string;
  indexerChoice: string;
  clientNav: string;
  categoryLabel: string;
  categoryValue: string;
  footnote?: string;
}

const ARR_TABS: ArrTabConfig[] = [
  {
    id: "sonarr",
    label: "Sonarr",
    indexerNav: "1. Öffne Sonarr → Settings → Indexers",
    indexerChoice: '2. Klicke auf "+" und wähle "Newznab"',
    clientNav: "1. Öffne Sonarr → Settings → Download Clients",
    categoryLabel: "Category:",
    categoryValue: "sonarr",
  },
  {
    id: "radarr",
    label: "Radarr",
    indexerNav: "1. Öffne Radarr → Settings → Indexers",
    indexerChoice: '2. Klicke auf "+" und wähle "Newznab"',
    clientNav: "1. Öffne Radarr → Settings → Download Clients",
    categoryLabel: "Category:",
    categoryValue: "radarr",
  },
  {
    id: "prowlarr",
    label: "Prowlarr",
    indexerNav: "1. Öffne Prowlarr → Indexers",
    indexerChoice: '2. Klicke auf "+" und wähle "Generic Newznab"',
    clientNav: "1. Öffne Prowlarr → Settings → Download Clients",
    categoryLabel: "Default Category:",
    categoryValue: "sonarr",
    footnote:
      "Prowlarr synchronisiert den Indexer automatisch zu deinen anderen *arr Apps. Den Download-Client synchronisiert Prowlarr nicht. Richte Pingufunk dafür zusätzlich direkt in Sonarr und Radarr ein. Der Download-Client hier ist nur für manuelle Downloads aus Prowlarr gedacht.",
  },
];

export function ArrSetupTabs({
  baseUrl,
  hostname,
  port,
  pingufunkApiKeyStatus = "missing",
  onCopy,
}: {
  baseUrl: string;
  hostname: string;
  port: string;
  pingufunkApiKeyStatus?: PingufunkApiKeyStatus;
  onCopy: (text: string) => void;
}) {
  const newznabUrl = `${baseUrl}/api/newznab`;
  const apiKeyDisplay =
    pingufunkApiKeyStatus === "present"
      ? "Dein serverseitig konfigurierter PINGUFUNK_API_KEY"
      : pingufunkApiKeyStatus === "invalid"
        ? "PINGUFUNK_API_KEY fehlkonfiguriert (Server-Umgebung prüfen)"
        : "pingufunk";

  return (
    <Tabs defaultValue="sonarr">
      <TabsList className="w-full">
        {ARR_TABS.map((tab) => (
          <TabsTrigger key={tab.id} value={tab.id} className="flex-1">
            {tab.label}
          </TabsTrigger>
        ))}
      </TabsList>

      {ARR_TABS.map((tab) => (
        <TabsContent key={tab.id} value={tab.id} className="space-y-4 mt-4">
          <div className="space-y-3">
            <h3 className="font-semibold text-sm text-muted-foreground uppercase tracking-wide">
              Indexer
            </h3>
            <p className="font-medium">{tab.indexerNav}</p>
            <p className="font-medium">{tab.indexerChoice}</p>
            <p className="font-medium">3. Trage folgende Werte ein:</p>

            <div className="bg-muted p-3 rounded-lg space-y-2">
              <div className="flex items-center justify-between">
                <span className="text-sm">Name:</span>
                <code className="bg-background px-2 py-1 rounded text-sm">Pingufunk</code>
              </div>
              <div className="flex items-center justify-between">
                <span className="text-sm">URL:</span>
                <div className="flex items-center gap-2">
                  <code className="bg-background px-2 py-1 rounded text-sm">{newznabUrl}</code>
                  <Button
                    variant="ghost"
                    size="sm"
                    aria-label={`Newznab-URL für ${tab.label} kopieren`}
                    onClick={() => onCopy(newznabUrl)}
                  >
                    <Copy className="w-4 h-4" />
                  </Button>
                </div>
              </div>
              <div className="flex items-center justify-between gap-2">
                <span className="text-sm">API Key:</span>
                <code className="bg-background px-2 py-1 rounded text-sm">{apiKeyDisplay}</code>
              </div>
            </div>

            <p className="font-medium">4. Klicke &quot;Test&quot; und dann &quot;Save&quot;</p>

            <hr className="my-4" />

            <h3 className="font-semibold text-sm text-muted-foreground uppercase tracking-wide">
              Download Client
            </h3>
            <p className="font-medium">{tab.clientNav}</p>
            <p className="font-medium">2. Klicke auf &quot;+&quot; und wähle &quot;SABnzbd&quot;</p>
            <p className="font-medium">3. Trage folgende Werte ein:</p>

            <div className="bg-muted p-3 rounded-lg space-y-2">
              <div className="flex items-center justify-between">
                <span className="text-sm">Name:</span>
                <code className="bg-background px-2 py-1 rounded text-sm">Pingufunk</code>
              </div>
              <div className="flex items-center justify-between flex-wrap gap-1">
                <span className="text-sm">Host:</span>
                <div className="flex items-center gap-2">
                  <code className="bg-background px-2 py-1 rounded text-sm">{hostname}</code>
                  <Button
                    variant="ghost"
                    size="sm"
                    aria-label={`Host für ${tab.label} kopieren`}
                    onClick={() => onCopy(hostname)}
                  >
                    <Copy className="w-4 h-4" />
                  </Button>
                </div>
              </div>
              <div className="flex items-center justify-between">
                <span className="text-sm">Port:</span>
                <code className="bg-background px-2 py-1 rounded text-sm">{port}</code>
              </div>
              <div className="flex items-center justify-between gap-2">
                <span className="text-sm">API Key:</span>
                <code className="bg-background px-2 py-1 rounded text-sm">{apiKeyDisplay}</code>
              </div>
              <div className="flex items-center justify-between">
                <span className="text-sm">{tab.categoryLabel}</span>
                <code className="bg-background px-2 py-1 rounded text-sm">{tab.categoryValue}</code>
              </div>
            </div>
            <p className="text-xs text-muted-foreground">
              Docker: Verwende den Container-Namen (z.B.{" "}
              <code className="bg-muted px-1 rounded">pingufunk</code>) statt localhost.
            </p>

            <p className="font-medium">4. Klicke &quot;Test&quot; und dann &quot;Save&quot;</p>
            {tab.footnote && <p className="text-sm text-muted-foreground">{tab.footnote}</p>}
          </div>
        </TabsContent>
      ))}
    </Tabs>
  );
}

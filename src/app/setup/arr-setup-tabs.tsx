"use client";

import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { CopyButton } from "@/components/shared/copy-button";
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
      "Prowlarr synchronisiert den Indexer automatisch zu deinen anderen *arr Apps. Den Download-Client synchronisiert Prowlarr nicht. Richte Pingufunk dafür zusätzlich direkt in Sonarr und Radarr ein.",
  },
];

export function ArrSetupTabs({
  baseUrl,
  hostname,
  port,
  pingufunkApiKeyStatus = "missing",
}: {
  baseUrl: string;
  hostname: string;
  port: string;
  pingufunkApiKeyStatus?: PingufunkApiKeyStatus;
}) {
  const newznabUrl = `${baseUrl}/api/newznab`;
  const apiKeyDisplay =
    pingufunkApiKeyStatus === "present"
      ? "Dein serverseitig konfigurierter PINGUFUNK_API_KEY"
      : pingufunkApiKeyStatus === "invalid"
        ? "PINGUFUNK_API_KEY fehlkonfiguriert (Server-Umgebung prüfen)"
        : "pingufunk";
  const apiKeyCopyValue = pingufunkApiKeyStatus === "missing" ? "pingufunk" : "PINGUFUNK_API_KEY";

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
            <h3 className="font-semibold text-xs text-muted-foreground uppercase tracking-wide">
              Indexer
            </h3>
            <p className="text-sm font-medium">{tab.indexerNav}</p>
            <p className="text-sm font-medium">{tab.indexerChoice}</p>
            <p className="text-sm font-medium">3. Trage folgende Werte ein:</p>

            <div className="bg-muted p-3 rounded-lg space-y-2 text-sm">
              <div className="flex items-center justify-between gap-2">
                <span>Name:</span>
                <code className="bg-background px-2 py-1 rounded">Pingufunk</code>
              </div>
              <div className="flex items-center justify-between gap-2">
                <span>URL:</span>
                <div className="flex items-center gap-1.5 min-w-0">
                  <code className="bg-background px-2 py-1 rounded truncate">{newznabUrl}</code>
                  <CopyButton value={newznabUrl} label="URL kopieren" size="icon" variant="ghost" />
                </div>
              </div>
              <div className="flex items-center justify-between gap-2">
                <span>API Key:</span>
                <div className="flex items-center gap-1.5 min-w-0">
                  <code className="bg-background px-2 py-1 rounded truncate">{apiKeyDisplay}</code>
                  <CopyButton
                    value={apiKeyCopyValue}
                    label="API-Key-Hinweis kopieren"
                    size="icon"
                    variant="ghost"
                  />
                </div>
              </div>
            </div>

            <p className="text-sm font-medium">
              4. Klicke &quot;Test&quot; und dann &quot;Save&quot;
            </p>

            <hr className="my-4" />

            <h3 className="font-semibold text-xs text-muted-foreground uppercase tracking-wide">
              Download Client
            </h3>
            <p className="text-sm font-medium">{tab.clientNav}</p>
            <p className="text-sm font-medium">
              2. Klicke auf &quot;+&quot; und wähle &quot;SABnzbd&quot;
            </p>
            <p className="text-sm font-medium">3. Trage folgende Werte ein:</p>

            <div className="bg-muted p-3 rounded-lg space-y-2 text-sm">
              <div className="flex items-center justify-between gap-2">
                <span>Name:</span>
                <code className="bg-background px-2 py-1 rounded">Pingufunk</code>
              </div>
              <div className="flex items-center justify-between gap-2">
                <span>Host:</span>
                <div className="flex items-center gap-1.5">
                  <code className="bg-background px-2 py-1 rounded">{hostname}</code>
                  <CopyButton value={hostname} label="Host kopieren" size="icon" variant="ghost" />
                </div>
              </div>
              <div className="flex items-center justify-between gap-2">
                <span>Port:</span>
                <div className="flex items-center gap-1.5">
                  <code className="bg-background px-2 py-1 rounded tabular-nums">{port}</code>
                  <CopyButton value={port} label="Port kopieren" size="icon" variant="ghost" />
                </div>
              </div>
              <div className="flex items-center justify-between gap-2">
                <span>API Key:</span>
                <div className="flex items-center gap-1.5 min-w-0">
                  <code className="bg-background px-2 py-1 rounded truncate">{apiKeyDisplay}</code>
                  <CopyButton
                    value={apiKeyCopyValue}
                    label="API-Key-Hinweis kopieren"
                    size="icon"
                    variant="ghost"
                  />
                </div>
              </div>
              <div className="flex items-center justify-between gap-2">
                <span>{tab.categoryLabel}</span>
                <div className="flex items-center gap-1.5">
                  <code className="bg-background px-2 py-1 rounded">{tab.categoryValue}</code>
                  <CopyButton
                    value={tab.categoryValue}
                    label="Kategorie kopieren"
                    size="icon"
                    variant="ghost"
                  />
                </div>
              </div>
            </div>

            <div className="rounded-md border bg-muted/40 p-3 text-xs text-muted-foreground space-y-1.5">
              <p>
                <strong>Docker / Port:</strong> Im Container lauscht Pingufunk standardmäßig auf
                Port <code>6767</code> (Host z. B. Containername <code>pingufunk</code> statt{" "}
                <code>localhost</code>; lokale Entwicklung nutzt Port <code>3000</code>).
              </p>
              <p>
                <strong>Reverse-Proxy:</strong> Hinter einem Reverse-Proxy{" "}
                <code>PINGUFUNK_PUBLIC_URL</code> setzen (optional inkl. Unterpfad) und bei
                Forward-Auth zusätzlich <code>PINGUFUNK_FORWARD_AUTH_SECRET_FILE</code>{" "}
                konfigurieren.
              </p>
              <p>
                <strong>Optionaler Rückkanal (Arr-Bestand):</strong> Unter{" "}
                <em>Einstellungen → Matching</em> lassen sich Sonarr und Radarr lesend anbinden, um
                fehlende Episoden/Filme, Ablauf-Radar und Cutoff-Upgrades direkt in <em>Bestand</em>{" "}
                anzuzeigen.
              </p>
            </div>

            <p className="text-sm font-medium">
              4. Klicke &quot;Test&quot; und dann &quot;Save&quot;
            </p>
            {tab.footnote && <p className="text-xs text-muted-foreground">{tab.footnote}</p>}
          </div>
        </TabsContent>
      ))}
    </Tabs>
  );
}

"use client";

import { Loader2, Save } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import type { PingufunkApiKeyStatus } from "@/contexts/settings-context";
import type { useSettingsForm } from "@/hooks/use-settings-form";
import { normalizeSetting, SETTING_DEFINITIONS } from "@/lib/settings-schema";

interface YoutubeOptionsCardProps {
  form: ReturnType<typeof useSettingsForm>;
  secretStatuses?: Partial<Record<string, PingufunkApiKeyStatus>>;
}

function statusBadgeLabel(status: PingufunkApiKeyStatus | undefined): string {
  if (status === "present") return "Konfiguriert";
  if (status === "invalid") return "Fehlkonfiguriert";
  return "Nicht konfiguriert";
}

/** Opt-in YouTube runtime policy controls and read-only server secret/cookies status badges. */
export function YoutubeOptionsCard({ form, secretStatuses }: YoutubeOptionsCardProps) {
  const { getFieldValue, setFieldValue, handleSave, isSaving } = form;
  const maxEntriesRaw = getFieldValue("youtube.maxEntriesPerSource");
  const maxEntriesError = normalizeSetting("youtube.maxEntriesPerSource", maxEntriesRaw) === null;
  const cookiesStatus = secretStatuses?.PINGUFUNK_YOUTUBE_COOKIES_FILE;
  const poTokenStatus = secretStatuses?.PINGUFUNK_YOUTUBE_PO_TOKEN;
  const proxyStatus = secretStatuses?.PINGUFUNK_PROXY_YOUTUBE_URL;

  return (
    <Card>
      <CardHeader>
        <CardTitle>YouTube-Optionen (Opt-in)</CardTitle>
        <CardDescription>
          Steuert Altersfreigaben, SponsorBlock-Verarbeitung und Playlist-Scan-Limits. Alle Optionen
          starten konservativ im Opt-in-Standard.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        <label
          htmlFor="youtube-allow-age-restricted"
          aria-label="Altersbeschränkte YouTube-Videos zulassen"
          className="flex items-center justify-between gap-4 rounded-md border border-input p-3"
        >
          <span>
            <span className="block text-sm font-medium">
              Altersbeschränkte Videos zulassen (<code>age_limit &gt; 0</code>)
            </span>
            <span className="block text-xs text-muted-foreground mt-1">
              Standardmäßig deaktiviert. Altersgesperrte Videos erfordern serverseitig konfigurierte
              Cookies (<code>PINGUFUNK_YOUTUBE_COOKIES_FILE</code>).
            </span>
          </span>
          <input
            id="youtube-allow-age-restricted"
            type="checkbox"
            checked={getFieldValue("youtube.allowAgeRestricted") === "true"}
            onChange={(event) =>
              setFieldValue("youtube.allowAgeRestricted", String(event.target.checked))
            }
            className="h-4 w-4 shrink-0 accent-primary"
          />
        </label>

        <div className="grid grid-cols-2 gap-4">
          <div>
            <label htmlFor="youtube-sponsorblock-mode" className="text-sm font-medium">
              SponsorBlock-Modus
            </label>
            <select
              id="youtube-sponsorblock-mode"
              value={getFieldValue("youtube.sponsorblock.mode")}
              onChange={(event) => setFieldValue("youtube.sponsorblock.mode", event.target.value)}
              className="mt-1 w-full rounded-md border border-input bg-background px-3 py-2 text-sm"
            >
              <option value="off">Aus (0 externe SponsorBlock-Anfragen)</option>
              <option value="chapters">Kapitelmarker einbetten (MKV)</option>
              <option value="remove">Segmente verlustfrei entfernen</option>
            </select>
            <p className="text-xs text-muted-foreground mt-1">
              Nutzt bei Aktivierung ausschließlich das Hash-Präfix-API während Downloads; Fehler
              brechen Downloads niemals ab.
            </p>
          </div>

          <div>
            <label htmlFor="youtube-max-entries" className="text-sm font-medium">
              Max. Einträge pro Playlist-Quelle
            </label>
            <Input
              id="youtube-max-entries"
              type="number"
              min={SETTING_DEFINITIONS["youtube.maxEntriesPerSource"].min}
              max={SETTING_DEFINITIONS["youtube.maxEntriesPerSource"].max}
              step={100}
              value={maxEntriesRaw}
              aria-invalid={maxEntriesError}
              onChange={(event) => setFieldValue("youtube.maxEntriesPerSource", event.target.value)}
              className="mt-1"
            />
            <p className="text-xs text-muted-foreground mt-1">
              Bereich 100–5.000 (Standard: 1.000). &gt;10 private Einträge werden isoliert
              übersprungen.
            </p>
            {maxEntriesError && (
              <p role="alert" className="text-sm text-destructive mt-1">
                Bitte eine ganze Zahl zwischen 100 und 5.000 angeben.
              </p>
            )}
          </div>
        </div>

        <div className="space-y-2 rounded-md border border-input p-3">
          <p className="text-sm font-medium">Serverseitige YouTube-Authentifizierung &amp; Proxy</p>
          <p className="text-xs text-muted-foreground">
            Cookies über <code>PINGUFUNK_YOUTUBE_COOKIES_FILE</code> (absoluter regulärer Pfad,
            keine Symlinks), PO-Token über <code>PINGUFUNK_YOUTUBE_PO_TOKEN_FILE</code> und
            dedizierten Proxy über <code>PINGUFUNK_PROXY_YOUTUBE_URL_FILE</code> setzen.
          </p>
          <div className="flex flex-wrap items-center gap-2">
            <Badge
              variant="outline"
              className={
                cookiesStatus === "invalid" ? "border-destructive text-destructive" : undefined
              }
            >
              Cookies-Datei: {statusBadgeLabel(cookiesStatus)}
            </Badge>
            <Badge
              variant="outline"
              className={
                poTokenStatus === "invalid" ? "border-destructive text-destructive" : undefined
              }
            >
              PO-Token: {statusBadgeLabel(poTokenStatus)}
            </Badge>
            <Badge
              variant="outline"
              className={
                proxyStatus === "invalid" ? "border-destructive text-destructive" : undefined
              }
            >
              YouTube-Proxy: {statusBadgeLabel(proxyStatus)}
            </Badge>
          </div>
          {(cookiesStatus === "invalid" || poTokenStatus === "invalid") && (
            <p role="alert" className="text-sm text-destructive">
              <code>PINGUFUNK_YOUTUBE_COOKIES_FILE</code> oder{" "}
              <code>PINGUFUNK_YOUTUBE_PO_TOKEN(_FILE)</code> ist ungültig, leer, ein Symlink oder
              nicht lesbar. YouTube-Abrufe schlagen fail-closed fehl, bis die Server-Konfiguration
              korrigiert wurde.
            </p>
          )}
        </div>

        <Button
          onClick={() =>
            void handleSave([
              "youtube.allowAgeRestricted",
              "youtube.sponsorblock.mode",
              "youtube.maxEntriesPerSource",
            ])
          }
          disabled={maxEntriesError}
          aria-disabled={isSaving || maxEntriesError}
          aria-busy={isSaving}
        >
          {isSaving ? (
            <Loader2 className="w-4 h-4 mr-2 animate-spin" />
          ) : (
            <Save className="w-4 h-4 mr-2" />
          )}
          YouTube-Optionen speichern
        </Button>
      </CardContent>
    </Card>
  );
}

"use client";

import { useState } from "react";
import { Loader2, PlugZap, Save } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Select } from "@/components/ui/select";
import { useWritesEnabled } from "@/contexts/live-events-context";
import type { PingufunkApiKeyStatus, useSettings } from "@/contexts/settings-context";
import type { useSettingsForm } from "@/hooks/use-settings-form";
import { ApiClientError, apiFetch } from "@/lib/api-client";

type ProxyTestScope = "default" | "orf" | "srf" | "youtube";

const PROXY_SCOPE_ENV_KEYS: Record<Exclude<ProxyTestScope, "default">, string> = {
  orf: "PINGUFUNK_PROXY_ORF_URL",
  srf: "PINGUFUNK_PROXY_SRF_URL",
  youtube: "PINGUFUNK_PROXY_YOUTUBE_URL",
};

const STREAMING_KEYS = [
  "provider.mediathekview.enabled",
  "provider.orf.enabled",
  "provider.srf.enabled",
] as const;

interface StreamingSettingsCardProps {
  form: ReturnType<typeof useSettingsForm>;
  settings: NonNullable<ReturnType<typeof useSettings>["settings"]>;
  secretStatuses?: Partial<Record<string, PingufunkApiKeyStatus>>;
}

/** Provider switches (MediathekView, ORF, SRF) and per-sender proxy verification card. */
export function StreamingSettingsCard({
  form,
  settings,
  secretStatuses,
}: StreamingSettingsCardProps) {
  const writesEnabled = useWritesEnabled();
  const { getFieldValue, setFieldValue, handleSave, hasUnsavedChanges, isSaving } = form;
  const dirty = hasUnsavedChanges(STREAMING_KEYS);

  const globalProxyStatus: PingufunkApiKeyStatus =
    secretStatuses?.PINGUFUNK_STREAMING_PROXY_URL ??
    (settings["download.proxyUrl"] ? "present" : "missing");
  const globalProxyConfigured = globalProxyStatus === "present";
  const [proxyScope, setProxyScope] = useState<ProxyTestScope>("default");
  const selectedScopeStatus: PingufunkApiKeyStatus =
    proxyScope === "default"
      ? globalProxyStatus
      : (secretStatuses?.[PROXY_SCOPE_ENV_KEYS[proxyScope]] ?? "missing");
  const selectedScopeRunnable =
    selectedScopeStatus === "present" ||
    (selectedScopeStatus === "missing" && globalProxyConfigured);
  const [testingProxy, setTestingProxy] = useState(false);
  const [proxyFeedback, setProxyFeedback] = useState<{ ok: boolean; message: string } | null>(null);

  const handleTestProxy = async () => {
    if (testingProxy || !selectedScopeRunnable) return;
    setTestingProxy(true);
    setProxyFeedback(null);
    try {
      const data = await apiFetch<{ success?: boolean; error?: string } | null>(
        "/api/proxy-test",
        proxyScope === "default"
          ? { method: "POST" }
          : { method: "POST", body: { scope: proxyScope } }
      );
      if (data?.success) {
        setProxyFeedback({ ok: true, message: "Proxy erreichbar (yt-dlp-Test erfolgreich)." });
      } else {
        setProxyFeedback({ ok: false, message: data?.error || "Proxy-Test fehlgeschlagen." });
      }
    } catch (err) {
      setProxyFeedback({
        ok: false,
        message:
          err instanceof ApiClientError && err.message.trim().length > 0
            ? err.message
            : "Proxy-Test konnte nicht gestartet werden.",
      });
    } finally {
      setTestingProxy(false);
    }
  };

  return (
    <Card>
      <CardHeader className="flex flex-row flex-wrap items-start justify-between gap-2">
        <div>
          <CardTitle as="h2">Streaming- &amp; Quellen-Einstellungen</CardTitle>
          <CardDescription>
            Aktive Mediathek-Quellen sowie globaler und senderbezogener Proxy-Test
          </CardDescription>
        </div>
        {dirty && (
          <Badge
            variant="outline"
            className="border-status-warning-border bg-status-warning-surface text-status-warning"
          >
            Ungespeichert
          </Badge>
        )}
      </CardHeader>
      <CardContent className="space-y-4">
        <label
          htmlFor="provider-mediathekview-enabled"
          aria-label="MediathekView-Katalog aktivieren"
          className="flex items-center justify-between gap-4 rounded-md border border-input p-3 cursor-pointer"
        >
          <span>
            <span className="block text-sm font-medium">MediathekView-Katalog aktivieren</span>
            <span className="block text-xs text-muted-foreground mt-1">
              Lokaler Filmliste-Katalog für ARD, ZDF, 3sat, ARTE, KiKA, Phoenix, BR, NDR, WDR, SWR,
              MDR, rbb, HR, SR und SRG-SSR.
            </span>
          </span>
          <input
            id="provider-mediathekview-enabled"
            type="checkbox"
            checked={getFieldValue("provider.mediathekview.enabled") !== "false"}
            onChange={(e) =>
              setFieldValue("provider.mediathekview.enabled", String(e.target.checked))
            }
            className="h-4 w-4 shrink-0 accent-primary"
          />
        </label>

        <label
          htmlFor="provider-orf-enabled"
          aria-label="ORF-Suche aktivieren"
          className="flex items-center justify-between gap-4 rounded-md border border-input p-3 cursor-pointer"
        >
          <span>
            <span className="block text-sm font-medium">ORF-Suche aktivieren</span>
            <span className="block text-xs text-muted-foreground mt-1">
              Aktiviert die österreichische ORF-ON-Suche und Anreicherung (außerhalb Österreichs
              über <code>PINGUFUNK_PROXY_ORF_URL_FILE</code> erreichbar).
            </span>
          </span>
          <input
            id="provider-orf-enabled"
            type="checkbox"
            checked={getFieldValue("provider.orf.enabled") === "true"}
            onChange={(e) => setFieldValue("provider.orf.enabled", String(e.target.checked))}
            className="h-4 w-4 shrink-0 accent-primary"
          />
        </label>

        <label
          htmlFor="provider-srf-enabled"
          aria-label="SRF-Suche aktivieren"
          className="flex items-center justify-between gap-4 rounded-md border border-input p-3 cursor-pointer"
        >
          <span>
            <span className="block text-sm font-medium">SRF-Suche aktivieren</span>
            <span className="block text-xs text-muted-foreground mt-1">
              Öffentliches <code>il.srgssr.ch</code>-Enrichment funktioniert ohne Secrets; die
              SRF-Live-Suche erfordert SRG-SSR-OAuth (
              <code>PINGUFUNK_SRGSSR_CONSUMER_KEY_FILE</code> / <code>_SECRET_FILE</code>).
            </span>
          </span>
          <input
            id="provider-srf-enabled"
            type="checkbox"
            checked={getFieldValue("provider.srf.enabled") === "true"}
            onChange={(e) => setFieldValue("provider.srf.enabled", String(e.target.checked))}
            className="h-4 w-4 shrink-0 accent-primary"
          />
        </label>

        <div>
          <p className="text-sm font-medium">yt-dlp Binary</p>
          <p className="text-xs text-muted-foreground mt-1">
            Serverseitig über <code>PINGUFUNK_YTDLP_PATH</code> konfigurierbar (im Container
            standardmäßig gebündelt unter <code>/app/ytdlp/yt-dlp</code>; ungesetzt nutzt den
            automatischen Pfad).
          </p>
        </div>

        <div className="space-y-2">
          <p className="text-sm font-medium">Streaming- &amp; Sender-Proxys (optional)</p>
          <p className="text-xs text-muted-foreground">
            Serverseitig über <code>PINGUFUNK_STREAMING_PROXY_URL_FILE</code> (globaler Fallback)
            oder gezielt pro Sender über <code>PINGUFUNK_PROXY_ORF_URL_FILE</code>,{" "}
            <code>PINGUFUNK_PROXY_SRF_URL_FILE</code> und{" "}
            <code>PINGUFUNK_PROXY_YOUTUBE_URL_FILE</code> konfigurieren (ARD/ZDF/ARTE bleiben
            standardmäßig direkt). Authentifizierte <code>http://</code>-/<code>https://</code>
            -Proxys werden unterstützt und automatisch redaktiert; <code>socks5://</code> wird
            abgelehnt.
          </p>
          <div className="flex flex-wrap items-center gap-2">
            <Badge
              variant="outline"
              className={
                globalProxyStatus === "invalid"
                  ? "border-status-error-border bg-status-error-surface text-status-error"
                  : globalProxyStatus === "present"
                    ? "border-status-success-border bg-status-success-surface text-status-success"
                    : undefined
              }
            >
              Global:{" "}
              {globalProxyStatus === "present"
                ? "Konfiguriert"
                : globalProxyStatus === "invalid"
                  ? "Fehlkonfiguriert"
                  : "Nicht konfiguriert"}
            </Badge>
            {(["orf", "srf", "youtube"] as const).map((scope) => {
              const status = secretStatuses?.[PROXY_SCOPE_ENV_KEYS[scope]];
              if (!status || status === "missing" || status === "unknown") return null;
              return (
                <Badge
                  key={scope}
                  variant="outline"
                  className={
                    status === "invalid"
                      ? "border-status-error-border bg-status-error-surface text-status-error"
                      : "border-status-success-border bg-status-success-surface text-status-success"
                  }
                >
                  {scope.toUpperCase()}:{" "}
                  {status === "present" ? "Konfiguriert" : "Fehlkonfiguriert"}
                </Badge>
              );
            })}
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <label htmlFor="proxy-test-scope" className="sr-only">
              Proxy-Scope für Verbindungstest
            </label>
            <Select
              id="proxy-test-scope"
              value={proxyScope}
              onChange={(event) => {
                setProxyScope(event.target.value as ProxyTestScope);
                setProxyFeedback(null);
              }}
              className="h-8 w-auto text-xs"
            >
              <option value="default">Standard (Global)</option>
              <option value="orf">ORF (AT)</option>
              <option value="srf">SRF (CH)</option>
              <option value="youtube">YouTube</option>
            </Select>
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => void handleTestProxy()}
              disabled={!selectedScopeRunnable || testingProxy}
            >
              {testingProxy ? (
                <Loader2 className="w-4 h-4 animate-spin" />
              ) : (
                <PlugZap className="w-4 h-4" />
              )}
              {testingProxy ? "Prüfe…" : "Proxy testen"}
            </Button>
          </div>
          {proxyFeedback && (
            <output
              className={`block text-xs ${
                proxyFeedback.ok ? "text-status-success" : "text-status-error"
              }`}
            >
              {proxyFeedback.message}
            </output>
          )}
        </div>

        <Button
          onClick={() => void handleSave([...STREAMING_KEYS])}
          disabled={!writesEnabled}
          aria-disabled={isSaving || !writesEnabled}
          aria-busy={isSaving}
          title={!writesEnabled ? "Im Wartungsmodus deaktiviert" : undefined}
        >
          {isSaving ? <Loader2 className="w-4 h-4 animate-spin" /> : <Save className="w-4 h-4" />}
          Speichern
        </Button>
      </CardContent>
    </Card>
  );
}

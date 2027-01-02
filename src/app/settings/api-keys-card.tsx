"use client";

import { useState } from "react";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Loader2, LogOut } from "lucide-react";
import { ConnectionTestButton } from "@/components/shared/connection-test-button";
import type { PingufunkApiKeyStatus, useSettings } from "@/contexts/settings-context";
import { ApiClientError, apiFetch } from "@/lib/api-client";
import type { CredentialSettingKey } from "@/lib/settings-redaction";

interface ApiKeysCardsProps {
  settings: NonNullable<ReturnType<typeof useSettings>["settings"]>;
  pingufunkApiKeyStatus: PingufunkApiKeyStatus;
  uiAuthStatus: PingufunkApiKeyStatus;
  webhookStatus: PingufunkApiKeyStatus;
  writesEnabled?: boolean;
  invalidCredentials?: readonly CredentialSettingKey[];
}

const SECRET_STATUS_BADGE: Record<PingufunkApiKeyStatus, { label: string; className?: string }> = {
  present: { label: "Konfiguriert" },
  missing: { label: "Offen (nicht konfiguriert)" },
  invalid: { label: "Fehlkonfiguriert", className: "border-destructive text-destructive" },
  unknown: { label: "Unbekannt" },
};

const WEBHOOK_STATUS_BADGE: Record<PingufunkApiKeyStatus, { label: string; className?: string }> = {
  present: { label: "Konfiguriert" },
  missing: { label: "Nicht konfiguriert" },
  invalid: { label: "Fehlkonfiguriert", className: "border-destructive text-destructive" },
  unknown: { label: "Unbekannt" },
};

export function ApiKeysCards({
  settings,
  pingufunkApiKeyStatus,
  uiAuthStatus,
  webhookStatus,
  writesEnabled = true,
  invalidCredentials = [],
}: ApiKeysCardsProps) {
  const [showLogoutAllConfirm, setShowLogoutAllConfirm] = useState(false);
  const [revokingSessions, setRevokingSessions] = useState(false);
  const [revokeError, setRevokeError] = useState<string | null>(null);

  const handleLogoutAllSessions = async () => {
    if (revokingSessions || !writesEnabled) return;
    setShowLogoutAllConfirm(false);
    setRevokingSessions(true);
    setRevokeError(null);
    try {
      await apiFetch("/api/auth/logout-all", { method: "POST" });
      window.location.assign("/login");
    } catch (err) {
      setRevokeError(
        err instanceof ApiClientError && err.message.trim().length > 0
          ? err.message
          : "Sitzungen konnten nicht widerrufen werden."
      );
      setRevokingSessions(false);
    }
  };
  const apiKeyBadge = SECRET_STATUS_BADGE[pingufunkApiKeyStatus];
  const uiAuthBadge = SECRET_STATUS_BADGE[uiAuthStatus];
  const webhookBadge = WEBHOOK_STATUS_BADGE[webhookStatus];
  const tvdbInvalid =
    invalidCredentials.includes("api.tvdb.key") || invalidCredentials.includes("api.tvdb.pin");
  const tmdbInvalid = invalidCredentials.includes("api.tmdb.key");
  const srgssrInvalid =
    invalidCredentials.includes("api.srgssr.consumerKey") ||
    invalidCredentials.includes("api.srgssr.consumerSecret");

  return (
    <>
      <Card>
        <CardHeader>
          <CardTitle>Pingufunk API-Key (optional)</CardTitle>
          <CardDescription>
            Optionaler serverseitiger Zugriffsschutz für die Newznab- und SABnzbd-Schnittstellen
            (Sonarr, Radarr, Prowlarr).
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          <p className="text-sm">
            API-Key ausschließlich serverseitig über <code>PINGUFUNK_API_KEY_FILE</code> (oder{" "}
            <code>PINGUFUNK_API_KEY</code>) konfigurieren. Ohne Konfiguration bleiben Newznab und
            SABnzbd im lokalen Netz offen erreichbar; bei konfiguriertem Key muss derselbe Wert in
            Sonarr, Radarr und Prowlarr hinterlegt werden.
          </p>
          <Badge variant="outline" className={apiKeyBadge.className}>
            {apiKeyBadge.label}
          </Badge>
          {pingufunkApiKeyStatus === "invalid" && (
            <p role="alert" className="text-sm text-destructive">
              <code>PINGUFUNK_API_KEY_FILE</code> oder <code>PINGUFUNK_API_KEY</code> ist nicht
              lesbar, leer oder widersprüchlich konfiguriert. Newznab- und SABnzbd-Anfragen lehnen
              den Zugriff fail-closed ab, bis die Server-Konfiguration korrigiert wurde.
            </p>
          )}
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>Web-UI-Schutz (optional)</CardTitle>
          <CardDescription>
            Optionaler serverseitiger Passwortschutz für die Pingufunk-Oberfläche und UI-APIs.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          <p className="text-sm">
            Serverseitig über <code>PINGUFUNK_UI_PASSWORD_FILE</code> (oder{" "}
            <code>PINGUFUNK_UI_PASSWORD</code>) konfigurieren. Ohne Konfiguration bleibt die Web-UI
            für interne LAN- oder Forward-Auth-Setups (Authelia, Authentik, Traefik) direkt
            erreichbar. Externe Arr-Endpunkte (<code>/api/newznab*</code>, <code>/api</code>,{" "}
            <code>/api/download</code>) und <code>/api/health</code> bleiben über{" "}
            <code>PINGUFUNK_API_KEY_FILE</code> eigenständig geschützt. Außerhalb eines
            vertrauenswürdigen LANs stets beide Secrets setzen.
          </p>
          <div className="flex flex-wrap items-center gap-3">
            <Badge variant="outline" className={uiAuthBadge.className}>
              {uiAuthBadge.label}
            </Badge>
            {uiAuthStatus === "present" && (
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={!writesEnabled || revokingSessions}
                title={
                  writesEnabled
                    ? "Widerruft alle aktiven Browser-Sitzungen serverseitig"
                    : "Im schreibgeschützten Wartungsmodus nicht verfügbar"
                }
                onClick={() => setShowLogoutAllConfirm(true)}
              >
                {revokingSessions ? (
                  <Loader2 className="w-4 h-4 mr-1.5 animate-spin" />
                ) : (
                  <LogOut className="w-4 h-4 mr-1.5" />
                )}
                {revokingSessions ? "Widerrufe…" : "Alle Sitzungen abmelden"}
              </Button>
            )}
          </div>
          {revokeError && (
            <p role="alert" className="text-sm text-destructive">
              {revokeError}
            </p>
          )}
          {uiAuthStatus === "invalid" && (
            <p role="alert" className="text-sm text-destructive">
              <code>PINGUFUNK_UI_PASSWORD_FILE</code> oder <code>PINGUFUNK_UI_PASSWORD</code> ist
              nicht lesbar, leer oder widersprüchlich konfiguriert. Die Web-UI blockiert den Zugriff
              fail-closed (HTTP 503), bis die Konfiguration korrigiert wurde.
            </p>
          )}
          {uiAuthStatus === "present" && pingufunkApiKeyStatus === "missing" && (
            <p
              role="alert"
              className="rounded-md border border-amber-500/40 bg-amber-500/10 p-3 text-sm text-amber-800 dark:text-amber-300"
            >
              Achtung: Der Web-UI-Schutz ist aktiv, aber <code>PINGUFUNK_API_KEY</code> fehlt. Die
              Arr-Endpunkte (<code>/api</code>, <code>/api/download</code>,{" "}
              <code>/api/newznab*</code>) sind daher ohne API-Key erreichbar. Außerhalb eines
              abgeschotteten LANs unbedingt zusätzlich <code>PINGUFUNK_API_KEY_FILE</code> setzen.
            </p>
          )}
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>Benachrichtigungs-Webhook (optional)</CardTitle>
          <CardDescription>
            Serverseitige Ziel-URL und optionales Token für Ntfy-, Gotify- oder JSON-Webhooks.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          <p className="text-sm">
            Ausschließlich serverseitig über <code>PINGUFUNK_WEBHOOK_URL_FILE</code> (oder{" "}
            <code>PINGUFUNK_WEBHOOK_URL</code>) sowie optional{" "}
            <code>PINGUFUNK_WEBHOOK_TOKEN_FILE</code> konfigurieren. Die Ziel-URL wird niemals im
            Browser angezeigt und Weiterleitungen (3xx) werden fail-closed blockiert.
          </p>
          <Badge variant="outline" className={webhookBadge.className}>
            {webhookBadge.label}
          </Badge>
          {webhookStatus === "invalid" && (
            <p role="alert" className="text-sm text-destructive">
              <code>PINGUFUNK_WEBHOOK_URL_FILE</code> oder <code>PINGUFUNK_WEBHOOK_TOKEN_FILE</code>{" "}
              ist ungültig, nicht lesbar oder widersprüchlich konfiguriert (keine eingebetteten
              Zugangsdaten in der URL erlaubt).
            </p>
          )}
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>TVDB API</CardTitle>
          <CardDescription>
            TheTVDB.com API-Zugangsdaten für Show-Metadaten. Project API Keys funktionieren ohne
            PIN; Subscriber-Keys können weiterhin eine PIN verwenden.{" "}
            <a
              href="https://thetvdb.com/api-information"
              target="_blank"
              rel="noopener noreferrer"
              className="text-primary hover:underline"
            >
              API-Key beantragen
            </a>
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          <p className="text-sm">
            Zugang serverseitig über PINGUFUNK_TVDB_KEY_FILE konfigurieren; PIN optional über
            PINGUFUNK_TVDB_PIN_FILE.
          </p>
          <Badge
            variant="outline"
            className={tvdbInvalid ? "border-destructive text-destructive" : undefined}
          >
            {tvdbInvalid
              ? "Fehlkonfiguriert"
              : settings["api.tvdb.key"]
                ? "Konfiguriert"
                : "Nicht konfiguriert"}
          </Badge>
          {tvdbInvalid && (
            <p role="alert" className="text-sm text-destructive">
              <code>PINGUFUNK_TVDB_KEY_FILE</code> oder <code>PINGUFUNK_TVDB_PIN_FILE</code> ist
              nicht lesbar, leer oder widersprüchlich konfiguriert.
            </p>
          )}
          <ConnectionTestButton target="tvdb" />
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>TMDB API</CardTitle>
          <CardDescription>
            TheMovieDB.org API für Film-Metadaten.{" "}
            <a
              href="https://www.themoviedb.org/settings/api"
              target="_blank"
              rel="noopener noreferrer"
              className="text-primary hover:underline"
            >
              API-Key beantragen
            </a>
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          <p className="text-sm">
            TMDB Read Access Token serverseitig über PINGUFUNK_TMDB_READ_TOKEN_FILE konfigurieren.
            Ein alter v3-API-Key in der Datenbank wird nicht mehr für URL-Authentifizierung
            verwendet.
          </p>
          <Badge
            variant="outline"
            className={tmdbInvalid ? "border-destructive text-destructive" : undefined}
          >
            {tmdbInvalid
              ? "Fehlkonfiguriert"
              : settings["api.tmdb.key"]
                ? "Konfiguriert"
                : "Nicht konfiguriert"}
          </Badge>
          {tmdbInvalid && (
            <p role="alert" className="text-sm text-destructive">
              <code>PINGUFUNK_TMDB_READ_TOKEN_FILE</code> ist nicht lesbar, leer, widersprüchlich
              oder enthält einen alten v3-API-Key statt eines v4 Read Access Tokens (
              <code>eyJ…</code>).
            </p>
          )}
          <ConnectionTestButton target="tmdb" />
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>SRG-SSR API (SRF/RTS/RSI)</CardTitle>
          <CardDescription>
            Schweizer Sender API für SRF, RTS, RSI Inhalte.{" "}
            <a
              href="https://developer.srgssr.ch/"
              target="_blank"
              rel="noopener noreferrer"
              className="text-primary hover:underline"
            >
              API-Zugang beantragen
            </a>
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          <p className="text-sm">
            Consumer Key und Secret serverseitig über PINGUFUNK_SRGSSR_CONSUMER_KEY_FILE und
            PINGUFUNK_SRGSSR_CONSUMER_SECRET_FILE konfigurieren.
          </p>
          <Badge
            variant="outline"
            className={srgssrInvalid ? "border-destructive text-destructive" : undefined}
          >
            {srgssrInvalid
              ? "Fehlkonfiguriert"
              : settings["api.srgssr.consumerKey"] && settings["api.srgssr.consumerSecret"]
                ? "Konfiguriert"
                : "Nicht konfiguriert"}
          </Badge>
          {srgssrInvalid && (
            <p role="alert" className="text-sm text-destructive">
              <code>PINGUFUNK_SRGSSR_CONSUMER_KEY_FILE</code> oder{" "}
              <code>PINGUFUNK_SRGSSR_CONSUMER_SECRET_FILE</code> ist nicht lesbar, leer oder
              widersprüchlich konfiguriert.
            </p>
          )}
          <ConnectionTestButton target="srgssr" />
          <p className="text-xs text-muted-foreground">
            Hinweis: Inhalte von SRF sind oft geo-blockiert. Konfiguriere einen Schweizer Proxy in
            den Streaming-Einstellungen für Zugriff aus dem Ausland.
          </p>
        </CardContent>
      </Card>

      <AlertDialog open={showLogoutAllConfirm} onOpenChange={setShowLogoutAllConfirm}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Alle Sitzungen abmelden?</AlertDialogTitle>
            <AlertDialogDescription>
              Alle aktiven Web-UI-Sitzungen — einschließlich dieses Browsers — werden sofort
              serverseitig ungültig. Eine erneute Anmeldung ist erforderlich.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Abbrechen</AlertDialogCancel>
            <AlertDialogAction onClick={() => void handleLogoutAllSessions()}>
              Alle abmelden
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}

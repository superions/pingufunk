"use client";

import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { ConnectionTestButton } from "@/components/shared/connection-test-button";
import type { PingufunkApiKeyStatus, useSettings } from "@/contexts/settings-context";

interface ApiKeysCardsProps {
  settings: NonNullable<ReturnType<typeof useSettings>["settings"]>;
  pingufunkApiKeyStatus: PingufunkApiKeyStatus;
  uiAuthStatus: PingufunkApiKeyStatus;
  forwardAuthStatus?: PingufunkApiKeyStatus;
  webhookStatus: PingufunkApiKeyStatus;
  secretStatuses?: Partial<Record<string, PingufunkApiKeyStatus>>;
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

function resolveCredentialStatus(
  secretStatuses: Partial<Record<string, PingufunkApiKeyStatus>> | undefined,
  envNames: readonly string[],
  fallbackConfigured: boolean
): PingufunkApiKeyStatus {
  const observed = envNames
    .map((name) => secretStatuses?.[name])
    .filter((status): status is PingufunkApiKeyStatus => Boolean(status && status !== "unknown"));
  if (observed.includes("invalid")) return "invalid";
  if (observed.length === envNames.length) {
    return observed.every((status) => status === "present") ? "present" : "missing";
  }
  return fallbackConfigured ? "present" : "missing";
}

export function ApiKeysCards({
  settings,
  pingufunkApiKeyStatus,
  uiAuthStatus,
  forwardAuthStatus = "unknown",
  webhookStatus,
  secretStatuses,
}: ApiKeysCardsProps) {
  const apiKeyBadge = SECRET_STATUS_BADGE[pingufunkApiKeyStatus];
  const tokenSecretStatus = secretStatuses?.PINGUFUNK_TOKEN_SECRET ?? "unknown";
  const tokenSecretBadge = WEBHOOK_STATUS_BADGE[tokenSecretStatus];
  const uiAuthBadge = SECRET_STATUS_BADGE[uiAuthStatus];
  const forwardAuthBadge = WEBHOOK_STATUS_BADGE[forwardAuthStatus];
  const webhookBadge = WEBHOOK_STATUS_BADGE[webhookStatus];

  const tvdbStatus = resolveCredentialStatus(
    secretStatuses,
    ["PINGUFUNK_TVDB_KEY"],
    Boolean(settings["api.tvdb.key"])
  );
  const tvdbPinInvalid = secretStatuses?.PINGUFUNK_TVDB_PIN === "invalid";
  const effectiveTvdbStatus: PingufunkApiKeyStatus = tvdbPinInvalid ? "invalid" : tvdbStatus;
  const tvdbBadge = WEBHOOK_STATUS_BADGE[effectiveTvdbStatus];

  const tmdbStatus = resolveCredentialStatus(
    secretStatuses,
    ["PINGUFUNK_TMDB_READ_TOKEN"],
    Boolean(settings["api.tmdb.key"])
  );
  const tmdbBadge = WEBHOOK_STATUS_BADGE[tmdbStatus];

  const srgssrStatus = resolveCredentialStatus(
    secretStatuses,
    ["PINGUFUNK_SRGSSR_CONSUMER_KEY", "PINGUFUNK_SRGSSR_CONSUMER_SECRET"],
    Boolean(settings["api.srgssr.consumerKey"] && settings["api.srgssr.consumerSecret"])
  );
  const srgssrBadge = WEBHOOK_STATUS_BADGE[srgssrStatus];

  const anyUiAuthActive = uiAuthStatus === "present" || forwardAuthStatus === "present";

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
            Sonarr, Radarr und Prowlarr hinterlegt werden. Optional kann ein separates HMAC-Secret
            für signierte Release-Tokens über <code>PINGUFUNK_TOKEN_SECRET_FILE</code> gesetzt
            werden.
          </p>
          <div className="flex flex-wrap items-center gap-2">
            <Badge variant="outline" className={apiKeyBadge.className}>
              {apiKeyBadge.label}
            </Badge>
            {(tokenSecretStatus === "present" || tokenSecretStatus === "invalid") && (
              <Badge variant="outline" className={tokenSecretBadge.className}>
                Release-Token-Secret: {tokenSecretBadge.label}
              </Badge>
            )}
          </div>
          {pingufunkApiKeyStatus === "invalid" && (
            <p role="alert" className="text-sm text-destructive">
              <code>PINGUFUNK_API_KEY_FILE</code> oder <code>PINGUFUNK_API_KEY</code> ist nicht
              lesbar, leer oder widersprüchlich konfiguriert. Newznab- und SABnzbd-Anfragen lehnen
              den Zugriff fail-closed ab, bis die Server-Konfiguration korrigiert wurde.
            </p>
          )}
          {tokenSecretStatus === "invalid" && (
            <p role="alert" className="text-sm text-destructive">
              <code>PINGUFUNK_TOKEN_SECRET_FILE</code> oder <code>PINGUFUNK_TOKEN_SECRET</code> ist
              nicht lesbar, leer oder widersprüchlich konfiguriert. Signierte Newznab-Release-Tokens
              schlagen fail-closed (HTTP 503) fehl, bis die Server-Konfiguration korrigiert wurde.
            </p>
          )}
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>Web-UI-Schutz &amp; Reverse-Proxy-Vertrauensanker (optional)</CardTitle>
          <CardDescription>
            Serverseitiger Passwortschutz oder verifizierte Reverse-Proxy-Forward-Auth für die
            Pingufunk-Oberfläche und UI-APIs.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          <p className="text-sm">
            Passwort-Login über <code>PINGUFUNK_UI_PASSWORD_FILE</code> (oder{" "}
            <code>PINGUFUNK_UI_PASSWORD</code>) konfigurieren. Für Reverse-Proxy-Forward-Auth (
            <code>Remote-User</code>) und vertrauenswürdige <code>X-Forwarded-*</code>-Header
            ausschließlich das Shared-Secret <code>PINGUFUNK_FORWARD_AUTH_SECRET_FILE</code> (Header{" "}
            <code>X-Pingufunk-Proxy-Secret</code>) setzen. Ohne dieses Secret werden
            Forwarding-Header vollständig ignoriert. Externe Arr-Endpunkte (
            <code>/api/newznab*</code>, <code>/api</code>, <code>/api/download</code>) und{" "}
            <code>/api/health</code> bleiben über <code>PINGUFUNK_API_KEY_FILE</code> eigenständig
            geschützt.
          </p>
          <div className="flex flex-wrap items-center gap-2">
            <Badge variant="outline" className={uiAuthBadge.className}>
              Passwort-Login: {uiAuthBadge.label}
            </Badge>
            {forwardAuthStatus !== "unknown" && (
              <Badge variant="outline" className={forwardAuthBadge.className}>
                Forward-Auth-Proxy-Secret: {forwardAuthBadge.label}
              </Badge>
            )}
          </div>
          {uiAuthStatus === "invalid" && (
            <p role="alert" className="text-sm text-destructive">
              <code>PINGUFUNK_UI_PASSWORD_FILE</code> oder <code>PINGUFUNK_UI_PASSWORD</code> ist
              nicht lesbar, leer oder widersprüchlich konfiguriert. Die Web-UI blockiert den Zugriff
              fail-closed (HTTP 503), bis die Konfiguration korrigiert wurde.
            </p>
          )}
          {forwardAuthStatus === "invalid" && (
            <p role="alert" className="text-sm text-destructive">
              <code>PINGUFUNK_FORWARD_AUTH_SECRET_FILE</code> oder{" "}
              <code>PINGUFUNK_FORWARD_AUTH_SECRET</code> ist nicht lesbar, leer oder widersprüchlich
              konfiguriert. Die Web-UI blockiert den Zugriff fail-closed (HTTP 503), bis die
              Konfiguration korrigiert wurde.
            </p>
          )}
          {anyUiAuthActive && pingufunkApiKeyStatus === "missing" && (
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
          <Badge variant="outline" className={tvdbBadge.className}>
            {tvdbBadge.label}
          </Badge>
          {effectiveTvdbStatus === "invalid" && (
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
          <Badge variant="outline" className={tmdbBadge.className}>
            {tmdbBadge.label}
          </Badge>
          {tmdbStatus === "invalid" && (
            <p role="alert" className="text-sm text-destructive">
              <code>PINGUFUNK_TMDB_READ_TOKEN_FILE</code> oder{" "}
              <code>PINGUFUNK_TMDB_READ_TOKEN</code> ist ungültig, nicht lesbar oder enthält einen
              veralteten TMDB-v3-API-Key. Bitte einen TMDB Read Access Token (Bearer-JWT, beginnt
              mit <code>eyJ…</code>) konfigurieren.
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
          <Badge variant="outline" className={srgssrBadge.className}>
            {srgssrBadge.label}
          </Badge>
          {srgssrStatus === "invalid" && (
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
    </>
  );
}

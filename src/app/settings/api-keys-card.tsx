"use client";

import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import type { useSettings } from "@/contexts/settings-context";

interface ApiKeysCardsProps {
  settings: NonNullable<ReturnType<typeof useSettings>["settings"]>;
}

export function ApiKeysCards({ settings }: ApiKeysCardsProps) {
  return (
    <>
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
          <Badge variant="outline">
            {settings["api.tvdb.key"] ? "Konfiguriert" : "Nicht konfiguriert"}
          </Badge>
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
          <Badge variant="outline">
            {settings["api.tmdb.key"] ? "Konfiguriert" : "Nicht konfiguriert"}
          </Badge>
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
          <Badge variant="outline">
            {settings["api.srgssr.consumerKey"] && settings["api.srgssr.consumerSecret"]
              ? "Konfiguriert"
              : "Nicht konfiguriert"}
          </Badge>
          <p className="text-xs text-muted-foreground">
            Hinweis: Inhalte von SRF sind oft geo-blockiert. Konfiguriere einen Schweizer Proxy in
            den Streaming-Einstellungen für Zugriff aus dem Ausland.
          </p>
        </CardContent>
      </Card>
    </>
  );
}

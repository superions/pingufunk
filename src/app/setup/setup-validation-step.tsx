"use client";

import { ArrowLeft, ArrowRight, Check, ExternalLink, Key, Loader2, X } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { ApiClientError, apiFetch } from "@/lib/api-client";

export interface SetupApiCheckResult {
  state: "unconfigured" | "ok" | "error";
  detail: string;
  latencyMs?: number;
}

/** Run server-side connection validation via `/api/settings/test-connection`. */
export async function testProviderConnection(
  target: "tvdb" | "tmdb",
  isConfigured: boolean
): Promise<SetupApiCheckResult> {
  if (!isConfigured) {
    return {
      state: "unconfigured",
      detail: "Nicht serverseitig konfiguriert (optional).",
    };
  }
  try {
    const data = await apiFetch<{
      ok?: boolean;
      detail?: string;
      latencyMs?: number;
    } | null>("/api/settings/test-connection", {
      method: "POST",
      body: { target },
    });
    if (!data || typeof data.ok !== "boolean") {
      return { state: "error", detail: "Unerwartete Server-Antwort." };
    }
    return {
      state: data.ok ? "ok" : "error",
      detail: data.detail || (data.ok ? "Verbindung erfolgreich." : "Prüfung fehlgeschlagen."),
      latencyMs: typeof data.latencyMs === "number" ? data.latencyMs : undefined,
    };
  } catch (err) {
    return {
      state: "error",
      detail:
        err instanceof ApiClientError && err.message.trim().length > 0
          ? err.message
          : "Verbindungstest konnte nicht gestartet werden.",
    };
  }
}

function ApiResultBadge({ result }: { result: SetupApiCheckResult | null }) {
  if (result === null) return <Badge variant="outline">Nicht geprüft</Badge>;
  if (result.state === "unconfigured") return <Badge variant="outline">Nicht konfiguriert</Badge>;
  if (result.state === "ok") {
    return (
      <Badge
        variant="outline"
        className="border-status-success-border bg-status-success-surface text-status-success"
      >
        <Check className="w-3 h-3 mr-1" /> Verbunden
        {result.latencyMs !== undefined ? ` (${result.latencyMs} ms)` : ""}
      </Badge>
    );
  }
  return (
    <Badge
      variant="outline"
      className="border-status-error-border bg-status-error-surface text-status-error"
    >
      <X className="w-3 h-3 mr-1" /> Fehler
    </Badge>
  );
}

/** Unified API-Keys + live server-side connection verification step (replaces duplicate test step). */
export function SetupApiKeysStep({
  pathValid,
  tvdbConfigured,
  tmdbConfigured,
  tvdbResult,
  tmdbResult,
  isValidating,
  onBack,
  onTestApis,
  onContinue,
}: {
  pathValid: boolean | null;
  tvdbConfigured: boolean;
  tmdbConfigured: boolean;
  tvdbResult: SetupApiCheckResult | null;
  tmdbResult: SetupApiCheckResult | null;
  isValidating: boolean;
  onBack: () => void;
  onTestApis: () => void;
  onContinue: () => void;
}) {
  return (
    <div className="space-y-5">
      <div className="flex items-center gap-3">
        <Key className="w-6 h-6 text-primary shrink-0" />
        <div>
          <h2 className="text-xl font-bold">API-Keys</h2>
          <p className="text-sm text-muted-foreground">
            Serverseitige Metadaten-Zugänge und direkte Verbindungsprüfung (optional — auch ohne
            TVDB/TMDB über Sonarr/Radarr nutzbar).
          </p>
        </div>
      </div>

      {pathValid !== null && (
        <div className="flex items-center justify-between rounded-lg border bg-muted/40 px-3 py-2 text-sm">
          <span>Download-Pfadsyntax</span>
          <Badge
            variant="outline"
            className={
              pathValid
                ? "border-status-success-border bg-status-success-surface text-status-success"
                : "border-status-error-border bg-status-error-surface text-status-error"
            }
          >
            {pathValid ? "Gültig" : "Ungültig"}
          </Badge>
        </div>
      )}

      <Card>
        <CardHeader className="pb-3">
          <CardTitle as="h3" className="text-base">
            TheTVDB
          </CardTitle>
          <CardDescription>
            Für TV-Serien-Metadaten. Project API Keys funktionieren ohne PIN; Subscriber-Keys können
            weiterhin eine PIN verwenden.{" "}
            <a
              href="https://thetvdb.com/api-information"
              target="_blank"
              rel="noopener noreferrer"
              className="text-primary hover:underline inline-flex items-center gap-1"
            >
              API-Key beantragen <ExternalLink className="w-3 h-3" />
            </a>
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-3">
          <p className="text-sm">
            TVDB-Key und optionale PIN serverseitig über <code>PINGUFUNK_TVDB_KEY_FILE</code> und{" "}
            <code>PINGUFUNK_TVDB_PIN_FILE</code> bereitstellen.
          </p>
          <div className="flex flex-wrap items-center gap-2">
            <Badge variant="outline">
              {tvdbConfigured ? "Konfiguriert" : "Nicht konfiguriert"}
            </Badge>
            {tvdbResult && <ApiResultBadge result={tvdbResult} />}
          </div>
          {tvdbResult && (
            <output className="block text-xs text-muted-foreground">{tvdbResult.detail}</output>
          )}
        </CardContent>
      </Card>

      <Card>
        <CardHeader className="pb-3">
          <CardTitle as="h3" className="text-base">
            TMDB
          </CardTitle>
          <CardDescription>
            Für Film-Metadaten (optional).{" "}
            <a
              href="https://www.themoviedb.org/settings/api"
              target="_blank"
              rel="noopener noreferrer"
              className="text-primary hover:underline inline-flex items-center gap-1"
            >
              API-Key beantragen <ExternalLink className="w-3 h-3" />
            </a>
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-3">
          <p className="text-sm">
            TMDB Read Access Token serverseitig über <code>PINGUFUNK_TMDB_READ_TOKEN_FILE</code>{" "}
            bereitstellen.
          </p>
          <div className="flex flex-wrap items-center gap-2">
            <Badge variant="outline">
              {tmdbConfigured ? "Konfiguriert" : "Nicht konfiguriert"}
            </Badge>
            {tmdbResult && <ApiResultBadge result={tmdbResult} />}
          </div>
          {tmdbResult && (
            <output className="block text-xs text-muted-foreground">{tmdbResult.detail}</output>
          )}
        </CardContent>
      </Card>

      <div className="flex justify-between">
        <Button variant="outline" onClick={onBack}>
          <ArrowLeft className="w-4 h-4" />
          Zurück
        </Button>
        <div className="flex gap-2">
          <Button variant="outline" onClick={onTestApis} disabled={isValidating}>
            {isValidating ? <Loader2 className="w-4 h-4 animate-spin" /> : null}
            APIs testen
          </Button>
          <Button onClick={onContinue}>
            Weiter
            <ArrowRight className="w-4 h-4" />
          </Button>
        </div>
      </div>
    </div>
  );
}

"use client";

import { Button } from "@/components/ui/button";
import { ApiClientError, apiFetch } from "@/lib/api-client";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import {
  ArrowLeft,
  ArrowRight,
  Check,
  CheckCircle,
  ExternalLink,
  Key,
  Loader2,
  X,
} from "lucide-react";

/** Copy text with safe fallback for non-HTTPS LAN origins where `navigator.clipboard` is unavailable. */
export async function copyTextWithLanFallback(text: string): Promise<boolean> {
  if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      /* Fall through to hidden textarea fallback on HTTP LAN origins. */
    }
  }
  if (typeof document === "undefined") return false;
  const textarea = document.createElement("textarea");
  textarea.value = text;
  textarea.setAttribute("readonly", "");
  textarea.style.position = "fixed";
  textarea.style.opacity = "0";
  textarea.style.pointerEvents = "none";
  document.body.appendChild(textarea);
  textarea.focus();
  textarea.select();
  try {
    return document.execCommand("copy");
  } catch {
    return false;
  } finally {
    document.body.removeChild(textarea);
  }
}

export function SetupApiKeysStep({
  tvdbConfigured,
  tmdbConfigured,
  tvdbResult,
  tmdbResult,
  isValidating,
  isSaving,
  onBack,
  onTestApis,
  onSaveAndContinue,
}: {
  tvdbConfigured: boolean;
  tmdbConfigured: boolean;
  tvdbResult: SetupApiCheckResult | null;
  tmdbResult: SetupApiCheckResult | null;
  isValidating: boolean;
  isSaving: boolean;
  onBack: () => void;
  onTestApis: () => void;
  onSaveAndContinue: () => void;
}) {
  return (
    <div className="space-y-6">
      <div className="flex items-center gap-3 mb-4">
        <Key className="w-6 h-6 text-primary" />
        <div>
          <h2 className="text-xl font-bold">API-Keys</h2>
          <p className="text-sm text-muted-foreground">API-Zugänge für Metadaten-Dienste</p>
        </div>
      </div>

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
            TVDB-Key und optionale PIN serverseitig über PINGUFUNK_TVDB_KEY_FILE und
            PINGUFUNK_TVDB_PIN_FILE bereitstellen.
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
            TMDB Read Access Token serverseitig über PINGUFUNK_TMDB_READ_TOKEN_FILE bereitstellen.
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
          <ArrowLeft className="w-4 h-4 mr-2" />
          Zurück
        </Button>
        <div className="flex gap-2">
          <Button variant="outline" onClick={onTestApis} disabled={isValidating}>
            {isValidating ? <Loader2 className="w-4 h-4 mr-2 animate-spin" /> : null}
            APIs testen
          </Button>
          <Button onClick={onSaveAndContinue} disabled={isSaving}>
            Weiter
            <ArrowRight className="w-4 h-4 ml-2" />
          </Button>
        </div>
      </div>
    </div>
  );
}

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
      return {
        state: "error",
        detail: "Unerwartete Server-Antwort.",
      };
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

interface SetupValidationStepProps {
  pathValid: boolean | null;
  tvdbResult: SetupApiCheckResult | null;
  tmdbResult: SetupApiCheckResult | null;
  isValidating: boolean;
  onRunTests: () => void;
  onBack: () => void;
  onNext: () => void;
}

function ApiResultBadge({ result }: { result: SetupApiCheckResult | null }) {
  if (result === null) {
    return <Badge variant="outline">Nicht geprüft</Badge>;
  }
  if (result.state === "unconfigured") {
    return <Badge variant="outline">Nicht konfiguriert</Badge>;
  }
  if (result.state === "ok") {
    return (
      <Badge className="bg-green-500">
        <Check className="w-3 h-3 mr-1" /> Verbunden
        {result.latencyMs !== undefined ? ` (${result.latencyMs} ms)` : ""}
      </Badge>
    );
  }
  return (
    <Badge variant="destructive">
      <X className="w-3 h-3 mr-1" /> Fehler
    </Badge>
  );
}

export function SetupValidationStep({
  pathValid,
  tvdbResult,
  tmdbResult,
  isValidating,
  onRunTests,
  onBack,
  onNext,
}: SetupValidationStepProps) {
  return (
    <div className="space-y-6">
      <div className="flex items-center gap-3 mb-4">
        <CheckCircle className="w-6 h-6 text-primary" />
        <div>
          <h2 className="text-xl font-bold">Konfigurationsprüfung</h2>
          <p className="text-sm text-muted-foreground">
            Prüft Pfadsyntax sowie echte serverseitige Verbindungen zu konfigurierten
            Metadaten-APIs.
          </p>
        </div>
      </div>

      <div className="space-y-3">
        <div className="flex items-center justify-between p-3 bg-muted/50 rounded-lg">
          <span>Download-Pfad</span>
          {pathValid === null ? (
            <Badge variant="outline">Nicht geprüft</Badge>
          ) : pathValid ? (
            <Badge className="bg-green-500">
              <Check className="w-3 h-3 mr-1" /> Gültig
            </Badge>
          ) : (
            <Badge variant="destructive">
              <X className="w-3 h-3 mr-1" /> Fehler
            </Badge>
          )}
        </div>

        <div className="p-3 bg-muted/50 rounded-lg space-y-1">
          <div className="flex items-center justify-between gap-2">
            <span>TVDB API</span>
            <ApiResultBadge result={tvdbResult} />
          </div>
          {tvdbResult && (
            <output className="block text-xs text-muted-foreground">{tvdbResult.detail}</output>
          )}
        </div>

        <div className="p-3 bg-muted/50 rounded-lg space-y-1">
          <div className="flex items-center justify-between gap-2">
            <span>TMDB API</span>
            <ApiResultBadge result={tmdbResult} />
          </div>
          {tmdbResult && (
            <output className="block text-xs text-muted-foreground">{tmdbResult.detail}</output>
          )}
        </div>
      </div>

      <Button onClick={onRunTests} disabled={isValidating} className="w-full">
        {isValidating ? <Loader2 className="w-4 h-4 mr-2 animate-spin" /> : null}
        Konfiguration &amp; APIs testen
      </Button>

      <div className="flex justify-between">
        <Button variant="outline" onClick={onBack}>
          <ArrowLeft className="w-4 h-4 mr-2" />
          Zurück
        </Button>
        <Button onClick={onNext}>
          Weiter
          <ArrowRight className="w-4 h-4 ml-2" />
        </Button>
      </div>
    </div>
  );
}

"use client";

import { useState } from "react";
import { Loader2, PlugZap, CheckCircle2, XCircle } from "lucide-react";
import { Button } from "@/components/ui/button";
import { ApiClientError, apiFetch } from "@/lib/api-client";

export type ConnectionTarget = "sonarr" | "radarr" | "tvdb" | "tmdb" | "srgssr";

interface ConnectionTestResponse {
  ok: boolean;
  target: ConnectionTarget;
  latencyMs: number;
  detail: string;
}

export function ConnectionTestButton({
  target,
  label = "Verbindung testen",
  hasUnsavedChanges = false,
}: {
  target: ConnectionTarget;
  label?: string;
  hasUnsavedChanges?: boolean;
}) {
  const [testing, setTesting] = useState(false);
  const [result, setResult] = useState<ConnectionTestResponse | null>(null);

  const runTest = async () => {
    setTesting(true);
    setResult(null);
    try {
      const data = await apiFetch<ConnectionTestResponse | null>("/api/settings/test-connection", {
        method: "POST",
        body: { target },
      });
      if (!data || typeof data.ok !== "boolean") {
        setResult({
          ok: false,
          target,
          latencyMs: 0,
          detail: "Unerwartete Server-Antwort.",
        });
      } else {
        setResult(data);
      }
    } catch (err) {
      setResult({
        ok: false,
        target,
        latencyMs: 0,
        detail:
          err instanceof ApiClientError && err.message.trim().length > 0
            ? err.message
            : "Verbindungstest konnte nicht gestartet werden.",
      });
    } finally {
      setTesting(false);
    }
  };

  return (
    <div className="space-y-2">
      <Button
        type="button"
        variant="outline"
        size="sm"
        disabled={testing}
        onClick={() => void runTest()}
      >
        {testing ? (
          <Loader2 className="w-4 h-4 mr-1.5 animate-spin" />
        ) : (
          <PlugZap className="w-4 h-4 mr-1.5" />
        )}
        {testing ? "Prüfe…" : label}
      </Button>
      {hasUnsavedChanges && (
        <p className="text-xs text-amber-600 dark:text-amber-400">
          Verbindungstest prüft den zuletzt gespeicherten Stand.
        </p>
      )}
      {result && (
        <output
          className={`flex items-center gap-1.5 text-xs ${
            result.ok ? "text-emerald-600 dark:text-emerald-400" : "text-destructive"
          }`}
        >
          {result.ok ? (
            <CheckCircle2 className="w-3.5 h-3.5 shrink-0" />
          ) : (
            <XCircle className="w-3.5 h-3.5 shrink-0" />
          )}
          <span>
            {result.detail} ({result.latencyMs} ms)
          </span>
        </output>
      )}
    </div>
  );
}

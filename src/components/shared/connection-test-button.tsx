"use client";

import { useState } from "react";
import { Loader2, PlugZap, CheckCircle2, XCircle } from "lucide-react";
import { Button } from "@/components/ui/button";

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
}: {
  target: ConnectionTarget;
  label?: string;
}) {
  const [testing, setTesting] = useState(false);
  const [result, setResult] = useState<ConnectionTestResponse | null>(null);

  const runTest = async () => {
    setTesting(true);
    setResult(null);
    try {
      const response = await fetch("/api/settings/test-connection", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ target }),
      });
      const data = (await response.json().catch(() => null)) as ConnectionTestResponse | null;
      if (!data || typeof data.ok !== "boolean") {
        setResult({
          ok: false,
          target,
          latencyMs: 0,
          detail: `Unerwartete Server-Antwort (HTTP ${response.status}).`,
        });
      } else {
        setResult(data);
      }
    } catch {
      setResult({
        ok: false,
        target,
        latencyMs: 0,
        detail: "Verbindungstest konnte nicht gestartet werden.",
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
      {result && (
        <p
          role="status"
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
        </p>
      )}
    </div>
  );
}

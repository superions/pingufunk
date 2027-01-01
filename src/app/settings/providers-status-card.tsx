"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Radio, RefreshCw } from "lucide-react";
import { apiFetch } from "@/lib/api-client";

interface ProviderStatusEntry {
  id: string;
  name: string;
  country: string;
  capabilities: {
    supportsHls: boolean;
    supportsDirectDownload: boolean;
    requiresProxy: boolean;
    hasOfficialApi: boolean;
  };
  status: {
    enabled: boolean;
    healthy: boolean;
    message?: string;
  };
}

interface SourceModuleStatusEntry {
  id: string;
  name: string;
  description: string;
  supportsStreaming: boolean;
  status: {
    enabled: boolean;
    healthy: boolean;
    message?: string;
  };
}

interface ProvidersResponse {
  providers?: ProviderStatusEntry[];
  sourceModules?: SourceModuleStatusEntry[];
}

export function ProvidersStatusCard() {
  const [providers, setProviders] = useState<ProviderStatusEntry[]>([]);
  const [sourceModules, setSourceModules] = useState<SourceModuleStatusEntry[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const genRef = useRef(0);

  const loadProviders = useCallback(async () => {
    const gen = ++genRef.current;
    setLoading(true);
    setError(null);
    try {
      const data = await apiFetch<ProvidersResponse>("/api/providers", { timeoutMs: 5_000 });
      if (gen !== genRef.current) return;
      setProviders(Array.isArray(data?.providers) ? data.providers : []);
      setSourceModules(Array.isArray(data?.sourceModules) ? data.sourceModules : []);
    } catch {
      if (gen === genRef.current) {
        setError("Quellen- und Provider-Status konnten nicht geladen werden.");
      }
    } finally {
      if (gen === genRef.current) setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadProviders();
    return () => {
      genRef.current += 1;
    };
  }, [loadProviders]);

  return (
    <Card>
      <CardHeader className="flex flex-row items-start justify-between gap-3">
        <div className="space-y-1">
          <CardTitle className="flex items-center gap-2">
            <Radio className="w-4 h-4" />
            Quellen &amp; Sendermodule
          </CardTitle>
          <CardDescription>
            Live-Übersicht der Such-Provider und der 7 isolierten Sendermodule (Enrichment &amp;
            Stream-Auflösung).
          </CardDescription>
        </div>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          onClick={() => void loadProviders()}
          disabled={loading}
          aria-label="Quellenstatus aktualisieren"
        >
          <RefreshCw className={`w-4 h-4 ${loading ? "animate-spin" : ""}`} />
        </Button>
      </CardHeader>
      <CardContent className="space-y-5">
        {error && (
          <p role="alert" className="text-sm text-destructive">
            {error}
          </p>
        )}

        {providers.length > 0 && (
          <div className="space-y-2">
            <h3 className="text-sm font-medium">Such-Provider ({providers.length})</h3>
            <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
              {providers.map((provider) => (
                <div
                  key={provider.id}
                  className="rounded-md border p-3 flex items-start justify-between gap-2 text-sm"
                >
                  <div className="space-y-1 min-w-0">
                    <div className="flex items-center gap-1.5 flex-wrap">
                      <span className="font-medium">{provider.name}</span>
                      <Badge variant="outline" className="text-[11px]">
                        {provider.country}
                      </Badge>
                    </div>
                    <div className="text-[11px] text-muted-foreground">
                      {[
                        provider.capabilities.supportsDirectDownload ? "MP4" : null,
                        provider.capabilities.supportsHls ? "HLS" : null,
                        provider.capabilities.requiresProxy ? "Proxy empfohlen" : null,
                      ]
                        .filter(Boolean)
                        .join(" · ")}
                    </div>
                    {provider.status.message && (
                      <p className="text-xs text-muted-foreground">
                        {provider.status.message ===
                        "Public il.srgssr.ch enrichment active; OAuth live search not configured"
                          ? "Öffentliches il.srgssr.ch-Enrichment aktiv; OAuth-Live-Suche nicht konfiguriert."
                          : provider.status.message}
                      </p>
                    )}
                  </div>
                  <Badge
                    variant={
                      !provider.status.enabled
                        ? "secondary"
                        : provider.status.healthy
                          ? "default"
                          : "destructive"
                    }
                    className="shrink-0"
                  >
                    {!provider.status.enabled
                      ? "Deaktiviert"
                      : provider.status.healthy
                        ? "Aktiv"
                        : "Störung"}
                  </Badge>
                </div>
              ))}
            </div>
          </div>
        )}

        {sourceModules.length > 0 && (
          <div className="space-y-2">
            <h3 className="text-sm font-medium">Isolierte Sendermodule ({sourceModules.length})</h3>
            <div className="grid grid-cols-1 md:grid-cols-2 gap-2.5">
              {sourceModules.map((mod) => (
                <div
                  key={mod.id}
                  className="rounded-md border px-3 py-2 flex items-center justify-between gap-2 text-xs"
                >
                  <div className="min-w-0">
                    <span className="font-medium text-sm block">{mod.name}</span>
                    <span className="text-muted-foreground line-clamp-1">{mod.description}</span>
                  </div>
                  <div className="flex items-center gap-1.5 shrink-0">
                    {mod.supportsStreaming && <Badge variant="outline">HLS</Badge>}
                    <Badge
                      variant={
                        !mod.status.enabled
                          ? "secondary"
                          : mod.status.healthy
                            ? "default"
                            : "destructive"
                      }
                    >
                      {!mod.status.enabled ? "Aus" : mod.status.healthy ? "Bereit" : "Fehler"}
                    </Badge>
                  </div>
                </div>
              ))}
            </div>
          </div>
        )}
      </CardContent>
    </Card>
  );
}

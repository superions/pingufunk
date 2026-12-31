"use client";

import { ShieldCheck } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import {
  resolveServerSecrets,
  SECRET_GROUP_LABELS,
  type SecretGroup,
  type SecretStatus,
  type SecretStatusInputs,
} from "@/lib/secret-catalog";

const GROUP_ORDER: readonly SecretGroup[] = [
  "security",
  "metadata",
  "arr",
  "notifications",
  "streaming",
];

const STATUS_STYLE: Record<SecretStatus, { label: string; className: string }> = {
  present: {
    label: "Konfiguriert",
    className: "border-status-success-border bg-status-success-surface text-status-success",
  },
  missing: {
    label: "Nicht konfiguriert",
    className: "text-muted-foreground",
  },
  invalid: {
    label: "Fehlkonfiguriert",
    className: "border-status-error-border bg-status-error-surface text-status-error",
  },
  unknown: {
    label: "Unbekannt",
    className: "text-muted-foreground",
  },
};

/** Unified read-only overview of every server-side secret (`*_FILE` / env) with live status badges. */
export function SecretsOverviewCard(inputs: SecretStatusInputs) {
  const entries = resolveServerSecrets(inputs);
  const configuredCount = entries.filter((e) => e.status === "present").length;
  const invalidCount = entries.filter((e) => e.status === "invalid").length;

  return (
    <Card>
      <CardHeader className="flex flex-row flex-wrap items-start justify-between gap-3">
        <div className="space-y-1">
          <CardTitle as="h2" className="flex items-center gap-2 text-base">
            <ShieldCheck className="w-4 h-4" />
            Übersicht aller Server-Secrets
          </CardTitle>
          <CardDescription>
            Zugangsdaten werden ausschließlich serverseitig über Docker-Secrets (<code>*_FILE</code>
            ) oder Umgebungsvariablen geladen — niemals in der Datenbank oder im Browser
            gespeichert.
          </CardDescription>
        </div>
        <div className="flex flex-wrap items-center gap-1.5 tabular-nums">
          <Badge
            variant="outline"
            className={
              configuredCount > 0
                ? "border-status-success-border bg-status-success-surface text-status-success"
                : "text-muted-foreground"
            }
          >
            {configuredCount} aktiv
          </Badge>
          {invalidCount > 0 && (
            <Badge
              variant="outline"
              className="border-status-error-border bg-status-error-surface text-status-error"
            >
              {invalidCount} fehlerhaft
            </Badge>
          )}
        </div>
      </CardHeader>
      <CardContent className="space-y-5">
        {GROUP_ORDER.map((group) => {
          const groupEntries = entries.filter((e) => e.group === group);
          if (groupEntries.length === 0) return null;
          return (
            <div key={group} className="space-y-2">
              <h3 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                {SECRET_GROUP_LABELS[group]}
              </h3>
              <div className="grid grid-cols-1 md:grid-cols-2 gap-2">
                {groupEntries.map((entry) => {
                  const style = STATUS_STYLE[entry.status];
                  return (
                    <div
                      key={entry.id}
                      className="flex items-center justify-between gap-3 rounded-md border bg-muted/20 px-3 py-2 text-xs"
                    >
                      <div className="min-w-0">
                        <p className="font-medium text-foreground truncate">{entry.label}</p>
                        <code className="text-[11px] text-muted-foreground break-all">
                          {entry.envVarDisplay}
                        </code>
                      </div>
                      <Badge variant="outline" className={`shrink-0 ${style.className}`}>
                        {style.label}
                      </Badge>
                    </div>
                  );
                })}
              </div>
            </div>
          );
        })}
      </CardContent>
    </Card>
  );
}

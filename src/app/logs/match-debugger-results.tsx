"use client";

import { useMemo, useState } from "react";
import Link from "next/link";
import {
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Download,
  Loader2,
  Settings2,
  XCircle,
} from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { CopyButton } from "@/components/shared/copy-button";
import { FilterPillGroup } from "@/components/shared/filter-pill-group";
import { useToast } from "@/components/shared/toast-provider";
import { UncertainEnqueue } from "@/components/uncertain-enqueue";
import { useWritesEnabled } from "@/contexts/live-events-context";
import { buildRulesetDraftHref, detectRulesetSePreset } from "@/lib/ruleset-draft";
import { enqueueUiNzb, UiEnqueueError } from "@/lib/ui-enqueue";
import type { MatchExplainCandidate, MatchExplainResult } from "@/matching/explain";

type VerdictFilter = "all" | "matched" | "rejected";

interface MatchDebuggerResultsProps {
  result: MatchExplainResult;
}

/** Match-Debugger verdict panel with verdict filters, copyable release titles, direct enqueue, and universal ruleset-draft links. */
export function MatchDebuggerResults({ result }: MatchDebuggerResultsProps) {
  const writesEnabled = useWritesEnabled();
  const { pushToast } = useToast();
  const [verdictFilter, setVerdictFilter] = useState<VerdictFilter>("all");
  const [hideRejected, setHideRejected] = useState(false);
  const [enqueuingKey, setEnqueuingKey] = useState<string | null>(null);
  const [enqueuedKeys, setEnqueuedKeys] = useState<Set<string>>(() => new Set());
  const [uncertain, setUncertain] = useState<{
    candidate: MatchExplainCandidate;
    rowKey: string;
    message: string;
  } | null>(null);

  const visibleCandidates = useMemo(
    () =>
      result.candidates.filter((c) => {
        if (verdictFilter === "matched") return c.verdict === "matched";
        if (verdictFilter === "rejected") return c.verdict === "rejected";
        if (hideRejected && c.verdict === "rejected") return false;
        return true;
      }),
    [result.candidates, verdictFilter, hideRejected]
  );

  // Allow creating a series ruleset draft even at 0 catalogue/matched hits.
  const seriesHeaderDraftHref =
    result.query.kind === "series" && result.target.found && result.target.title
      ? buildRulesetDraftHref({
          tvdbId: result.query.tvdbId,
          topic: result.candidates[0]?.topic || result.target.title,
          showName: result.target.title,
          channel: result.candidates[0]?.channel,
        })
      : null;

  const handleDirectEnqueue = async (
    candidate: MatchExplainCandidate,
    rowKey: string,
    newIntent = false
  ) => {
    const payload = candidate.enqueue;
    if (!payload || !writesEnabled || enqueuingKey) return;
    setEnqueuingKey(rowKey);
    setUncertain(null);
    try {
      await enqueueUiNzb(
        {
          nzb: payload.nzb,
          category: payload.category,
          fingerprint: payload.fingerprint,
        },
        newIntent
      );
      setEnqueuedKeys((prev) => new Set(prev).add(rowKey));
      pushToast({
        title: "In Warteschlange eingereiht",
        description: payload.title,
        variant: "success",
      });
    } catch (err) {
      if (err instanceof UiEnqueueError && err.uncertain) {
        setUncertain({ candidate, rowKey, message: err.message });
      } else {
        pushToast({
          title: "Download konnte nicht eingereiht werden",
          description: err instanceof Error ? err.message : "Unbekannter Fehler",
          variant: "error",
        });
      }
    } finally {
      setEnqueuingKey(null);
    }
  };

  return (
    <Card>
      <CardHeader className="space-y-3">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <CardTitle as="h2" className="text-base">
              {result.target.found
                ? `${result.target.title}${result.target.year ? ` (${result.target.year})` : ""}`
                : "Titel lokal nicht gefunden"}
            </CardTitle>
            <CardDescription className="tabular-nums">
              Quelle: {result.target.source} · Katalog-Kandidaten: {result.catalogueCount} ·
              Treffer: {result.matchedCount} · Abgelehnt: {result.rejectedCount}
            </CardDescription>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {seriesHeaderDraftHref && (
              <Button asChild size="xs" variant="outline">
                <Link href={seriesHeaderDraftHref}>
                  <Settings2 className="w-3.5 h-3.5" />
                  Ruleset-Entwurf erstellen
                </Link>
              </Button>
            )}
            <Badge
              variant="outline"
              className="border-status-success-border bg-status-success-surface text-status-success tabular-nums"
            >
              {result.matchedCount} Treffer
            </Badge>
            <Badge variant="outline" className="tabular-nums">
              {result.rejectedCount} Abgelehnt
            </Badge>
          </div>
        </div>

        {result.candidates.length > 0 && (
          <div className="flex flex-wrap items-center justify-between gap-2">
            <FilterPillGroup
              ariaLabel="Kandidaten-Filter"
              value={verdictFilter}
              onChange={(next) => {
                setVerdictFilter(next);
                if (next !== "all") setHideRejected(false);
              }}
              options={[
                { value: "all", label: "Alle", count: result.candidates.length },
                { value: "matched", label: "Gematcht", count: result.matchedCount },
                { value: "rejected", label: "Abgelehnt", count: result.rejectedCount },
              ]}
            />
            {verdictFilter === "all" && result.rejectedCount > 0 && (
              <Button
                type="button"
                size="xs"
                variant="ghost"
                onClick={() => setHideRejected((prev) => !prev)}
              >
                {hideRejected ? (
                  <ChevronDown className="w-3.5 h-3.5" />
                ) : (
                  <ChevronUp className="w-3.5 h-3.5" />
                )}
                {hideRejected
                  ? `Abgelehnte anzeigen (${result.rejectedCount})`
                  : "Abgelehnte einklappen"}
              </Button>
            )}
          </div>
        )}
      </CardHeader>

      <CardContent className="space-y-3">
        {uncertain && (
          <div
            role="alert"
            className="rounded-md border border-status-warning-border bg-status-warning-surface p-3 space-y-2 text-xs text-status-warning"
          >
            <p className="font-medium">{uncertain.message}</p>
            <UncertainEnqueue
              busy={Boolean(enqueuingKey)}
              retry={() => void handleDirectEnqueue(uncertain.candidate, uncertain.rowKey, false)}
              startNew={() => void handleDirectEnqueue(uncertain.candidate, uncertain.rowKey, true)}
            />
          </div>
        )}

        {!result.target.found ? (
          <p className="text-sm text-muted-foreground">
            Für diese ID liegen keine lokalen Arr- oder Metadaten-Cache-Einträge vor. Synchronisiere
            Sonarr/Radarr in den Einstellungen oder wähle einen Titel aus dem Bestand.
          </p>
        ) : result.candidates.length === 0 ? (
          <p className="text-sm text-muted-foreground">
            Keine passenden Katalog-Kandidaten im lokalen Mediathek-Katalog gefunden.
          </p>
        ) : visibleCandidates.length === 0 ? (
          <p className="text-sm text-muted-foreground">
            Keine Kandidaten für den gewählten Filter.
          </p>
        ) : (
          visibleCandidates.map((candidate, idx) => {
            const rowKey = `${candidate.channel}-${candidate.title}-${idx}`;
            const isEnqueued = enqueuedKeys.has(rowKey);
            const draftHref =
              result.query.kind === "series" &&
              candidate.verdict === "rejected" &&
              result.target.title &&
              result.target.title.trim() !== ""
                ? buildRulesetDraftHref({
                    tvdbId: result.query.tvdbId,
                    topic: candidate.topic.trim() || result.target.title,
                    showName: result.target.title,
                    channel: candidate.channel,
                    sePreset: detectRulesetSePreset(candidate.title),
                  })
                : null;

            return (
              <div key={rowKey} className="rounded-lg border p-3.5 space-y-2 text-sm">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2 min-w-0">
                    {candidate.verdict === "matched" ? (
                      <CheckCircle2 className="w-4 h-4 text-status-success shrink-0" />
                    ) : (
                      <XCircle className="w-4 h-4 text-status-error shrink-0" />
                    )}
                    <Badge variant="outline" className="shrink-0">
                      {candidate.channel}
                    </Badge>
                    <span className="font-medium truncate" title={candidate.title}>
                      {candidate.title}
                    </span>
                  </div>
                  <div className="flex items-center gap-1.5 shrink-0">
                    {candidate.verdict === "matched" && candidate.enqueue && (
                      <Button
                        type="button"
                        size="xs"
                        variant={isEnqueued ? "secondary" : "default"}
                        disabled={!writesEnabled || isEnqueued || enqueuingKey === rowKey}
                        title={!writesEnabled ? "Im Wartungsmodus deaktiviert" : undefined}
                        onClick={() => void handleDirectEnqueue(candidate, rowKey, false)}
                      >
                        {enqueuingKey === rowKey ? (
                          <Loader2 className="w-3.5 h-3.5 animate-spin" />
                        ) : isEnqueued ? (
                          <Check className="w-3.5 h-3.5" />
                        ) : (
                          <Download className="w-3.5 h-3.5" />
                        )}
                        {isEnqueued ? "Eingereiht" : "In Warteschlange"}
                      </Button>
                    )}
                    <Badge
                      variant="outline"
                      className={
                        candidate.verdict === "matched"
                          ? "border-status-success-border bg-status-success-surface text-status-success"
                          : "text-muted-foreground"
                      }
                    >
                      {candidate.verdict === "matched" ? "Akzeptiert" : "Abgelehnt"}
                    </Badge>
                  </div>
                </div>

                <div className="grid grid-cols-1 md:grid-cols-3 gap-2 text-xs text-muted-foreground">
                  <div>
                    <strong>Enrichment:</strong>{" "}
                    {candidate.enrichment.cached
                      ? `${candidate.enrichment.sourceModule ?? "cache"} · Ton: ${candidate.enrichment.audioLanguage ?? "unbekannt"}${candidate.enrichment.resolution ? ` · ${candidate.enrichment.resolution}` : ""}`
                      : "nicht im Cache"}
                  </div>
                  <div>
                    <strong>Matching:</strong> {candidate.matching.detail}
                  </div>
                  <div>
                    <strong>Sprachpolitik:</strong> {candidate.languagePolicy.reason}
                  </div>
                </div>

                {candidate.releaseTitle && (
                  <div className="flex items-center gap-2 text-xs min-w-0">
                    <strong className="shrink-0">Release-Vorschau:</strong>
                    <code
                      className="min-w-0 truncate rounded bg-muted px-1.5 py-0.5 font-mono"
                      title={candidate.releaseTitle}
                    >
                      {candidate.releaseTitle}
                    </code>
                    <CopyButton
                      value={candidate.releaseTitle}
                      label="Release-Titel kopieren"
                      size="icon"
                      variant="ghost"
                      className="h-7 w-7 shrink-0"
                    />
                  </div>
                )}

                {(candidate.rejectionReason || draftHref) && (
                  <div className="flex flex-wrap items-center justify-between gap-2 pt-0.5">
                    {candidate.rejectionReason ? (
                      <p className="text-xs text-status-error">
                        <strong>Ablehnung ({candidate.rejectionStage}):</strong>{" "}
                        {candidate.rejectionReason}
                      </p>
                    ) : (
                      <span />
                    )}
                    {draftHref && (
                      <Button asChild size="xs" variant="outline" className="shrink-0">
                        <Link href={draftHref}>
                          <Settings2 className="w-3.5 h-3.5" />
                          Ruleset-Entwurf erstellen
                        </Link>
                      </Button>
                    )}
                  </div>
                )}
              </div>
            );
          })
        )}
      </CardContent>
    </Card>
  );
}

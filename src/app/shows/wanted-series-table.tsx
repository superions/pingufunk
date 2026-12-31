"use client";

import { Fragment, useState } from "react";
import Link from "next/link";
import {
  AlertTriangle,
  Check,
  ChevronDown,
  ChevronRight,
  ChevronsDownUp,
  ChevronsUpDown,
  Clock,
  Download,
  Search,
  SearchCheck,
  SlidersHorizontal,
  Tv,
} from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button, buttonVariants } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { formatExpiryBadge } from "@/lib/expiry-format";
import { buildRulesetDraftHref } from "@/lib/ruleset-draft";
import { cn } from "@/lib/utils";
import type {
  AvailabilityEnqueueCandidate,
  MatchBlockReason,
  WantedSeriesAvailability,
} from "@/orchestration/availability";

interface WantedSeriesTableProps {
  series: WantedSeriesAvailability[];
  writesEnabled?: boolean;
  enqueuingKeys?: Set<string>;
  enqueuedKeys?: Set<string>;
  onDirectEnqueue?: (
    key: string,
    candidate: AvailabilityEnqueueCandidate,
    category: string
  ) => void;
}

function formatEpisodeCode(season: number, episode: number): string {
  return `S${String(season).padStart(2, "0")}E${String(episode).padStart(2, "0")}`;
}

function matchBlockedLabel(reason?: MatchBlockReason): string {
  switch (reason) {
    case "topic_mismatch":
      return "Katalog: Thema nicht zugeordnet";
    case "runtime_mismatch":
      return "Katalog: Laufzeit abweichend";
    case "runtime_missing":
      return "Katalog: Laufzeit fehlt";
    default:
      return "Katalog: Match blockiert";
  }
}

export function WantedSeriesTable({
  series,
  writesEnabled = true,
  enqueuingKeys = new Set(),
  enqueuedKeys = new Set(),
  onDirectEnqueue,
}: WantedSeriesTableProps) {
  const [expanded, setExpanded] = useState<Set<number>>(() => new Set());
  const allExpanded = series.length > 0 && series.every((item) => expanded.has(item.tvdbId));

  const toggleSeries = (tvdbId: number) =>
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(tvdbId)) next.delete(tvdbId);
      else next.add(tvdbId);
      return next;
    });

  const toggleAll = () =>
    setExpanded(allExpanded ? new Set() : new Set(series.map((item) => item.tvdbId)));

  return (
    <Card>
      <CardHeader className="pb-3">
        <div className="flex items-center justify-between gap-2">
          <CardTitle as="h2" className="flex items-center gap-2 text-base">
            <Tv className="w-4 h-4" />
            Überwachte Serien ({series.length})
          </CardTitle>
          {series.length > 0 && (
            <Button type="button" variant="outline" size="xs" onClick={toggleAll}>
              {allExpanded ? (
                <>
                  <ChevronsDownUp className="w-3.5 h-3.5" />
                  Alle zuklappen
                </>
              ) : (
                <>
                  <ChevronsUpDown className="w-3.5 h-3.5" />
                  Alle aufklappen
                </>
              )}
            </Button>
          )}
        </div>
      </CardHeader>
      <CardContent className="p-0">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead className="w-10">
                <span className="sr-only">Episoden aufklappen</span>
              </TableHead>
              <TableHead>Serie</TableHead>
              <TableHead>Fehlend</TableHead>
              <TableHead>Quellen-Verfügbarkeit</TableHead>
              <TableHead className="text-right">Aktionen</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {series.map((item) => {
              const isExpanded = expanded.has(item.tvdbId);
              const expiry = formatExpiryBadge(item.earliestAvailableUntil);
              const episodes = item.episodes ?? [];
              const rulesetHref =
                item.status === "match_blocked"
                  ? buildRulesetDraftHref({
                      tvdbId: item.tvdbId,
                      topic: item.suggestedTopic || item.title,
                      showName: item.title,
                      channel: item.suggestedChannel ?? null,
                    })
                  : null;

              return (
                <Fragment key={item.tvdbId}>
                  <TableRow
                    className="cursor-pointer"
                    onClick={(event) => {
                      if ((event.target as HTMLElement).closest("a, button, input, select")) return;
                      toggleSeries(item.tvdbId);
                    }}
                  >
                    <TableCell className="pr-0">
                      <Button
                        type="button"
                        size="icon-xs"
                        variant="ghost"
                        aria-expanded={isExpanded}
                        aria-label={`Episoden von ${item.title} ${isExpanded ? "einklappen" : "aufklappen"}`}
                        onClick={() => toggleSeries(item.tvdbId)}
                      >
                        {isExpanded ? (
                          <ChevronDown className="w-4 h-4" />
                        ) : (
                          <ChevronRight className="w-4 h-4" />
                        )}
                      </Button>
                    </TableCell>
                    <TableCell className="font-medium">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span>{item.title}</span>
                        {(item.cutoffUnmetCount ?? 0) > 0 && (
                          <Badge variant="info" className="text-xs tabular-nums">
                            {item.cutoffUnmetCount} Upgrade
                          </Badge>
                        )}
                      </div>
                      <div className="text-xs text-muted-foreground tabular-nums">
                        TVDB {item.tvdbId}
                      </div>
                    </TableCell>
                    <TableCell>
                      <Badge variant="outline" className="tabular-nums">
                        {item.missingEpisodeCount} Episode(n)
                      </Badge>
                    </TableCell>
                    <TableCell>
                      <div className="flex flex-wrap gap-1.5">
                        {expiry && (
                          <Badge
                            variant={expiry.urgent ? "error" : "warning"}
                            className="tabular-nums"
                          >
                            <Clock className="w-3 h-3 mr-1" />
                            {expiry.label}
                          </Badge>
                        )}
                        {item.sources.length > 0 ? (
                          item.sources.map((badge) => (
                            <Badge
                              key={`${badge.source}-${badge.label}`}
                              variant={badge.adOrOvOnly ? "secondary" : "success"}
                            >
                              {badge.label}
                            </Badge>
                          ))
                        ) : item.status === "match_blocked" ? (
                          <Badge variant="warning">
                            <AlertTriangle className="w-3 h-3 mr-1" />
                            {matchBlockedLabel(item.blockReason)}
                          </Badge>
                        ) : (
                          <Badge variant="outline">nicht gefunden</Badge>
                        )}
                      </div>
                    </TableCell>
                    <TableCell className="text-right">
                      <div className="inline-flex flex-wrap items-center justify-end gap-1.5">
                        {rulesetHref && (
                          <Link
                            href={rulesetHref}
                            className={buttonVariants({ size: "xs", variant: "secondary" })}
                          >
                            <SlidersHorizontal className="w-3.5 h-3.5" />
                            Ruleset-Entwurf
                          </Link>
                        )}
                        <Link
                          href={item.matchExplainHref}
                          className={buttonVariants({ size: "xs", variant: "outline" })}
                        >
                          <SearchCheck className="w-3.5 h-3.5" />
                          Match prüfen
                        </Link>
                        <Link
                          href={item.searchHref}
                          className={buttonVariants({ size: "xs", variant: "outline" })}
                        >
                          <Search className="w-3.5 h-3.5" />
                          Suchen
                        </Link>
                      </div>
                    </TableCell>
                  </TableRow>
                  {isExpanded && (
                    <TableRow className="bg-muted/30 hover:bg-muted/30">
                      <TableCell colSpan={5} className="p-0">
                        <div className="px-6 py-3 space-y-2">
                          {episodes.length === 0 ? (
                            <p className="text-xs text-muted-foreground">
                              Keine fehlenden Einzel-Episoden im aktuellen Snapshot vorhanden.
                            </p>
                          ) : (
                            <div className="divide-y rounded-md border bg-background">
                              {episodes.map((ep) => {
                                const epKey = `series-${item.tvdbId}-s${ep.seasonNumber}e${ep.episodeNumber}`;
                                const epExpiry = formatExpiryBadge(ep.earliestAvailableUntil);
                                const isEnqueuing = enqueuingKeys.has(epKey);
                                const isEnqueued = enqueuedKeys.has(epKey);
                                const epSearchHref =
                                  ep.searchHref ||
                                  `/search?type=series&q=${encodeURIComponent(`${item.title} ${ep.title}`.trim())}`;

                                return (
                                  <div
                                    key={epKey}
                                    className="flex flex-wrap items-center justify-between gap-3 px-3 py-2 text-sm"
                                  >
                                    <div className="flex items-center gap-2 min-w-0">
                                      <Badge
                                        variant="outline"
                                        className="font-mono text-xs shrink-0 tabular-nums"
                                      >
                                        {formatEpisodeCode(ep.seasonNumber, ep.episodeNumber)}
                                      </Badge>
                                      {ep.cutoffUnmet && (
                                        <Badge variant="info" className="text-xs shrink-0">
                                          Upgrade
                                          {ep.currentQuality ? ` (${ep.currentQuality})` : ""}
                                        </Badge>
                                      )}
                                      <span className="truncate font-medium" title={ep.title}>
                                        {ep.title}
                                      </span>
                                      {ep.airDate && (
                                        <span className="text-xs text-muted-foreground shrink-0 tabular-nums">
                                          ({ep.airDate})
                                        </span>
                                      )}
                                    </div>
                                    <div className="flex flex-wrap items-center gap-1.5">
                                      {epExpiry && (
                                        <Badge
                                          variant={epExpiry.urgent ? "error" : "warning"}
                                          className="text-xs tabular-nums"
                                        >
                                          <Clock className="w-3 h-3 mr-1" />
                                          {epExpiry.label}
                                        </Badge>
                                      )}
                                      {ep.sources.length > 0 ? (
                                        ep.sources.map((badge) => (
                                          <Badge
                                            key={`${badge.source}-${badge.label}`}
                                            variant={badge.adOrOvOnly ? "secondary" : "success"}
                                            className="text-xs"
                                          >
                                            {badge.label}
                                          </Badge>
                                        ))
                                      ) : ep.status === "match_blocked" ? (
                                        <Badge variant="warning" className="text-xs">
                                          <AlertTriangle className="w-3 h-3 mr-1" />
                                          {matchBlockedLabel(ep.blockReason)}
                                        </Badge>
                                      ) : (
                                        <Badge variant="outline" className="text-xs">
                                          nicht gefunden
                                        </Badge>
                                      )}
                                      {ep.enqueue && onDirectEnqueue && (
                                        <Button
                                          type="button"
                                          size="xs"
                                          variant={isEnqueued ? "secondary" : "default"}
                                          disabled={!writesEnabled || isEnqueuing || isEnqueued}
                                          onClick={() =>
                                            onDirectEnqueue(epKey, ep.enqueue!, "sonarr")
                                          }
                                        >
                                          {isEnqueued ? (
                                            <>
                                              <Check className="w-3.5 h-3.5" />
                                              Eingereiht
                                            </>
                                          ) : (
                                            <>
                                              <Download className="w-3.5 h-3.5" />
                                              {isEnqueuing ? "Lädt…" : "Herunterladen"}
                                            </>
                                          )}
                                        </Button>
                                      )}
                                      <Link
                                        href={epSearchHref}
                                        className={cn(
                                          buttonVariants({ size: "xs", variant: "ghost" })
                                        )}
                                      >
                                        <Search className="w-3.5 h-3.5" />
                                        Suchen
                                      </Link>
                                      <Link
                                        href={ep.matchExplainHref}
                                        className={cn(
                                          buttonVariants({ size: "xs", variant: "ghost" })
                                        )}
                                      >
                                        <SearchCheck className="w-3.5 h-3.5" />
                                        Match prüfen
                                      </Link>
                                    </div>
                                  </div>
                                );
                              })}
                            </div>
                          )}
                          {item.missingEpisodeCount > episodes.length && (
                            <p className="text-xs text-muted-foreground tabular-nums">
                              Angezeigt werden die neuesten {episodes.length} von{" "}
                              {item.missingEpisodeCount} fehlenden Episoden.
                            </p>
                          )}
                        </div>
                      </TableCell>
                    </TableRow>
                  )}
                </Fragment>
              );
            })}
          </TableBody>
        </Table>
      </CardContent>
    </Card>
  );
}

"use client";

import { Fragment, useState } from "react";
import Link from "next/link";
import {
  AlertTriangle,
  ChevronDown,
  ChevronRight,
  Clock,
  Search,
  SearchCheck,
  Settings2,
  Tv,
} from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button, buttonVariants } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { buildRulesetDraftHref } from "@/lib/ruleset-draft";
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
import type { MatchBlockReason, WantedSeriesAvailability } from "@/orchestration/availability";

interface WantedSeriesTableProps {
  series: WantedSeriesAvailability[];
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

export function WantedSeriesTable({ series }: WantedSeriesTableProps) {
  const [expanded, setExpanded] = useState<Set<number>>(() => new Set());

  const toggleSeries = (tvdbId: number) => {
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(tvdbId)) next.delete(tvdbId);
      else next.add(tvdbId);
      return next;
    });
  };

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2 text-base">
          <Tv className="w-4 h-4" />
          Überwachte Serien ({series.length})
        </CardTitle>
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
              return (
                <Fragment key={item.tvdbId}>
                  <TableRow>
                    <TableCell className="pr-0">
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        className="h-8 w-8 p-0"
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
                      <div>{item.title}</div>
                      <div className="text-xs text-muted-foreground">TVDB {item.tvdbId}</div>
                    </TableCell>
                    <TableCell>
                      <Badge variant="outline">{item.missingEpisodeCount} Episode(n)</Badge>
                    </TableCell>
                    <TableCell>
                      <div className="flex flex-wrap gap-1.5">
                        {expiry && (
                          <Badge variant={expiry.urgent ? "destructive" : "outline"}>
                            <Clock className="w-3 h-3 mr-1" />
                            {expiry.label}
                          </Badge>
                        )}
                        {item.sources.length > 0 ? (
                          item.sources.map((badge) => (
                            <Badge
                              key={`${badge.source}-${badge.label}`}
                              variant={badge.adOrOvOnly ? "secondary" : "default"}
                            >
                              {badge.label}
                            </Badge>
                          ))
                        ) : item.status === "match_blocked" ? (
                          <Badge
                            variant="outline"
                            className="border-amber-500/60 bg-amber-500/10 text-amber-800 dark:text-amber-300"
                          >
                            <AlertTriangle className="w-3 h-3 mr-1" />
                            {matchBlockedLabel(item.blockReason)}
                          </Badge>
                        ) : (
                          <Badge variant="outline">nicht gefunden</Badge>
                        )}
                      </div>
                    </TableCell>
                    <TableCell className="text-right">
                      <div className="inline-flex items-center gap-1.5">
                        {(() => {
                          const rulesetHref = buildRulesetDraftHref({
                            tvdbId: item.tvdbId,
                            topic: item.title,
                            showName: item.title,
                          });
                          return rulesetHref ? (
                            <Link
                              href={rulesetHref}
                              className={buttonVariants({ size: "sm", variant: "ghost" })}
                              title="Ruleset-Entwurf für diese Serie öffnen"
                            >
                              <Settings2 className="w-3.5 h-3.5 mr-1" />
                              Ruleset
                            </Link>
                          ) : null;
                        })()}
                        <Link
                          href={item.matchExplainHref}
                          className={buttonVariants({ size: "sm", variant: "outline" })}
                        >
                          <SearchCheck className="w-3.5 h-3.5 mr-1.5" />
                          Match prüfen
                        </Link>
                        <Link
                          href={item.searchHref}
                          className={buttonVariants({ size: "sm", variant: "outline" })}
                        >
                          <Search className="w-3.5 h-3.5 mr-1.5" />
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
                                const epExpiry = formatExpiryBadge(ep.earliestAvailableUntil);
                                return (
                                  <div
                                    key={`${item.tvdbId}-${ep.seasonNumber}-${ep.episodeNumber}`}
                                    className="flex flex-wrap items-center justify-between gap-3 px-3 py-2 text-sm"
                                  >
                                    <div className="flex items-center gap-2.5 min-w-0">
                                      <Badge
                                        variant="outline"
                                        className="font-mono text-xs shrink-0"
                                      >
                                        {formatEpisodeCode(ep.seasonNumber, ep.episodeNumber)}
                                      </Badge>
                                      <span className="truncate font-medium">{ep.title}</span>
                                      {ep.airDate && (
                                        <span className="text-xs text-muted-foreground shrink-0">
                                          ({ep.airDate})
                                        </span>
                                      )}
                                    </div>
                                    <div className="flex flex-wrap items-center gap-2">
                                      {epExpiry && (
                                        <Badge
                                          variant={epExpiry.urgent ? "destructive" : "outline"}
                                          className="text-xs"
                                        >
                                          <Clock className="w-3 h-3 mr-1" />
                                          {epExpiry.label}
                                        </Badge>
                                      )}
                                      {ep.sources.length > 0 ? (
                                        ep.sources.map((badge) => (
                                          <Badge
                                            key={`${badge.source}-${badge.label}`}
                                            variant={badge.adOrOvOnly ? "secondary" : "default"}
                                            className="text-xs"
                                          >
                                            {badge.label}
                                          </Badge>
                                        ))
                                      ) : ep.status === "match_blocked" ? (
                                        <Badge
                                          variant="outline"
                                          className="text-xs border-amber-500/60 bg-amber-500/10 text-amber-800 dark:text-amber-300"
                                        >
                                          <AlertTriangle className="w-3 h-3 mr-1" />
                                          {matchBlockedLabel(ep.blockReason)}
                                        </Badge>
                                      ) : (
                                        <Badge variant="outline" className="text-xs">
                                          nicht gefunden
                                        </Badge>
                                      )}
                                      <Link
                                        href={ep.matchExplainHref}
                                        className={cn(
                                          buttonVariants({ size: "sm", variant: "ghost" }),
                                          "h-7 px-2 text-xs"
                                        )}
                                      >
                                        <SearchCheck className="w-3.5 h-3.5 mr-1" />
                                        Match prüfen
                                      </Link>
                                    </div>
                                  </div>
                                );
                              })}
                            </div>
                          )}
                          {item.missingEpisodeCount > episodes.length && (
                            <p className="text-xs text-muted-foreground">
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

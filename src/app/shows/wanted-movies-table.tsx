"use client";

import Link from "next/link";
import { AlertTriangle, Check, Clock, Download, Film, Search, SearchCheck } from "lucide-react";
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
import type {
  AvailabilityEnqueueCandidate,
  MovieMatchBlockReason,
  WantedMovieAvailability,
} from "@/orchestration/availability";

interface WantedMoviesTableProps {
  movies: WantedMovieAvailability[];
  writesEnabled?: boolean;
  enqueuingKeys?: Set<string>;
  enqueuedKeys?: Set<string>;
  onDirectEnqueue?: (
    key: string,
    candidate: AvailabilityEnqueueCandidate,
    category: string
  ) => void;
}

function movieMatchBlockedLabel(reason?: MovieMatchBlockReason): string {
  switch (reason) {
    case "year_conflict":
      return "Katalog: Erscheinungsjahr weicht ab";
    case "runtime_mismatch":
      return "Katalog: Laufzeit abweichend";
    case "runtime_missing":
      return "Katalog: Laufzeit fehlt";
    default:
      return "Katalog: Match blockiert";
  }
}

export function WantedMoviesTable({
  movies,
  writesEnabled = true,
  enqueuingKeys = new Set(),
  enqueuedKeys = new Set(),
  onDirectEnqueue,
}: WantedMoviesTableProps) {
  return (
    <Card>
      <CardHeader className="pb-3">
        <CardTitle as="h2" className="flex items-center gap-2 text-base">
          <Film className="w-4 h-4" />
          Überwachte Filme ({movies.length})
        </CardTitle>
      </CardHeader>
      <CardContent className="p-0">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Film</TableHead>
              <TableHead>Jahr</TableHead>
              <TableHead>Quellen-Verfügbarkeit</TableHead>
              <TableHead className="text-right">Aktionen</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {movies.map((movie) => {
              const expiry = formatExpiryBadge(movie.earliestAvailableUntil);
              const movieKey = `movie-${movie.tmdbId}`;
              const isEnqueuing = enqueuingKeys.has(movieKey);
              const isEnqueued = enqueuedKeys.has(movieKey);

              return (
                <TableRow key={movie.tmdbId}>
                  <TableCell className="font-medium">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span>{movie.title}</span>
                      {movie.cutoffUnmet && (
                        <Badge variant="info" className="text-xs">
                          Upgrade{movie.currentQuality ? ` (${movie.currentQuality})` : ""}
                        </Badge>
                      )}
                    </div>
                    <div className="text-xs text-muted-foreground tabular-nums">
                      TMDB {movie.tmdbId}
                    </div>
                  </TableCell>
                  <TableCell className="tabular-nums">
                    {movie.year && movie.year > 0 ? movie.year : "—"}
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
                      {movie.sources.length > 0 ? (
                        movie.sources.map((badge) => (
                          <Badge
                            key={`${badge.source}-${badge.label}`}
                            variant={badge.adOrOvOnly ? "secondary" : "success"}
                          >
                            {badge.label}
                          </Badge>
                        ))
                      ) : movie.status === "match_blocked" ? (
                        <Badge variant="warning">
                          <AlertTriangle className="w-3 h-3 mr-1" />
                          {movieMatchBlockedLabel(movie.blockReason)}
                        </Badge>
                      ) : movie.isAvailable === false ? (
                        <Badge variant="outline">noch nicht veröffentlicht</Badge>
                      ) : (
                        <Badge variant="outline">nicht gefunden</Badge>
                      )}
                    </div>
                  </TableCell>
                  <TableCell className="text-right">
                    <div className="inline-flex flex-wrap items-center justify-end gap-1.5">
                      {movie.enqueue && onDirectEnqueue && (
                        <Button
                          type="button"
                          size="xs"
                          variant={isEnqueued ? "secondary" : "default"}
                          disabled={!writesEnabled || isEnqueuing || isEnqueued}
                          onClick={() => onDirectEnqueue(movieKey, movie.enqueue!, "radarr")}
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
                        href={movie.matchExplainHref}
                        className={buttonVariants({ size: "xs", variant: "outline" })}
                      >
                        <SearchCheck className="w-3.5 h-3.5" />
                        Match prüfen
                      </Link>
                      <Link
                        href={movie.searchHref}
                        className={buttonVariants({ size: "xs", variant: "outline" })}
                      >
                        <Search className="w-3.5 h-3.5" />
                        Suchen
                      </Link>
                    </div>
                  </TableCell>
                </TableRow>
              );
            })}
          </TableBody>
        </Table>
      </CardContent>
    </Card>
  );
}

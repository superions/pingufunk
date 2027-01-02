"use client";

import Link from "next/link";
import { AlertTriangle, CalendarClock, Clock, Film, Search, SearchCheck } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { arrMovieStatusBadge } from "@/lib/arr-movie-status";
import { formatExpiryBadge } from "@/lib/expiry-format";
import type { MovieMatchBlockReason, WantedMovieAvailability } from "@/orchestration/availability";

interface WantedMoviesTableProps {
  movies: WantedMovieAvailability[];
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

export function WantedMoviesTable({ movies }: WantedMoviesTableProps) {
  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2 text-base">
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
              const releaseBadge = arrMovieStatusBadge(
                movie.releaseStatus,
                movie.minimumAvailability
              );
              return (
                <TableRow key={movie.tmdbId}>
                  <TableCell className="font-medium">
                    <div>{movie.title}</div>
                    <div className="text-xs text-muted-foreground">TMDB {movie.tmdbId}</div>
                  </TableCell>
                  <TableCell>{movie.year && movie.year > 0 ? movie.year : "—"}</TableCell>
                  <TableCell>
                    <div className="flex flex-wrap gap-1.5">
                      {expiry && (
                        <Badge variant={expiry.urgent ? "destructive" : "outline"}>
                          <Clock className="w-3 h-3 mr-1" />
                          {expiry.label}
                        </Badge>
                      )}
                      {releaseBadge && (
                        <Badge variant="outline" className="text-muted-foreground">
                          <CalendarClock className="w-3 h-3 mr-1" />
                          {releaseBadge.label}
                        </Badge>
                      )}
                      {movie.sources.length > 0 ? (
                        movie.sources.map((badge) => (
                          <Badge
                            key={`${badge.source}-${badge.label}`}
                            variant={badge.adOrOvOnly ? "secondary" : "default"}
                          >
                            {badge.label}
                          </Badge>
                        ))
                      ) : movie.status === "match_blocked" ? (
                        <Badge
                          variant="outline"
                          className="border-amber-500/60 bg-amber-500/10 text-amber-800 dark:text-amber-300"
                        >
                          <AlertTriangle className="w-3 h-3 mr-1" />
                          {movieMatchBlockedLabel(movie.blockReason)}
                        </Badge>
                      ) : !releaseBadge?.unreleased ? (
                        <Badge variant="outline">nicht gefunden</Badge>
                      ) : null}
                    </div>
                  </TableCell>
                  <TableCell className="text-right">
                    <div className="inline-flex items-center gap-1.5">
                      <Button asChild size="sm" variant="outline">
                        <Link href={movie.matchExplainHref}>
                          <SearchCheck className="w-3.5 h-3.5 mr-1.5" />
                          Match prüfen
                        </Link>
                      </Button>
                      <Button asChild size="sm" variant="outline">
                        <Link href={movie.searchHref}>
                          <Search className="w-3.5 h-3.5 mr-1.5" />
                          Suchen
                        </Link>
                      </Button>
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

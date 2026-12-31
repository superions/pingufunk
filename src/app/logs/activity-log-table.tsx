"use client";

import { ChevronLeft, ChevronRight } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import type { LiveActivityEvent } from "@/lib/live-events";

const OUTCOME_STYLE: Record<LiveActivityEvent["outcome"], { label: string; className: string }> = {
  ok: {
    label: "OK",
    className: "border-status-success-border bg-status-success-surface text-status-success",
  },
  partial: {
    label: "Teilfehler",
    className: "border-status-warning-border bg-status-warning-surface text-status-warning",
  },
  error: {
    label: "Fehler",
    className: "border-status-error-border bg-status-error-surface text-status-error",
  },
};

function formatDateTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleString("de-DE", {
    day: "2-digit",
    month: "2-digit",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
}

interface ActivityLogTableProps {
  events: readonly LiveActivityEvent[];
  offset: number;
  pageSize: number;
  total: number;
  loading: boolean;
  onPrevPage: () => void;
  onNextPage: () => void;
}

/** Shared `<Table>` presentation and pagination footer for redacted audit-log events. */
export function ActivityLogTable({
  events,
  offset,
  pageSize,
  total,
  loading,
  onPrevPage,
  onNextPage,
}: ActivityLogTableProps) {
  const rangeStart = total === 0 ? 0 : offset + 1;
  const rangeEnd = Math.min(offset + events.length, total);

  return (
    <div className="space-y-4">
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead>Zeitpunkt</TableHead>
            <TableHead>Typ</TableHead>
            <TableHead>Ziel</TableHead>
            <TableHead>Dauer</TableHead>
            <TableHead>Treffer</TableHead>
            <TableHead>Status</TableHead>
            <TableHead>Hinweis</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {events.map((event) => {
            const badge = OUTCOME_STYLE[event.outcome];
            const statusNote = [event.enrichmentStatus, event.errorCode]
              .filter(Boolean)
              .join(" · ");
            const releaseSample = Array.isArray(event.releaseSample)
              ? event.releaseSample.slice(0, 3)
              : [];
            const hasNote =
              Boolean(statusNote) || Boolean(event.detail) || releaseSample.length > 0;
            return (
              <TableRow key={event.id} className="align-top">
                <TableCell className="whitespace-nowrap font-mono text-xs text-muted-foreground tabular-nums">
                  {formatDateTime(event.timestamp)}
                </TableCell>
                <TableCell className="whitespace-nowrap font-medium text-xs">
                  {event.type}
                </TableCell>
                <TableCell className="max-w-[14rem] truncate text-xs" title={event.target}>
                  {event.target}
                </TableCell>
                <TableCell className="whitespace-nowrap font-mono text-xs tabular-nums">
                  {event.durationMs !== undefined ? `${event.durationMs} ms` : "–"}
                </TableCell>
                <TableCell className="whitespace-nowrap font-mono text-xs tabular-nums">
                  {event.resultCount !== undefined ? event.resultCount : "–"}
                </TableCell>
                <TableCell className="whitespace-nowrap">
                  <Badge variant="outline" className={badge.className}>
                    {badge.label}
                  </Badge>
                </TableCell>
                <TableCell className="min-w-[16rem] max-w-md text-xs text-muted-foreground">
                  {!hasNote ? (
                    "–"
                  ) : (
                    <div className="min-w-0 space-y-1">
                      {statusNote && (
                        <p className="break-words font-medium text-foreground/85">{statusNote}</p>
                      )}
                      {event.detail && <p className="break-words leading-snug">{event.detail}</p>}
                      {releaseSample.length > 0 && (
                        <div className="flex flex-wrap gap-1 pt-0.5">
                          {releaseSample.map((title, index) => (
                            <Badge
                              key={`${event.id}-rel-${index}`}
                              variant="outline"
                              className="max-w-full min-w-0 font-mono text-[11px] font-normal text-foreground/85"
                              title={title}
                            >
                              <span className="truncate">{title}</span>
                            </Badge>
                          ))}
                        </div>
                      )}
                    </div>
                  )}
                </TableCell>
              </TableRow>
            );
          })}
        </TableBody>
      </Table>

      <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground tabular-nums">
        <span>
          Zeige {rangeStart}–{rangeEnd} von {total.toLocaleString("de-DE")} Einträgen
        </span>
        <div className="flex items-center gap-1.5">
          <Button
            type="button"
            size="xs"
            variant="outline"
            disabled={offset === 0 || loading}
            onClick={onPrevPage}
          >
            <ChevronLeft className="w-3.5 h-3.5" />
            Vorherige
          </Button>
          <Button
            type="button"
            size="xs"
            variant="outline"
            disabled={offset + pageSize >= total || loading}
            onClick={onNextPage}
          >
            Nächste
            <ChevronRight className="w-3.5 h-3.5" />
          </Button>
        </div>
      </div>
    </div>
  );
}

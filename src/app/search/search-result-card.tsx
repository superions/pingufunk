"use client";

import { useState } from "react";
import { Check, Clock, Download, ExternalLink, Globe, Subtitles } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Select } from "@/components/ui/select";
import { formatExpiryBadge } from "@/lib/expiry-format";
import { formatDate, formatDuration, formatSize } from "@/lib/formatters";
import type { UiNzbDownloads } from "@/types";
import type { SearchResult } from "./search-types";

function fallbackQualityLabel(key: string): string {
  if (key === "hd") return "HD (höchste Qualität)";
  if (key === "sd") return "SD (Standard)";
  if (key === "low") return "Kompakt (niedrig)";
  return key.toUpperCase();
}

function isSafeExternalUrl(url: string | undefined): url is string {
  return Boolean(url && /^https?:\/\//i.test(url.trim()));
}

interface SearchResultCardProps {
  result: SearchResult;
  selected: boolean;
  enqueued: boolean;
  isDownloading: boolean;
  writesEnabled: boolean;
  selectedCategory: string;
  categoryOptions: string[];
  selectedQuality: keyof UiNzbDownloads | undefined;
  renditionKeys: Array<keyof UiNzbDownloads>;
  onToggleSelect: () => void;
  onCategoryChange: (cat: string) => void;
  onQualityChange: (quality: keyof UiNzbDownloads) => void;
  onDownload: () => void;
}

/** Single search result card with batch checkbox, geo/edition badges, Mediathek preview link, and quality selector. */
export function SearchResultCard({
  result,
  selected,
  enqueued,
  isDownloading,
  writesEnabled,
  selectedCategory,
  categoryOptions,
  selectedQuality,
  renditionKeys,
  onToggleSelect,
  onCategoryChange,
  onQualityChange,
  onDownload,
}: SearchResultCardProps) {
  const [expandedDesc, setExpandedDesc] = useState(false);
  const expiry = formatExpiryBadge(result.availableUntil);
  const hasLongDescription = Boolean(result.description && result.description.length > 160);
  const previewUrl = isSafeExternalUrl(result.url_website) ? result.url_website.trim() : null;

  return (
    <Card className={selected ? "border-status-info-border bg-status-info-surface/25" : undefined}>
      <CardContent className="p-4 flex flex-col md:flex-row md:items-center justify-between gap-4">
        <div className="flex items-start gap-3 flex-1 min-w-0">
          <input
            type="checkbox"
            aria-label={`Für Batch auswählen: ${result.title}`}
            className="mt-1 h-4 w-4 rounded border cursor-pointer shrink-0"
            checked={selected}
            disabled={renditionKeys.length === 0}
            onChange={onToggleSelect}
          />
          <div className="space-y-1.5 flex-1 min-w-0">
            <div className="flex flex-wrap items-center gap-1.5">
              <Badge variant="outline">{result.channel}</Badge>
              <span
                className="text-xs text-muted-foreground truncate max-w-xs"
                title={result.topic}
              >
                {result.topic}
              </span>
              {result.category && result.category !== "unknown" && (
                <Badge variant="secondary">{result.category === "movie" ? "Film" : "Serie"}</Badge>
              )}
              {result.resolution && <Badge variant="info">{result.resolution}</Badge>}
              {result.geo && (
                <Badge variant="outline" title={`Verfügbarkeitsregion: ${result.geo}`}>
                  <Globe className="w-3 h-3 mr-1" />
                  {result.geo}
                </Badge>
              )}
              {result.audioLanguage && (
                <Badge variant="outline">{result.audioLanguage.toUpperCase()}</Badge>
              )}
              {result.subtitleLanguages && result.subtitleLanguages.length > 0 && (
                <Badge variant="outline">
                  <Subtitles className="w-3 h-3 mr-1" />
                  UT: {result.subtitleLanguages.map((l) => l.toUpperCase()).join(", ")}
                </Badge>
              )}
              {result.audioDescription && <Badge variant="secondary">AD</Badge>}
              {result.signLanguage && <Badge variant="secondary">DGS</Badge>}
              {result.originalVersion && <Badge variant="secondary">OV</Badge>}
              {result.clearSpeech && <Badge variant="secondary">Klare Sprache</Badge>}
              {expiry && (
                <Badge variant={expiry.urgent ? "error" : "warning"} className="tabular-nums">
                  <Clock className="w-3 h-3 mr-1" />
                  {expiry.label}
                </Badge>
              )}
              {enqueued && (
                <Badge variant="success">
                  <Check className="w-3 h-3 mr-1" />
                  Eingereiht
                </Badge>
              )}
            </div>

            <div className="flex items-center gap-2 min-w-0">
              <h3 className="font-semibold text-base truncate" title={result.title}>
                {result.title}
              </h3>
              {previewUrl && (
                <a
                  href={previewUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  title="In Mediathek öffnen"
                  aria-label={`In Mediathek öffnen: ${result.title}`}
                  className="inline-flex items-center gap-1 shrink-0 text-xs text-muted-foreground hover:text-foreground underline-offset-2 hover:underline"
                >
                  <ExternalLink className="w-3.5 h-3.5" />
                  <span className="hidden lg:inline">Mediathek</span>
                </a>
              )}
            </div>

            {result.description && (
              <div className="space-y-0.5">
                <p
                  className={
                    expandedDesc
                      ? "text-xs text-muted-foreground leading-relaxed"
                      : "text-xs text-muted-foreground line-clamp-2"
                  }
                >
                  {result.description}
                </p>
                {hasLongDescription && (
                  <button
                    type="button"
                    onClick={() => setExpandedDesc((prev) => !prev)}
                    className="text-[11px] font-medium text-primary hover:underline cursor-pointer"
                  >
                    {expandedDesc ? "Weniger anzeigen" : "Mehr anzeigen"}
                  </button>
                )}
              </div>
            )}

            <div className="flex flex-wrap gap-3 text-xs text-muted-foreground pt-0.5 tabular-nums">
              <span>Dauer: {formatDuration(result.duration)}</span>
              {result.size > 0 && <span>Größe: {formatSize(result.size)}</span>}
              <span>Datum: {formatDate(result.timestamp)}</span>
            </div>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2 shrink-0">
          <Select
            aria-label={`Kategorie für ${result.title}`}
            className="h-8 w-auto px-2 text-xs"
            value={selectedCategory}
            onChange={(event) => onCategoryChange(event.target.value)}
          >
            {categoryOptions.map((cat) => (
              <option key={cat} value={cat}>
                {cat}
              </option>
            ))}
          </Select>

          {renditionKeys.length > 0 && (
            <Select
              aria-label={`Qualität für ${result.title}`}
              className="h-8 w-auto px-2 text-xs"
              value={selectedQuality ?? ""}
              disabled={renditionKeys.length === 1}
              onChange={(event) => onQualityChange(event.target.value as keyof UiNzbDownloads)}
            >
              {renditionKeys.map((key) => (
                <option key={key} value={key}>
                  {result.renditionDetails?.[key]?.label ?? fallbackQualityLabel(String(key))}
                </option>
              ))}
            </Select>
          )}

          <Button
            type="button"
            size="sm"
            variant={enqueued ? "secondary" : "default"}
            onClick={onDownload}
            disabled={!writesEnabled || isDownloading || renditionKeys.length === 0}
          >
            {enqueued ? (
              <>
                <Check className="w-4 h-4" />
                Eingereiht
              </>
            ) : (
              <>
                <Download className="w-4 h-4" />
                {isDownloading ? "Startet…" : "Herunterladen"}
              </>
            )}
          </Button>
        </div>
      </CardContent>
    </Card>
  );
}

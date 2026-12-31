"use client";

import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Badge } from "@/components/ui/badge";
import {
  youtubeMappingKey,
  type YoutubeSnapshot,
  type YoutubeRegistry,
  type YoutubeMapping,
  type youtubePageSchema,
} from "@/lib/youtube-catalogue";

type YoutubeInventoryPage = ReturnType<typeof youtubePageSchema.parse>;

export function YoutubeChannelsCard({
  registry,
  snapshot,
  busy,
  onChangeRegistry,
  onError,
}: {
  registry: YoutubeRegistry;
  snapshot: YoutubeSnapshot;
  busy: boolean;
  onChangeRegistry: (next: YoutubeRegistry) => void;
  onError: (message: string) => void;
}) {
  return (
    <Card>
      <CardHeader>
        <CardTitle>Kanäle</CardTitle>
        <CardDescription>
          {registry.channels.length} von 64 Kanälen. Die Kanal-ID bleibt die Identität.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-3">
        <fieldset disabled={busy} className="space-y-3">
          {registry.channels.map((channel, index) => (
            <div key={channel.id} className="space-y-2 rounded-md border p-3">
              <div className="flex items-center justify-between gap-3">
                <label className="flex items-center gap-2 text-sm">
                  <input
                    type="checkbox"
                    checked={channel.enabled}
                    onChange={(event) =>
                      onChangeRegistry({
                        ...registry,
                        channels: registry.channels.map((row, i) =>
                          i === index ? { ...row, enabled: event.target.checked } : row
                        ),
                      })
                    }
                  />
                  {channel.name} aktiv
                </label>
                {snapshot.presetChannelIds.includes(channel.id) && (
                  <Badge variant="secondary">Vorgabe</Badge>
                )}
              </div>
              <Input
                aria-label={`Kanalname ${channel.id}`}
                value={channel.name}
                onChange={(event) =>
                  onChangeRegistry({
                    ...registry,
                    channels: registry.channels.map((row, i) =>
                      i === index ? { ...row, name: event.target.value } : row
                    ),
                  })
                }
              />
              <a
                className="break-all text-xs text-muted-foreground underline"
                target="_blank"
                rel="noreferrer"
                href={`https://www.youtube.com/channel/${channel.id}`}
              >
                {channel.id}
              </a>
              {!snapshot.presetChannelIds.includes(channel.id) && (
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => {
                    if (
                      registry.programMappings.some((mapping) => mapping.channelId === channel.id)
                    ) {
                      onError("Zuerst die Programmzuordnungen dieses Kanals entfernen.");
                      return;
                    }
                    onChangeRegistry({
                      ...registry,
                      channels: registry.channels.filter((row) => row.id !== channel.id),
                    });
                  }}
                >
                  Kanal entfernen
                </Button>
              )}
            </div>
          ))}
        </fieldset>
      </CardContent>
    </Card>
  );
}

export function YoutubeMappingsCard({
  registry,
  snapshot,
  busy,
  dirty,
  locked,
  valid,
  feedback,
  onUpdateMapping,
  onRemoveMapping,
  onOpenReport,
  onSave,
}: {
  registry: YoutubeRegistry;
  snapshot: YoutubeSnapshot;
  busy: boolean;
  dirty: boolean;
  locked: boolean;
  valid: boolean;
  feedback: { error: boolean; message: string } | null;
  onUpdateMapping: (index: number, change: Partial<YoutubeMapping>) => void;
  onRemoveMapping: (index: number) => void;
  onOpenReport: (mappingKey: string) => void;
  onSave: () => void;
}) {
  return (
    <Card>
      <CardHeader>
        <CardTitle>Programmzuordnungen</CardTitle>
        <CardDescription>
          Playlist → Serie (TVDB), einzelnes Video → Film (TMDB). Eine Programmbindung bestätigt
          noch keine einzelne Episode.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-3">
        <fieldset disabled={busy} className="space-y-3">
          {registry.programMappings.length === 0 && (
            <p className="text-sm text-muted-foreground">
              Noch keine Programmzuordnung. Oben eine Playlist oder ein Video prüfen.
            </p>
          )}
          {registry.programMappings.map((mapping, index) => (
            <div key={youtubeMappingKey(mapping)} className="space-y-3 rounded-md border p-3">
              <div className="flex items-center justify-between gap-3">
                <label className="flex items-center gap-2 text-sm">
                  <input
                    type="checkbox"
                    checked={mapping.enabled}
                    onChange={(event) => onUpdateMapping(index, { enabled: event.target.checked })}
                  />
                  {mapping.name} als {mapping.kind === "series" ? "Serie" : "Film"} aktiv
                </label>
                {snapshot.presetMappingKeys.includes(youtubeMappingKey(mapping)) && (
                  <Badge variant="secondary">Vorgabe</Badge>
                )}
              </div>
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label htmlFor={`yt-map-name-${index}`} className="text-sm">
                    Programmname
                  </label>
                  <Input
                    id={`yt-map-name-${index}`}
                    value={mapping.name}
                    onChange={(event) => onUpdateMapping(index, { name: event.target.value })}
                  />
                </div>
                <div>
                  <label htmlFor={`yt-map-target-${index}`} className="text-sm">
                    {mapping.kind === "series" ? "TVDB-ID" : "TMDB-ID"}
                  </label>
                  <Input
                    id={`yt-map-target-${index}`}
                    type="number"
                    min="1"
                    step="1"
                    value={mapping.targetId || ""}
                    onChange={(event) =>
                      onUpdateMapping(index, { targetId: Number(event.target.value) })
                    }
                  />
                </div>
              </div>
              <p className="text-sm">
                Uploader-Kanal:{" "}
                {registry.channels.find((channel) => channel.id === mapping.channelId)?.name}
              </p>
              <p className="break-all text-xs text-muted-foreground">
                {mapping.kind === "series" ? "Playlist" : "Video"}: {mapping.sourceId}
              </p>
              {mapping.kind === "series" && (
                <label className="block text-sm">
                  Nummerierung der Quelle
                  <select
                    className="mt-1 block w-full rounded-md border bg-background p-2"
                    value={mapping.sourceNumbering ?? "canonical"}
                    onChange={(event) =>
                      onUpdateMapping(index, {
                        sourceNumbering: event.target.value as "canonical" | "publisher",
                        targetOrder: "aired",
                      })
                    }
                  >
                    <option value="canonical">Kanonisch: Staffel/Folge beachten</option>
                    <option value="publisher">
                      Anbieternummerierung: eindeutige Titel übersetzen
                    </option>
                  </select>
                </label>
              )}
              <Button
                variant="outline"
                size="sm"
                aria-label={`Zuordnungsbericht ${mapping.name}`}
                aria-disabled={busy || dirty || locked}
                onClick={() => {
                  if (!busy && !dirty && !locked) onOpenReport(youtubeMappingKey(mapping));
                }}
              >
                Zuordnungsbericht
              </Button>
              {!snapshot.presetMappingKeys.includes(youtubeMappingKey(mapping)) && (
                <Button size="sm" variant="outline" onClick={() => onRemoveMapping(index)}>
                  Zuordnung entfernen
                </Button>
              )}
            </div>
          ))}
        </fieldset>
        <div className="mt-4 space-y-2">
          <Button
            aria-disabled={busy || locked || !valid || !dirty}
            onClick={() => {
              if (!busy && !locked && valid && dirty) onSave();
            }}
          >
            YouTube-Register speichern
          </Button>
          {feedback && (
            <p
              className={
                feedback.error ? "text-sm text-destructive" : "text-sm text-muted-foreground"
              }
            >
              {feedback.message}
            </p>
          )}
        </div>
      </CardContent>
    </Card>
  );
}

export function YoutubeInventoryCard({
  snapshot,
  busy,
  dirty,
  locked,
  enabled,
  coolingDown,
  inventory,
  page,
  maxEntriesPerSource = 1000,
  onRefresh,
  onCancel,
  onChangePage,
}: {
  snapshot: YoutubeSnapshot;
  busy: boolean;
  dirty: boolean;
  locked: boolean;
  enabled: boolean;
  coolingDown: boolean;
  inventory: YoutubeInventoryPage | null;
  page: number;
  maxEntriesPerSource?: number;
  onRefresh: () => void;
  onCancel: () => void;
  onChangePage: (nextPage: number) => void;
}) {
  return (
    <Card>
      <CardHeader>
        <CardTitle>Metadateninventar</CardTitle>
        <CardDescription>
          Ausdrücklicher Scan, höchstens {maxEntriesPerSource.toLocaleString("de-DE")} Videos pro
          Playlist. Frühestens alle sechs Stunden. Der letzte vollständige Index bleibt bei Fehlern
          erhalten.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        <div className="flex flex-wrap gap-2">
          <Button
            aria-disabled={
              busy ||
              dirty ||
              locked ||
              !enabled ||
              coolingDown ||
              snapshot.scan.state === "running"
            }
            onClick={() => {
              if (
                !busy &&
                !dirty &&
                !locked &&
                enabled &&
                !coolingDown &&
                snapshot.scan.state !== "running"
              )
                onRefresh();
            }}
          >
            Metadaten einlesen
          </Button>
          <Button
            variant="outline"
            aria-disabled={busy || snapshot.scan.state !== "running"}
            onClick={() => {
              if (!busy && snapshot.scan.state === "running") onCancel();
            }}
          >
            Scan abbrechen
          </Button>
        </div>
        {dirty && (
          <p className="text-sm text-muted-foreground">Vor einem Scan Änderungen speichern.</p>
        )}
        {coolingDown && snapshot.nextRefreshAt && (
          <p className="text-sm text-muted-foreground">
            Nächster Scan ab {new Date(snapshot.nextRefreshAt).toLocaleString("de-DE")}.
          </p>
        )}
        <output className="block text-sm">
          {snapshot.scan.message} {snapshot.scan.completedMappings} Zuordnungen ·{" "}
          {snapshot.scan.batches} Batches · {snapshot.scan.entries} Einträge
        </output>
        {snapshot.lastCompleteAt && (
          <p className="text-xs text-muted-foreground">
            Letzter vollständiger Scan: {new Date(snapshot.lastCompleteAt).toLocaleString("de-DE")}.{" "}
            {snapshot.indexCurrent
              ? "Passend zur gespeicherten Zuordnung."
              : "Voriger Zuordnungsstand."}{" "}
            Kein aktueller Verfügbarkeits- oder Mediennachweis.
          </p>
        )}
        {inventory && (
          <>
            <ul className="divide-y text-sm">
              {inventory.items.map((row, i) => (
                <li key={`${row.mappingKey}/${row.videoId ?? i}`} className="py-2">
                  {row.content?.title ?? "Nicht verfügbarer Playlist-Eintrag"}
                  <span className="block text-xs text-muted-foreground">
                    {row.availability === "listed"
                      ? "Im Katalog gelistet; Episode und Medien noch ungeprüft"
                      : "Privat, gelöscht oder nicht verfügbar; ohne erfundene Episodenbindung"}
                  </span>
                </li>
              ))}
            </ul>
            <div className="flex items-center gap-3">
              <Button
                size="sm"
                variant="outline"
                aria-disabled={page === 0}
                onClick={() => {
                  if (page > 0) onChangePage(page - 1);
                }}
              >
                Vorige Seite
              </Button>
              <span className="text-xs">
                Seite {page + 1} · {inventory.count} Einträge
              </span>
              <Button
                size="sm"
                variant="outline"
                aria-disabled={(page + 1) * 100 >= inventory.count}
                onClick={() => {
                  if ((page + 1) * 100 < inventory.count) onChangePage(page + 1);
                }}
              >
                Nächste Seite
              </Button>
            </div>
          </>
        )}
      </CardContent>
    </Card>
  );
}

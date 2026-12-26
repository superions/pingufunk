"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { SettingsResponseOrder } from "@/lib/settings-response-order";
import { YoutubeMappingReport } from "./youtube-mapping-report";
import { YoutubeChannelsCard, YoutubeInventoryCard, YoutubeMappingsCard } from "./youtube-sections";
import {
  confirmedYoutubeSave,
  youtubeSnapshotSchema,
  youtubeInspectionSchema,
  youtubePageSchema,
  youtubeRegistrySchema,
  youtubeMappingKey,
  changeYoutubeTarget,
  type YoutubeSnapshot,
  type YoutubeRegistry,
  type YoutubeMapping,
  type YoutubeSave,
  type YoutubeIdentity,
} from "@/lib/youtube-catalogue";

class CatalogueRequestError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}
async function requestCatalogue(body?: unknown) {
  const response = await fetch(
    "/api/youtube/catalogue",
    body === undefined
      ? { cache: "no-store", signal: AbortSignal.timeout(10000) }
      : {
          method: "POST",
          headers: { "Content-Type": "application/json", "X-Pingufunk-Catalogue": "1" },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(35000),
        }
  );
  const value = await response.json();
  if (!response.ok)
    throw new CatalogueRequestError(
      response.status,
      typeof value.error === "string" ? value.error : "Katalogantwort unbestätigt."
    );
  return value;
}

export function YoutubeSettings() {
  const order = useRef(new SettingsResponseOrder());
  const busyRef = useRef(false);
  const draftRevision = useRef<string | null>(null);
  const sourceInput = useRef<HTMLInputElement>(null);
  const lastIndex = useRef<number | null>(null);
  const [snapshot, setSnapshot] = useState<YoutubeSnapshot | null>(null);
  const [registry, setRegistry] = useState<YoutubeRegistry | null>(null);
  const [enabled, setEnabled] = useState(false);
  const [busy, setBusy] = useState(false);
  const [locked, setLocked] = useState(false);
  const [feedback, setFeedback] = useState<{ error: boolean; message: string } | null>(null);
  const [url, setUrl] = useState("");
  const [pending, setPending] = useState<YoutubeMapping | null>(null);
  const [identity, setIdentity] = useState<YoutubeIdentity | null>(null);
  const [reportKey, setReportKey] = useState<string | null>(null);
  const [page, setPage] = useState(0);
  const [inventoryReload, setInventoryReload] = useState(0);
  const [now, setNow] = useState(Date.now);
  const [inventory, setInventory] = useState<ReturnType<typeof youtubePageSchema.parse> | null>(
    null
  );
  const load = useCallback(async (reset: boolean) => {
    const token = order.current.beginRead();
    try {
      const value = youtubeSnapshotSchema.parse(await requestCatalogue());
      if (!order.current.isCurrent(token)) return;
      if (lastIndex.current !== value.lastCompleteAt) {
        setPage(0);
        lastIndex.current = value.lastCompleteAt;
      }
      setSnapshot(value);
      if (reset) {
        draftRevision.current = value.revision;
        setInventoryReload((value) => value + 1);
        setRegistry(structuredClone(value.registry));
        setEnabled(value.enabled);
        setLocked(false);
        setPending(null);
        setIdentity(null);
        setReportKey(null);
        setFeedback(null);
      } else if (draftRevision.current !== value.revision) {
        // Poll status without rebasing an unsaved draft onto another writer.
        setLocked(true);
        setFeedback({
          error: true,
          message: "Register wurde andernorts geändert. Vor dem Speichern neu laden.",
        });
      }
    } catch {
      if (order.current.isCurrent(token))
        setFeedback({
          error: true,
          message:
            "Katalog nicht bestätigt. Gespeicherten Stand neu laden; Eingaben bleiben erhalten.",
        });
    }
  }, []);
  useEffect(() => {
    void load(true);
  }, [load]);
  useEffect(() => {
    if (snapshot?.scan.state !== "running") return;
    const timer = setTimeout(() => void load(false), 1000);
    return () => clearTimeout(timer);
  }, [snapshot, load]);
  const completedAt = snapshot?.lastCompleteAt;
  useEffect(() => {
    if (!completedAt) {
      setInventory(null);
      return;
    }
    const controller = new AbortController();
    void fetch(`/api/youtube/catalogue?page=${page}`, {
      cache: "no-store",
      signal: controller.signal,
    })
      .then(async (response) => {
        if (!response.ok) throw new Error();
        return youtubePageSchema.parse(await response.json());
      })
      .then((value) => {
        if (!controller.signal.aborted) setInventory(value);
      })
      .catch(() => {
        if (!controller.signal.aborted) {
          setInventory(null);
          setFeedback({ error: true, message: "Inventarseite unbestätigt. Erneut laden." });
        }
      });
    return () => controller.abort();
  }, [page, completedAt, inventoryReload]);

  const dirty =
    !!snapshot &&
    !!registry &&
    (enabled !== snapshot.enabled ||
      JSON.stringify(registry) !== JSON.stringify(snapshot.registry));
  const valid = !!registry && youtubeRegistrySchema.safeParse(registry).success;
  const nextRefreshAt = snapshot?.nextRefreshAt;
  useEffect(() => {
    if (!nextRefreshAt) return;
    const timer = setTimeout(() => setNow(Date.now()), Math.max(0, nextRefreshAt - Date.now() + 1));
    return () => clearTimeout(timer);
  }, [nextRefreshAt]);
  const coolingDown = !!nextRefreshAt && nextRefreshAt > now;
  const run = async (operation: () => Promise<void>) => {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    setFeedback(null);
    try {
      await operation();
    } catch (error) {
      setFeedback({
        error: true,
        message: error instanceof Error ? error.message : "Aktion unbestätigt. Neu laden.",
      });
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  };
  const save = () =>
    run(async () => {
      if (!snapshot || !registry || !draftRevision.current || locked || !valid) return;
      const submitted: YoutubeSave = {
        action: "save",
        revision: draftRevision.current,
        enabled,
        registry: youtubeRegistrySchema.parse(registry),
      };
      try {
        await order.current.enqueueWrite(async () => {
          const confirmed = confirmedYoutubeSave(await requestCatalogue(submitted), submitted);
          draftRevision.current = confirmed.revision;
          setSnapshot(confirmed);
          setRegistry(structuredClone(confirmed.registry));
          setEnabled(confirmed.enabled);
        });
        setFeedback({
          error: false,
          message: "YouTube-Register gespeichert und aus der Datenbank bestätigt.",
        });
      } catch (error) {
        if (!(error instanceof CatalogueRequestError) || ![400, 403].includes(error.status))
          setLocked(true);
        throw error;
      }
    });
  const inspect = () =>
    run(async () => {
      const source = youtubeInspectionSchema.parse(
        await requestCatalogue({ action: "inspect", url: url.trim() })
      );
      if (!registry) return;
      if (
        !registry.channels.some((channel) => channel.id === source.channelId) &&
        registry.channels.length >= 64
      )
        throw new Error("Das Register ist auf 64 Kanäle begrenzt.");
      if (source.kind === "channel") {
        if (registry.channels.some((channel) => channel.id === source.channelId))
          setFeedback({ error: false, message: "Dieser Kanal ist bereits im Register." });
        else
          setRegistry({
            ...registry,
            channels: [
              ...registry.channels,
              { id: source.channelId, name: source.channelName, enabled: false },
            ],
          });
        setUrl("");
        return;
      }
      if (!registry.channels.some((channel) => channel.id === source.channelId))
        setRegistry({
          ...registry,
          channels: [
            ...registry.channels,
            { id: source.channelId, name: source.channelName, enabled: false },
          ],
        });
      const existing = registry.programMappings.find(
        (mapping) =>
          mapping.sourceId === source.sourceId &&
          mapping.kind === source.kind &&
          mapping.channelId === source.channelId
      );
      setIdentity(source.identity ?? null);
      setPending(
        existing ?? {
          kind: source.kind,
          sourceId: source.sourceId,
          channelId: source.channelId,
          name:
            source.identity?.state === "bound"
              ? (source.identity.candidates[0]?.name ?? source.name)
              : source.name,
          targetId: source.identity?.targetId ?? 0,
          enabled: false,
        }
      );
    });
  const addMapping = () => {
    if (!registry || !pending) return;
    const existing = registry.programMappings.some(
      (mapping) => youtubeMappingKey(mapping) === youtubeMappingKey(pending)
    );
    const programMappings = existing
      ? registry.programMappings.map((mapping) =>
          youtubeMappingKey(mapping) === youtubeMappingKey(pending) ? pending : mapping
        )
      : [...registry.programMappings, pending];
    if (programMappings.length > 256) {
      setFeedback({
        error: true,
        message: "Das Register ist auf 256 Programmzuordnungen begrenzt.",
      });
      return;
    }
    const parsed = youtubeRegistrySchema.safeParse({
      ...registry,
      programMappings,
    });
    if (!parsed.success) {
      setFeedback({
        error: true,
        message: "Eine gültige positive TVDB-/TMDB-ID und einen Programmnamen eingeben.",
      });
      return;
    }
    setRegistry(parsed.data);
    setPending(null);
    setIdentity(null);
    setUrl("");
    sourceInput.current?.focus();
    setFeedback({ error: false, message: "Zuordnung übernommen. Änderungen jetzt speichern." });
  };
  const updateMapping = (index: number, change: Partial<YoutubeMapping>) => {
    if (registry)
      setRegistry({
        ...registry,
        programMappings: registry.programMappings.map((mapping, i) =>
          i === index
            ? ({
                ...(change.targetId === undefined
                  ? mapping
                  : changeYoutubeTarget(mapping, change.targetId)),
                ...change,
              } as YoutubeMapping)
            : mapping
        ),
      });
  };
  const refresh = () =>
    run(async () => {
      if (!snapshot || dirty || locked) return;
      const result = await requestCatalogue({ action: "refresh", revision: snapshot.revision });
      if (result.success !== true) throw new Error("Scanstart nicht bestätigt. Stand neu laden.");
      await load(false);
    });
  return (
    <div className="space-y-4 [&_button[aria-disabled=true]]:opacity-50 [&_button[aria-disabled=true]]:cursor-not-allowed">
      <Card>
        <CardHeader>
          <CardTitle>YouTube-Quellen</CardTitle>
          <CardDescription>
            Kanäle und Serien-/Filmzuordnungen getrennt pflegen. Alle Vorgaben sind zunächst aus.
            Der Scan liest ausschließlich Metadaten ein.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          <div className="flex flex-wrap items-center gap-3">
            <Button
              variant="outline"
              aria-disabled={busy}
              onClick={() => {
                if (!busy) void load(true);
              }}
            >
              YouTube-Stand neu laden
            </Button>
            <Button
              aria-disabled={busy || locked || !valid || !dirty}
              onClick={() => {
                if (!busy && !locked && valid && dirty) void save();
              }}
            >
              {busy ? "Bitte warten …" : "YouTube-Register speichern"}
            </Button>
          </div>
          {feedback && (
            <p
              role={feedback.error ? "alert" : "status"}
              className={
                feedback.error ? "text-sm text-destructive" : "text-sm text-muted-foreground"
              }
            >
              {feedback.message}
            </p>
          )}
          {locked && (
            <p className="text-sm">
              Vor erneutem Speichern neu laden. Das übernimmt den gespeicherten Stand und ersetzt
              die lokalen Eingaben.
            </p>
          )}
          {registry && !valid && (
            <p role="alert" className="text-sm text-destructive">
              Ungültiger Eintrag: Name, eindeutige Quelle, zugehörigen Kanal und positive
              TVDB-/TMDB-ID prüfen.
            </p>
          )}
          {!registry ? (
            <output className="block">
              {feedback ? "Kein bestätigtes Register geladen." : "Kanalregister wird geladen …"}
            </output>
          ) : (
            <>
              <label className="flex items-center gap-2 text-sm font-medium">
                <input
                  type="checkbox"
                  checked={enabled}
                  disabled={busy}
                  onChange={(event) => setEnabled(event.target.checked)}
                />
                YouTube-Metadatenkatalog aktivieren
              </label>
              <div className="space-y-2">
                <label htmlFor="youtube-source-url" className="text-sm font-medium">
                  Kanal, Playlist oder Video prüfen
                </label>
                <div className="flex gap-2">
                  <Input
                    id="youtube-source-url"
                    ref={sourceInput}
                    value={url}
                    readOnly={busy}
                    onChange={(event) => setUrl(event.target.value)}
                    placeholder="https://www.youtube.com/@Kanal"
                    onKeyDown={(event) => {
                      if (event.key === "Enter" && url.trim()) void inspect();
                    }}
                  />
                  <Button
                    variant="outline"
                    aria-disabled={busy || !url.trim()}
                    onClick={() => {
                      if (url.trim()) void inspect();
                    }}
                  >
                    URL prüfen
                  </Button>
                </div>
                <p className="text-xs text-muted-foreground">
                  Die Prüfung liest YouTube-Metadaten. Speichern allein startet keinen Abruf. Kanäle
                  anschließend ausdrücklich aktivieren.
                </p>
              </div>
              {pending && (
                <fieldset disabled={busy} className="space-y-3 rounded-md border p-4">
                  <legend className="px-1 text-sm font-medium">
                    {pending.kind === "series" ? "Serie aus Playlist" : "Film aus Video"} zuordnen
                  </legend>
                  {identity && (
                    <output className="block text-sm text-muted-foreground">
                      {identity.state === "bound"
                        ? identity.origin === "preset"
                          ? "Programm-ID aus geprüfter Vorgabe. Episoden und Medien noch ungeprüft."
                          : identity.origin === "local"
                            ? "Gespeicherte Programm-ID beibehalten."
                            : "Programm-ID aus eindeutigem Metadatentreffer. Zuordnungsbericht nach dem Speichern prüfen."
                        : identity.state === "ambiguous"
                          ? "Programm-ID nicht eindeutig. Titel, Jahr und Kandidaten prüfen oder ID gezielt korrigieren."
                          : identity.state === "metadata_unavailable"
                            ? "Kanonische Metadaten nicht verfügbar. Keine ID geraten; gezielte Eingabe bleibt möglich."
                            : "Kein eindeutiger Metadatentreffer. Programm-ID gezielt eingeben."}
                    </output>
                  )}
                  {identity?.state === "ambiguous" &&
                    identity.candidates.map((candidate) => (
                      <Button
                        key={candidate.targetId}
                        variant="outline"
                        size="sm"
                        onClick={() => setPending(changeYoutubeTarget(pending, candidate.targetId))}
                      >
                        {candidate.name}
                        {candidate.year ? ` (${candidate.year})` : ""} · {candidate.targetId}
                      </Button>
                    ))}
                  <div>
                    <label htmlFor="yt-pending-name" className="block text-sm">
                      Programmname
                    </label>
                    <Input
                      id="yt-pending-name"
                      value={pending.name}
                      onChange={(event) => setPending({ ...pending, name: event.target.value })}
                    />
                  </div>
                  <div>
                    <label htmlFor="yt-pending-target" className="block text-sm">
                      {pending.kind === "series" ? "TVDB-ID" : "TMDB-ID"}
                    </label>
                    <Input
                      id="yt-pending-target"
                      type="number"
                      min="1"
                      step="1"
                      value={pending.targetId || ""}
                      onChange={(event) =>
                        setPending(changeYoutubeTarget(pending, Number(event.target.value)))
                      }
                    />
                  </div>
                  <p className="break-all font-mono text-xs text-muted-foreground">
                    {pending.sourceId}
                  </p>
                  <div className="flex gap-2">
                    <Button onClick={addMapping}>Zuordnung übernehmen</Button>
                    <Button
                      variant="outline"
                      onClick={() => {
                        setPending(null);
                        sourceInput.current?.focus();
                      }}
                    >
                      Verwerfen
                    </Button>
                  </div>
                </fieldset>
              )}
            </>
          )}
        </CardContent>
      </Card>
      {registry && snapshot && (
        <>
          <YoutubeChannelsCard
            registry={registry}
            snapshot={snapshot}
            busy={busy}
            onChangeRegistry={setRegistry}
            onError={(message) => setFeedback({ error: true, message })}
          />
          <YoutubeMappingsCard
            registry={registry}
            snapshot={snapshot}
            busy={busy}
            dirty={dirty}
            locked={locked}
            valid={valid}
            feedback={feedback}
            onUpdateMapping={updateMapping}
            onRemoveMapping={(index) =>
              setRegistry({
                ...registry,
                programMappings: registry.programMappings.filter((_, i) => i !== index),
              })
            }
            onOpenReport={setReportKey}
            onSave={() => void save()}
          />
          {reportKey && (
            <YoutubeMappingReport
              key={`${reportKey}/${snapshot.revision}`}
              mappingKey={reportKey}
              revision={snapshot.revision}
              onClose={() => setReportKey(null)}
            />
          )}
          <YoutubeInventoryCard
            snapshot={snapshot}
            busy={busy}
            dirty={dirty}
            locked={locked}
            enabled={enabled}
            coolingDown={coolingDown}
            inventory={inventory}
            page={page}
            onRefresh={() => void refresh()}
            onCancel={() =>
              void run(async () => {
                await requestCatalogue({ action: "cancel" });
                await load(false);
              })
            }
            onChangePage={setPage}
          />
        </>
      )}
    </div>
  );
}

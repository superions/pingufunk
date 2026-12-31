"use client";

import type { RefObject } from "react";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { YoutubeMappingReport } from "./youtube-mapping-report";
import { YoutubeChannelsCard, YoutubeInventoryCard, YoutubeMappingsCard } from "./youtube-sections";
import {
  changeYoutubeTarget,
  type youtubePageSchema,
  type YoutubeIdentity,
  type YoutubeMapping,
  type YoutubeRegistry,
  type YoutubeSnapshot,
} from "@/lib/youtube-catalogue";

const IDENTITY_HINTS: Record<Exclude<YoutubeIdentity["state"], "bound">, string> = {
  ambiguous:
    "Programm-ID nicht eindeutig. Titel, Jahr und Kandidaten prüfen oder ID gezielt korrigieren.",
  metadata_unavailable:
    "Kanonische Metadaten nicht verfügbar. Keine ID geraten; gezielte Eingabe bleibt möglich.",
  not_found: "Kein eindeutiger Metadatentreffer. Programm-ID gezielt eingeben.",
};

function formatIdentityHint(identity: YoutubeIdentity): string {
  if (identity.state !== "bound") return IDENTITY_HINTS[identity.state];
  if (identity.origin === "preset") {
    return "Programm-ID aus geprüfter Vorgabe. Episoden und Medien noch ungeprüft.";
  }
  return identity.origin === "local"
    ? "Gespeicherte Programm-ID beibehalten."
    : "Programm-ID aus eindeutigem Metadatentreffer. Zuordnungsbericht nach dem Speichern prüfen.";
}

interface YoutubeMappingViewState {
  sourceInput: RefObject<HTMLInputElement | null>;
  snapshot: YoutubeSnapshot | null;
  registry: YoutubeRegistry | null;
  enabled: boolean;
  busy: boolean;
  locked: boolean;
  dirty: boolean;
  valid: boolean;
  coolingDown: boolean;
  feedback: { error: boolean; message: string } | null;
  url: string;
  pending: YoutubeMapping | null;
  identity: YoutubeIdentity | null;
  reportKey: string | null;
  inventory: ReturnType<typeof youtubePageSchema.parse> | null;
  page: number;
  maxEntriesPerSource?: number;
}

interface YoutubeMappingViewActions {
  onReload: () => void;
  onSave: () => void;
  onToggleEnabled: (checked: boolean) => void;
  onUrlChange: (value: string) => void;
  onInspect: () => void;
  onChangePending: (next: YoutubeMapping | null) => void;
  onAddMapping: () => void;
  onChangeRegistry: (next: YoutubeRegistry) => void;
  onUpdateMapping: (index: number, change: Partial<YoutubeMapping>) => void;
  onRemoveMapping: (index: number) => void;
  onOpenReport: (key: string | null) => void;
  onError: (message: string) => void;
  onRefresh: () => void;
  onCancelScan: () => void;
  onChangePage: (page: number) => void;
}

export function YoutubeMappingList({
  state,
  actions,
}: {
  state: YoutubeMappingViewState;
  actions: YoutubeMappingViewActions;
}) {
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
              aria-disabled={state.busy}
              onClick={() => {
                if (!state.busy) actions.onReload();
              }}
            >
              YouTube-Stand neu laden
            </Button>
            <Button
              aria-disabled={state.busy || state.locked || !state.valid || !state.dirty}
              onClick={() => {
                if (!state.busy && !state.locked && state.valid && state.dirty) actions.onSave();
              }}
            >
              {state.busy ? "Bitte warten …" : "YouTube-Register speichern"}
            </Button>
          </div>
          {state.feedback && (
            <p
              role={state.feedback.error ? "alert" : "status"}
              className={
                state.feedback.error ? "text-sm text-destructive" : "text-sm text-muted-foreground"
              }
            >
              {state.feedback.message}
            </p>
          )}
          {state.locked && (
            <p className="text-sm">
              Vor erneutem Speichern neu laden. Das übernimmt den gespeicherten Stand und ersetzt
              die lokalen Eingaben.
            </p>
          )}
          {state.registry && !state.valid && (
            <p role="alert" className="text-sm text-destructive">
              Ungültiger Eintrag: Name, eindeutige Quelle, zugehörigen Kanal und positive
              TVDB-/TMDB-ID prüfen.
            </p>
          )}
          {!state.registry ? (
            <output className="block">
              {state.feedback
                ? "Kein bestätigtes Register geladen."
                : "Kanalregister wird geladen …"}
            </output>
          ) : (
            <>
              <label className="flex items-center gap-2 text-sm font-medium">
                <input
                  type="checkbox"
                  checked={state.enabled}
                  disabled={state.busy}
                  onChange={(event) => actions.onToggleEnabled(event.target.checked)}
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
                    ref={state.sourceInput}
                    value={state.url}
                    readOnly={state.busy}
                    onChange={(event) => actions.onUrlChange(event.target.value)}
                    placeholder="https://www.youtube.com/@Kanal"
                    onKeyDown={(event) => {
                      if (event.key === "Enter" && state.url.trim()) actions.onInspect();
                    }}
                  />
                  <Button
                    variant="outline"
                    aria-disabled={state.busy || !state.url.trim()}
                    onClick={() => {
                      if (state.url.trim()) actions.onInspect();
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
              {state.pending && (
                <fieldset disabled={state.busy} className="space-y-3 rounded-md border p-4">
                  <legend className="px-1 text-sm font-medium">
                    {state.pending.kind === "series" ? "Serie aus Playlist" : "Film aus Video"}{" "}
                    zuordnen
                  </legend>
                  {state.identity && (
                    <output className="block text-sm text-muted-foreground">
                      {formatIdentityHint(state.identity)}
                    </output>
                  )}
                  {state.identity?.state === "ambiguous" &&
                    state.identity.candidates.map((candidate) => (
                      <Button
                        key={candidate.targetId}
                        variant="outline"
                        size="sm"
                        onClick={() =>
                          state.pending &&
                          actions.onChangePending(
                            changeYoutubeTarget(state.pending, candidate.targetId)
                          )
                        }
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
                      value={state.pending.name}
                      onChange={(event) =>
                        state.pending &&
                        actions.onChangePending({ ...state.pending, name: event.target.value })
                      }
                    />
                  </div>
                  <div>
                    <label htmlFor="yt-pending-target" className="block text-sm">
                      {state.pending.kind === "series" ? "TVDB-ID" : "TMDB-ID"}
                    </label>
                    <Input
                      id="yt-pending-target"
                      type="number"
                      min="1"
                      step="1"
                      value={state.pending.targetId || ""}
                      onChange={(event) =>
                        state.pending &&
                        actions.onChangePending(
                          changeYoutubeTarget(state.pending, Number(event.target.value))
                        )
                      }
                    />
                  </div>
                  <p className="break-all font-mono text-xs text-muted-foreground">
                    {state.pending.sourceId}
                  </p>
                  <div className="flex gap-2">
                    <Button onClick={actions.onAddMapping}>Zuordnung übernehmen</Button>
                    <Button
                      variant="outline"
                      onClick={() => {
                        actions.onChangePending(null);
                        state.sourceInput.current?.focus();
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
      {state.registry && state.snapshot && (
        <>
          <YoutubeChannelsCard
            registry={state.registry}
            snapshot={state.snapshot}
            busy={state.busy}
            onChangeRegistry={actions.onChangeRegistry}
            onError={actions.onError}
          />
          <YoutubeMappingsCard
            registry={state.registry}
            snapshot={state.snapshot}
            busy={state.busy}
            dirty={state.dirty}
            locked={state.locked}
            valid={state.valid}
            feedback={state.feedback}
            onUpdateMapping={actions.onUpdateMapping}
            onRemoveMapping={actions.onRemoveMapping}
            onOpenReport={(key) => actions.onOpenReport(key)}
            onSave={actions.onSave}
          />
          {state.reportKey && (
            <YoutubeMappingReport
              key={`${state.reportKey}/${state.snapshot.revision}`}
              mappingKey={state.reportKey}
              revision={state.snapshot.revision}
              onClose={() => actions.onOpenReport(null)}
            />
          )}
          <YoutubeInventoryCard
            snapshot={state.snapshot}
            busy={state.busy}
            dirty={state.dirty}
            locked={state.locked}
            enabled={state.enabled}
            coolingDown={state.coolingDown}
            inventory={state.inventory}
            page={state.page}
            maxEntriesPerSource={state.maxEntriesPerSource}
            onRefresh={actions.onRefresh}
            onCancel={actions.onCancelScan}
            onChangePage={actions.onChangePage}
          />
        </>
      )}
    </div>
  );
}

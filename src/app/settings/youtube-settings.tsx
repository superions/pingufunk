"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { SettingsResponseOrder } from "@/lib/settings-response-order";
import { ApiClientError, apiFetch } from "@/lib/api-client";
import type { PingufunkApiKeyStatus } from "@/contexts/settings-context";
import type { useSettingsForm } from "@/hooks/use-settings-form";
import { YoutubeMappingList } from "./youtube-mapping-list";
import { YoutubeOptionsCard } from "./youtube-options-card";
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

async function requestCatalogue<T = Record<string, unknown>>(body?: unknown): Promise<T> {
  try {
    return await apiFetch<T>(
      "/api/youtube/catalogue",
      body === undefined
        ? { timeoutMs: 10_000 }
        : { method: "POST", headers: { "X-Pingufunk-Catalogue": "1" }, body, timeoutMs: 35_000 }
    );
  } catch (err) {
    if (err instanceof ApiClientError) {
      const payload = err.payload as { error?: unknown } | null;
      throw new CatalogueRequestError(
        err.status,
        typeof payload?.error === "string" ? payload.error : "Katalogantwort unbestätigt."
      );
    }
    throw err;
  }
}

function ensureChannelInRegistry(
  registry: YoutubeRegistry,
  channelId: string,
  channelName: string
): { registry: YoutubeRegistry; existed: boolean } {
  const existed = registry.channels.some((channel) => channel.id === channelId);
  if (!existed && registry.channels.length >= 64) {
    throw new Error("Das Register ist auf 64 Kanäle begrenzt.");
  }
  return {
    existed,
    registry: existed
      ? registry
      : {
          ...registry,
          channels: [...registry.channels, { id: channelId, name: channelName, enabled: false }],
        },
  };
}

export function YoutubeSettings({
  form,
  secretStatuses,
}: {
  form?: ReturnType<typeof useSettingsForm>;
  secretStatuses?: Partial<Record<string, PingufunkApiKeyStatus>>;
} = {}) {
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
        setInventoryReload((prev) => prev + 1);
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
      if (order.current.isCurrent(token)) {
        setFeedback({
          error: true,
          message:
            "Katalog nicht bestätigt. Gespeicherten Stand neu laden; Eingaben bleiben erhalten.",
        });
      }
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
    void apiFetch<unknown>(`/api/youtube/catalogue?page=${page}`, { signal: controller.signal })
      .then((raw) => youtubePageSchema.parse(raw))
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
      const { registry: withChannel, existed } = ensureChannelInRegistry(
        registry,
        source.channelId,
        source.channelName
      );
      if (!existed) setRegistry(withChannel);
      if (source.kind === "channel") {
        if (existed)
          setFeedback({ error: false, message: "Dieser Kanal ist bereits im Register." });
        setUrl("");
        return;
      }
      const existing = withChannel.programMappings.find(
        (m) =>
          m.sourceId === source.sourceId &&
          m.kind === source.kind &&
          m.channelId === source.channelId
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
    const key = youtubeMappingKey(pending);
    const programMappings = registry.programMappings.some((m) => youtubeMappingKey(m) === key)
      ? registry.programMappings.map((m) => (youtubeMappingKey(m) === key ? pending : m))
      : [...registry.programMappings, pending];
    if (programMappings.length > 256) {
      setFeedback({
        error: true,
        message: "Das Register ist auf 256 Programmzuordnungen begrenzt.",
      });
      return;
    }
    const parsed = youtubeRegistrySchema.safeParse({ ...registry, programMappings });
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
    if (!registry) return;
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

  const maxEntriesPerSource = (() => {
    const raw = form?.getFieldValue("youtube.maxEntriesPerSource");
    const parsed = raw ? Number(raw) : 1000;
    return Number.isSafeInteger(parsed) && parsed >= 100 && parsed <= 5000 ? parsed : 1000;
  })();

  return (
    <div className="space-y-4">
      {form && <YoutubeOptionsCard form={form} secretStatuses={secretStatuses} />}
      <YoutubeMappingList
        state={{
          sourceInput,
          snapshot,
          registry,
          enabled,
          busy,
          locked,
          dirty,
          valid,
          coolingDown,
          feedback,
          url,
          pending,
          identity,
          reportKey,
          inventory,
          page,
          maxEntriesPerSource,
        }}
        actions={{
          onReload: () => void load(true),
          onSave: () => void save(),
          onToggleEnabled: setEnabled,
          onUrlChange: setUrl,
          onInspect: () => void inspect(),
          onChangePending: setPending,
          onAddMapping: addMapping,
          onChangeRegistry: setRegistry,
          onUpdateMapping: updateMapping,
          onRemoveMapping: (index) =>
            registry &&
            setRegistry({
              ...registry,
              programMappings: registry.programMappings.filter((_, i) => i !== index),
            }),
          onOpenReport: setReportKey,
          onError: (message) => setFeedback({ error: true, message }),
          onRefresh: () => void refresh(),
          onCancelScan: () =>
            void run(async () => {
              await requestCatalogue({ action: "cancel" });
              await load(false);
            }),
          onChangePage: setPage,
        }}
      />
    </div>
  );
}

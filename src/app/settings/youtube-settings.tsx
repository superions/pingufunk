"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { SettingsResponseOrder } from "@/lib/settings-response-order";
import { apiFetch } from "@/lib/api-client";
import type { PingufunkApiKeyStatus } from "@/contexts/settings-context";
import type { useSettingsForm } from "@/hooks/use-settings-form";
import { YoutubeMappingList } from "./youtube-mapping-list";
import { YoutubeOptionsCard } from "./youtube-options-card";
import {
  applyYoutubeMappingUpdate,
  CatalogueRequestError,
  ensureChannelInRegistry,
  parseMaxEntriesPerSource,
  requestYoutubeCatalogue,
  resolvePendingYoutubeMapping,
  upsertYoutubeMappingInRegistry,
} from "./youtube-settings-api";
import {
  confirmedYoutubeSave,
  youtubeSnapshotSchema,
  youtubeInspectionSchema,
  youtubePageSchema,
  youtubeRegistrySchema,
  type YoutubeSnapshot,
  type YoutubeRegistry,
  type YoutubeMapping,
  type YoutubeSave,
  type YoutubeIdentity,
} from "@/lib/youtube-catalogue";

export function YoutubeSettings({
  form,
  secretStatuses,
  onDirtyChange,
}: {
  form?: ReturnType<typeof useSettingsForm>;
  secretStatuses?: Partial<Record<string, PingufunkApiKeyStatus>>;
  onDirtyChange?: (dirty: boolean) => void;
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
      const value = youtubeSnapshotSchema.parse(await requestYoutubeCatalogue());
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
  useEffect(() => {
    onDirtyChange?.(dirty);
  }, [dirty, onDirtyChange]);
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
          const confirmed = confirmedYoutubeSave(
            await requestYoutubeCatalogue(submitted),
            submitted
          );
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
        await requestYoutubeCatalogue({ action: "inspect", url: url.trim() })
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
      setIdentity(source.identity ?? null);
      setPending(resolvePendingYoutubeMapping(withChannel, { ...source, kind: source.kind }));
    });

  const addMapping = () => {
    if (!registry || !pending) return;
    const result = upsertYoutubeMappingInRegistry(registry, pending);
    if (!result.ok) {
      setFeedback({ error: true, message: result.error });
      return;
    }
    setRegistry(result.registry);
    setPending(null);
    setIdentity(null);
    setUrl("");
    sourceInput.current?.focus();
    setFeedback({ error: false, message: "Zuordnung übernommen. Änderungen jetzt speichern." });
  };

  const updateMapping = (index: number, change: Partial<YoutubeMapping>) => {
    if (!registry) return;
    setRegistry(applyYoutubeMappingUpdate(registry, index, change));
  };

  const refresh = () =>
    run(async () => {
      if (!snapshot || dirty || locked) return;
      const result = await requestYoutubeCatalogue({
        action: "refresh",
        revision: snapshot.revision,
      });
      if (result.success !== true) throw new Error("Scanstart nicht bestätigt. Stand neu laden.");
      await load(false);
    });

  const maxEntriesPerSource = parseMaxEntriesPerSource(
    form?.getFieldValue("youtube.maxEntriesPerSource")
  );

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
              await requestYoutubeCatalogue({ action: "cancel" });
              await load(false);
            }),
          onChangePage: setPage,
        }}
      />
    </div>
  );
}

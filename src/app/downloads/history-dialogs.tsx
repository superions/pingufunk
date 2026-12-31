"use client";

import { ConfirmDialog } from "@/components/shared/confirm-dialog";

export type HistoryBulkClearMode = "completed" | "failed" | "all" | "selected";

interface HistoryDeleteDialogsProps {
  bulkMode: HistoryBulkClearMode | null;
  onCloseBulk: () => void;
  completedCount: number;
  failedCount: number;
  selectedCount: number;
  pendingDeleteItem: { nzo_id: string; name: string } | null;
  onCloseSingle: () => void;
  onConfirmBulk: (mode: HistoryBulkClearMode, delFiles: boolean) => void;
  onConfirmSingle: (id: string, delFiles: boolean) => void;
}

const BULK_FILES_OPTION = {
  label: "Dateien auf Datenträger mitlöschen",
  checkedHint:
    "Achtung: Zugehörige fertige Dateien im Download-Ordner werden mitentfernt (von anderen Jobs geteilte Dateien bleiben geschützt).",
  uncheckedHint: "Standardmäßig bleiben heruntergeladene Dateien auf dem Datenträger erhalten.",
};

/** Confirmation dialogs for single and bulk History deletion with opt-in disk file cleanup. */
export function HistoryDeleteDialogs({
  bulkMode,
  onCloseBulk,
  completedCount,
  failedCount,
  selectedCount,
  pendingDeleteItem,
  onCloseSingle,
  onConfirmBulk,
  onConfirmSingle,
}: HistoryDeleteDialogsProps) {
  const totalCount = completedCount + failedCount;
  const bulkMeta: Record<
    HistoryBulkClearMode,
    { title: string; description: string; confirm: string }
  > = {
    completed: {
      title: "Abgeschlossene Downloads leeren?",
      description: `Es werden alle abgeschlossenen Einträge (${completedCount}) aus der Download-History entfernt. Fehlgeschlagene Einträge und aktive Queue-Aufträge bleiben unberührt.`,
      confirm: "Abgeschlossene leeren",
    },
    failed: {
      title: "Fehlgeschlagene Downloads leeren?",
      description: `Es werden alle fehlgeschlagenen Einträge (${failedCount}) aus der Download-History entfernt.`,
      confirm: "Fehlgeschlagene leeren",
    },
    all: {
      title: "Gesamte Download-History leeren?",
      description: `Alle ${totalCount} Einträge (abgeschlossene und fehlgeschlagene) werden aus der Download-History entfernt. Aktive Queue-Aufträge bleiben unberührt.`,
      confirm: "Gesamte History leeren",
    },
    selected: {
      title: "Ausgewählte History-Einträge löschen?",
      description: `Es werden ${selectedCount} ausgewählte Einträge aus der Datenbank entfernt.`,
      confirm: "Auswahl löschen",
    },
  };

  return (
    <>
      {bulkMode && (
        <ConfirmDialog
          open={bulkMode !== null}
          onOpenChange={(open) => {
            if (!open) onCloseBulk();
          }}
          title={bulkMeta[bulkMode].title}
          description={bulkMeta[bulkMode].description}
          confirmLabel={bulkMeta[bulkMode].confirm}
          destructive
          checkboxOption={{ id: `history-bulk-del-files-${bulkMode}`, ...BULK_FILES_OPTION }}
          onConfirm={(delFiles) => {
            const mode = bulkMode;
            onCloseBulk();
            onConfirmBulk(mode, delFiles);
          }}
        />
      )}

      <ConfirmDialog
        open={pendingDeleteItem !== null}
        onOpenChange={(open) => {
          if (!open) onCloseSingle();
        }}
        title="Eintrag aus History löschen?"
        description={`Der History-Eintrag „${pendingDeleteItem?.name ?? ""}“ wird aus der Datenbank entfernt.`}
        confirmLabel="Eintrag löschen"
        destructive
        checkboxOption={{
          id: "delete-history-item-files",
          label: "Dateien auf Datenträger mitlöschen",
          checkedHint:
            "Achtung: Die zugehörige Datei im Download-Ordner wird unwiderruflich mitentfernt (von anderen Jobs geteilte Dateien bleiben geschützt).",
          uncheckedHint:
            "Standardmäßig bleiben heruntergeladene Dateien auf dem Datenträger erhalten.",
        }}
        onConfirm={(delFiles) => {
          if (!pendingDeleteItem) return;
          const targetId = pendingDeleteItem.nzo_id;
          onCloseSingle();
          onConfirmSingle(targetId, delFiles);
        }}
      />
    </>
  );
}

import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";

vi.mock("@/components/job-diagnosis", () => ({
  JobDiagnosis: ({ id }: { id: string }) => <div data-testid={`diag-${id}`}>Diagnose {id}</div>,
}));

import { HistorySection, type HistorySlot } from "./history-controls";

function makeSlot(overrides: Partial<HistorySlot> = {}): HistorySlot {
  return {
    nzo_id: "job-history-1",
    name: "Tatort.S2026E01.1080p.WEB-MEDiATHEK",
    status: "Completed",
    completed: 1_760_000_000,
    category: "sonarr",
    storage: "/downloads/sonarr/Tatort.mkv",
    bytes: 1_500_000_000,
    fail_message: "",
    ...overrides,
  };
}

describe("HistorySection delete dialogs, bulk actions, metadata columns & expandable diagnosis (P3.1 + R6.2)", () => {
  afterEach(() => {
    cleanup();
  });

  it("opens a confirmation dialog before deleting a single item and defaults delFiles to false", () => {
    const onDeleteItem = vi.fn();
    render(
      <HistorySection
        history={[makeSlot()]}
        completedCount={1}
        failedCount={0}
        writesEnabled={true}
        busyGlobal={false}
        pendingIds={new Set()}
        isLoading={false}
        isFresh={true}
        hasReadError={false}
        onRetryItem={vi.fn()}
        onDeleteItem={onDeleteItem}
        onRetryFailed={vi.fn()}
        onClearCompleted={vi.fn()}
      />
    );

    const deleteButton = screen.getByRole("button", {
      name: /Tatort\.S2026E01\.1080p\.WEB-MEDiATHEK löschen/i,
    });
    fireEvent.click(deleteButton);

    expect(onDeleteItem).not.toHaveBeenCalled();
    expect(screen.getByText("Eintrag aus History löschen?")).toBeTruthy();

    const checkbox = screen.getByLabelText(
      /Dateien auf Datenträger mitlöschen/i
    ) as HTMLInputElement;
    expect(checkbox.checked).toBe(false);

    fireEvent.click(screen.getByRole("button", { name: "Eintrag löschen" }));
    expect(onDeleteItem).toHaveBeenCalledTimes(1);
    expect(onDeleteItem).toHaveBeenCalledWith("job-history-1", false);
  });

  it("passes delFiles=true only when explicitly opted in via dialog checkbox", () => {
    const onDeleteItem = vi.fn();
    render(
      <HistorySection
        history={[makeSlot({ nzo_id: "job-history-2", name: "Polizeiruf.1080p" })]}
        completedCount={1}
        failedCount={0}
        writesEnabled={true}
        busyGlobal={false}
        pendingIds={new Set()}
        isLoading={false}
        isFresh={true}
        hasReadError={false}
        onRetryItem={vi.fn()}
        onDeleteItem={onDeleteItem}
        onRetryFailed={vi.fn()}
        onClearCompleted={vi.fn()}
      />
    );

    fireEvent.click(screen.getByRole("button", { name: /Polizeiruf\.1080p löschen/i }));
    const checkbox = screen.getByLabelText(
      /Dateien auf Datenträger mitlöschen/i
    ) as HTMLInputElement;
    fireEvent.click(checkbox);
    expect(checkbox.checked).toBe(true);

    fireEvent.click(screen.getByRole("button", { name: "Eintrag löschen" }));
    expect(onDeleteItem).toHaveBeenCalledWith("job-history-2", true);
  });

  it("renders category, storage, fail_message, retry aria-label, suppresses 01.01.1970 on completed=0, expands diagnosis on demand, and supports bulk clear actions", () => {
    const onClearFailed = vi.fn();
    const onClearAll = vi.fn();
    const onDeleteSelected = vi.fn();
    const onRetryItem = vi.fn();

    render(
      <HistorySection
        history={[
          makeSlot({
            nzo_id: "fail-1",
            name: "Broken.Episode.mkv",
            status: "Failed",
            completed: 0,
            category: "radarr",
            storage: "/downloads/radarr/Broken.mkv",
            bytes: 0,
            fail_message: "HTTP 404 Quelle nicht mehr verfügbar",
          }),
        ]}
        completedCount={2}
        failedCount={1}
        writesEnabled={true}
        busyGlobal={false}
        pendingIds={new Set()}
        isLoading={false}
        isFresh={true}
        hasReadError={false}
        selectedIds={new Set(["fail-1"])}
        onToggleSelect={vi.fn()}
        onToggleSelectAll={vi.fn()}
        onClearSelection={vi.fn()}
        onRetryItem={onRetryItem}
        onDeleteItem={vi.fn()}
        onDeleteSelected={onDeleteSelected}
        onRetryFailed={vi.fn()}
        onClearCompleted={vi.fn()}
        onClearFailed={onClearFailed}
        onClearAll={onClearAll}
      />
    );

    // Metadata columns & bug fixes
    expect(screen.getByText("radarr")).toBeTruthy();
    expect(screen.getByText("/downloads/radarr/Broken.mkv")).toBeTruthy();
    expect(screen.getByText("HTTP 404 Quelle nicht mehr verfügbar")).toBeTruthy();
    expect(screen.queryByText(/1970/)).toBeNull();

    // Retry button has accessible aria-label
    fireEvent.click(screen.getByRole("button", { name: "Erneut versuchen: Broken.Episode.mkv" }));
    expect(onRetryItem).toHaveBeenCalledWith("fail-1");

    // Diagnosis is collapsed by default and mounts only when toggled open
    expect(screen.queryByTestId("diag-fail-1")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Diagnose für Broken.Episode.mkv" }));
    expect(screen.getByTestId("diag-fail-1")).toBeTruthy();

    // Bulk clear failed & clear all
    fireEvent.click(screen.getByRole("button", { name: "Fehlgeschlagene leeren" }));
    fireEvent.click(screen.getAllByRole("button", { name: "Fehlgeschlagene leeren" }).at(-1)!);
    expect(onClearFailed).toHaveBeenCalledWith(false);

    fireEvent.click(screen.getByRole("button", { name: "Gesamte History leeren" }));
    fireEvent.click(screen.getAllByRole("button", { name: "Gesamte History leeren" }).at(-1)!);
    expect(onClearAll).toHaveBeenCalledWith(false);

    // Bulk selected delete bar
    fireEvent.click(screen.getByRole("button", { name: "Auswahl löschen" }));
    fireEvent.click(screen.getAllByRole("button", { name: "Auswahl löschen" }).at(-1)!);
    expect(onDeleteSelected).toHaveBeenCalledWith(["fail-1"], false);
  });
});

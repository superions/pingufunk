import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";

vi.mock("@/components/job-diagnosis", () => ({
  JobDiagnosis: () => null,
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

describe("HistorySection single-item delete confirmation dialog (P3.1)", () => {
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

    // Must NOT delete immediately without confirmation.
    expect(onDeleteItem).not.toHaveBeenCalled();
    expect(screen.getByText("Eintrag aus History löschen?")).toBeTruthy();

    const checkbox = screen.getByLabelText(
      /Dateien auf Datenträger mitlöschen/i
    ) as HTMLInputElement;
    expect(checkbox.checked).toBe(false);

    // Confirm without checking the box -> delFiles === false.
    fireEvent.click(screen.getByRole("button", { name: "Eintrag löschen" }));
    expect(onDeleteItem).toHaveBeenCalledTimes(1);
    expect(onDeleteItem).toHaveBeenCalledWith("job-history-1", false);
  });

  it("passes delFiles=true only when the user explicitly opts in via the dialog checkbox", () => {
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
});

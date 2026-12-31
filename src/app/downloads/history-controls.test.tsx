import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";

vi.mock("@/components/job-diagnosis", () => ({
  JobDiagnosis: () => null,
}));

import { HistorySection, type HistorySlot } from "./history-controls";
import { QueueTable, type UiQueueSlot } from "./queue-controls";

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

  it("provides accessible aria-label on failed history retry button and suppresses bogus 0:00:00 ETA on queued rows", () => {
    const onRetryItem = vi.fn();
    render(
      <div>
        <HistorySection
          history={[makeSlot({ nzo_id: "fail-1", name: "Fail.Show.mkv", status: "Failed" })]}
          completedCount={0}
          failedCount={1}
          writesEnabled={true}
          busyGlobal={false}
          pendingIds={new Set()}
          isLoading={false}
          isFresh={true}
          hasReadError={false}
          onRetryItem={onRetryItem}
          onDeleteItem={vi.fn()}
          onRetryFailed={vi.fn()}
          onClearCompleted={vi.fn()}
        />
        <QueueTable
          queue={
            [
              {
                nzo_id: "q-queued",
                filename: "Queued.Show.mkv",
                status: "Queued",
                percentage: "0",
                timeleft: "0:00:00",
                cat: "sonarr",
                mb: "1000.00",
                mbleft: "1000.00",
                speed: "",
              },
              {
                nzo_id: "q-active",
                filename: "Downloading.Show.mkv",
                status: "Downloading",
                percentage: "50",
                timeleft: "0:02:30",
                cat: "sonarr",
                mb: "1000.00",
                mbleft: "500.00",
                speed: "8.0 MB/s",
              },
            ] satisfies UiQueueSlot[]
          }
          categories={["sonarr"]}
          writesEnabled={true}
          pendingIds={new Set()}
          onPauseItem={vi.fn()}
          onResumeItem={vi.fn()}
          onChangePriority={vi.fn()}
          onChangeCategory={vi.fn()}
          onDeleteItem={vi.fn()}
        />
      </div>
    );

    const retryBtn = screen.getByRole("button", {
      name: "Download Fail.Show.mkv erneut versuchen",
    });
    fireEvent.click(retryBtn);
    expect(onRetryItem).toHaveBeenCalledWith("fail-1");

    expect(screen.queryByText("0:00:00")).toBeNull();
    expect(screen.getByText("8.0 MB/s")).toBeTruthy();
    expect(screen.getByText("0:02:30")).toBeTruthy();
  });
});

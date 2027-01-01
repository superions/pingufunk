import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";

vi.mock("@/components/job-diagnosis", () => ({
  JobDiagnosis: () => null,
}));

import { HistorySection, type HistorySlot } from "./history-controls";
import { QueueStatusHeader, QueueTable, type UiQueueSlot } from "./queue-controls";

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

  it("supports queue bulk selection, transport badges, speedlimit control, and failed/all history clearing without interactive elements inside <output>", () => {
    const onBulkPause = vi.fn();
    const onBulkDelete = vi.fn();
    const onClearFailed = vi.fn();
    const onClearAll = vi.fn();
    const onChangeSpeedLimit = vi.fn();

    const { container } = render(
      <div>
        <QueueStatusHeader
          summary={{
            status: "Paused",
            paused: true,
            speed: "0 B/s",
            speedlimit: "2048",
            mb: "500.00",
            mbleft: "250.00",
            diskspace1: "20.00",
            diskspacetotal1: "100.00",
            diskspace2: "80.00",
            diskspacetotal2: "200.00",
          }}
          writesEnabled={true}
          busyGlobal={false}
          sseConnected={true}
          onToggleGlobalPause={vi.fn()}
          onChangeSpeedLimit={onChangeSpeedLimit}
        />
        <QueueTable
          queue={[
            {
              nzo_id: "q-1",
              filename: "Film.HLS.mkv",
              status: "Downloading",
              percentage: "42",
              timeleft: "0:01:20",
              cat: "radarr",
              mb: "500.0",
              mbleft: "290.0",
              speed: "4.0 MB/s",
              transport: "hls",
            },
          ]}
          categories={["sonarr", "radarr"]}
          writesEnabled={true}
          pendingIds={new Set()}
          onPauseItem={vi.fn()}
          onResumeItem={vi.fn()}
          onChangePriority={vi.fn()}
          onChangeCategory={vi.fn()}
          onDeleteItem={vi.fn()}
          onBulkPause={onBulkPause}
          onBulkDelete={onBulkDelete}
        />
        <HistorySection
          history={[
            makeSlot({
              nzo_id: "h-fail",
              name: "Failed.Job.mkv",
              status: "Failed",
              category: "radarr",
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
          onRetryItem={vi.fn()}
          onDeleteItem={vi.fn()}
          onRetryFailed={vi.fn()}
          onClearCompleted={vi.fn()}
          onClearFailed={onClearFailed}
          onClearAll={onClearAll}
        />
      </div>
    );

    // No interactive buttons nested inside <output> (valid HTML).
    expect(container.querySelector("output button")).toBeNull();

    // Transport lane badge and progress bar rendered.
    expect(screen.getByText("HLS")).toBeTruthy();
    expect(
      (screen.getByRole("progressbar", { name: /Film\.HLS\.mkv/i }) as HTMLProgressElement).value
    ).toBe(42);

    // Speedlimit selector reflects 2048 KB/s and dispatches updates.
    const speedSelect = screen.getByLabelText(
      "Download-Geschwindigkeitslimit"
    ) as HTMLSelectElement;
    expect(speedSelect.value).toBe("2048");
    fireEvent.change(speedSelect, { target: { value: "5120" } });
    expect(onChangeSpeedLimit).toHaveBeenCalledWith(5120);

    // Bulk select + pause + confirmed bulk cancel.
    fireEvent.click(screen.getByLabelText(/Auftrag Film\.HLS\.mkv auswählen/i));
    fireEvent.click(screen.getByRole("button", { name: "Pausieren" }));
    expect(onBulkPause).toHaveBeenCalledWith(["q-1"]);

    fireEvent.click(screen.getByRole("button", { name: /Abbrechen \(1\)/i }));
    fireEvent.click(screen.getByRole("button", { name: /Alle abbrechen & entfernen/i }));
    expect(onBulkDelete).toHaveBeenCalledWith(["q-1"], true);

    // Clear failed & clear all history actions require dialog confirmation and default delFiles=false.
    fireEvent.click(screen.getByRole("button", { name: "Fehlgeschlagene leeren" }));
    fireEvent.click(screen.getAllByRole("button", { name: "Fehlgeschlagene leeren" }).pop()!);
    expect(onClearFailed).toHaveBeenCalledWith(false);

    fireEvent.click(screen.getByRole("button", { name: "Alle leeren" }));
    fireEvent.click(screen.getAllByRole("button", { name: "Alle leeren" }).pop()!);
    expect(onClearAll).toHaveBeenCalledWith(false);
  });
});

import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";

vi.mock("@/components/job-diagnosis", () => ({
  JobDiagnosis: ({ id }: { id: string }) => <div data-testid={`diag-${id}`}>Diagnose {id}</div>,
}));

import { QueueBulkActionBar } from "./bulk-action-bar";
import { LaneStatusStrip } from "./lane-status-strip";
import { QueueTable, type UiQueueSlot } from "./queue-controls";
import { QueueStatusHeader } from "./queue-status-header";

function makeQueueSlot(overrides: Partial<UiQueueSlot> = {}): UiQueueSlot {
  return {
    nzo_id: "q-1",
    filename: "Tatort.S2026E01.mkv",
    status: "Downloading",
    percentage: "42",
    timeleft: "0:03:12",
    cat: "sonarr",
    mb: "850.0",
    mbleft: "490.0",
    speed: "4.2 MB/s",
    priority: "Normal",
    priorityValue: 0,
    ...overrides,
  };
}

describe("Downloads Queue controls, header, lanes & bulk bar (R6.2)", () => {
  afterEach(() => {
    cleanup();
  });

  it("QueueStatusHeader shows Zielspeicher (diskspace2) + distinct Temp-Speicher (diskspace1), omits duplicate maintenance banner, and avoids button inside <output>", () => {
    const onToggleGlobalPause = vi.fn();
    const { container } = render(
      <QueueStatusHeader
        summary={{
          status: "Paused",
          paused: true,
          speed: "0 B/s",
          mb: "100.00",
          mbleft: "100.00",
          diskspace1: "25.00",
          diskspacetotal1: "50.00",
          diskspace2: "120.00",
          diskspacetotal2: "500.00",
        }}
        writesEnabled={false}
        busyGlobal={false}
        sseConnected={true}
        onToggleGlobalPause={onToggleGlobalPause}
      />
    );

    expect(screen.getByText("120.0 / 500.0 GB frei")).toBeTruthy();
    expect(screen.getByText("Temp-Speicher: 25.0 / 50.0 GB frei")).toBeTruthy();
    // Duplicate maintenance banner removed (owned globally by MaintenanceBanner)
    expect(screen.queryByText(/Wartungsmodus aktiv/i)).toBeNull();
    // No interactive button nested inside <output>
    expect(container.querySelectorAll("output button").length).toBe(0);
  });

  it("LaneStatusStrip displays MP4/HLS/YouTube lane utilization and applies preset and custom KB/s speed limits", () => {
    const onSetSpeedLimit = vi.fn();
    render(
      <LaneStatusStrip
        lanes={{
          mp4: { active: 3, limit: 4 },
          hls: { active: 1, limit: 1 },
          youtube: { active: 0, limit: 1 },
        }}
        speedlimit="0"
        writesEnabled={true}
        busyGlobal={false}
        onSetSpeedLimit={onSetSpeedLimit}
      />
    );

    expect(screen.getByText("MP4: 3/4")).toBeTruthy();
    expect(screen.getByText("HLS: 1/1")).toBeTruthy();
    expect(screen.getByText("YouTube: 0/1")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "2 MB/s" }));
    expect(onSetSpeedLimit).toHaveBeenCalledWith("2048");

    const customInput = screen.getByLabelText("Eigenes Bandbreitenlimit in KB/s");
    fireEvent.change(customInput, { target: { value: "3500" } });
    fireEvent.click(screen.getByRole("button", { name: "Setzen" }));
    expect(onSetSpeedLimit).toHaveBeenCalledWith("3500");
  });

  it("QueueTable allows pausing active Downloading jobs, reorders within same priority, hides 0:00:00 on queued rows, and toggles diagnosis row", () => {
    const onPauseItem = vi.fn();
    const onReorderItem = vi.fn();
    const slots: UiQueueSlot[] = [
      makeQueueSlot({
        nzo_id: "q-1",
        filename: "Active.Download.mkv",
        status: "Downloading",
        priorityValue: 0,
      }),
      makeQueueSlot({
        nzo_id: "q-2",
        filename: "Waiting.Download.mkv",
        status: "Queued",
        percentage: "0",
        timeleft: "0:00:00",
        mb: "0.0",
        speed: "",
        priorityValue: 0,
      }),
      makeQueueSlot({
        nzo_id: "q-3",
        filename: "Muxing.Download.mkv",
        status: "Extracting",
        percentage: "95",
        timeleft: "0:00:00",
        priorityValue: -1,
      }),
    ];

    render(
      <QueueTable
        queue={slots}
        categories={["sonarr", "radarr"]}
        writesEnabled={true}
        pendingIds={new Set()}
        selectedIds={new Set()}
        onToggleSelect={vi.fn()}
        onToggleSelectAll={vi.fn()}
        onPauseItem={onPauseItem}
        onResumeItem={vi.fn()}
        onChangePriority={vi.fn()}
        onChangeCategory={vi.fn()}
        onReorderItem={onReorderItem}
        onDeleteItem={vi.fn()}
      />
    );

    // Pause is enabled on active Downloading row (R3.4 parity)
    const activePause = screen.getByRole("button", {
      name: "Pausieren: Active.Download.mkv",
    }) as HTMLButtonElement;
    expect(activePause.disabled).toBe(false);
    fireEvent.click(activePause);
    expect(onPauseItem).toHaveBeenCalledWith("q-1");

    // Pause is disabled while converting/extracting
    const muxPause = screen.getByRole("button", {
      name: "Pausieren: Muxing.Download.mkv",
    }) as HTMLButtonElement;
    expect(muxPause.disabled).toBe(true);

    // Reorder within same priority (q-2 up -> q-1), disabled across priority boundary (q-2 down -> q-3)
    const upBtn = screen.getByRole("button", {
      name: "Nach oben: Waiting.Download.mkv",
    }) as HTMLButtonElement;
    const downBtn = screen.getByRole("button", {
      name: "Nach unten: Waiting.Download.mkv",
    }) as HTMLButtonElement;
    expect(upBtn.disabled).toBe(false);
    expect(downBtn.disabled).toBe(true);
    fireEvent.click(upBtn);
    expect(onReorderItem).toHaveBeenCalledWith("q-2", "q-1");

    // Bogus 0:00:00 ETA never shown
    expect(screen.queryByText("0:00:00")).toBeNull();

    // Expandable diagnosis mounts on toggle click
    expect(screen.queryByTestId("diag-q-1")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Diagnose für Active.Download.mkv" }));
    expect(screen.getByTestId("diag-q-1")).toBeTruthy();
  });

  it("QueueBulkActionBar dispatches bulk pause, resume, priority, category, and delete", () => {
    const onPause = vi.fn();
    const onResume = vi.fn();
    const onPriority = vi.fn();
    const onCategory = vi.fn();
    const onDelete = vi.fn();

    render(
      <QueueBulkActionBar
        selectedCount={2}
        categories={["sonarr", "radarr"]}
        disabled={false}
        onPauseSelected={onPause}
        onResumeSelected={onResume}
        onPrioritySelected={onPriority}
        onCategorySelected={onCategory}
        onDeleteSelected={onDelete}
        onClearSelection={vi.fn()}
      />
    );

    expect(screen.getByText("2 Aufträge ausgewählt")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Pausieren" }));
    fireEvent.click(screen.getByRole("button", { name: "Fortsetzen" }));
    fireEvent.change(screen.getByLabelText("Priorität für Auswahl setzen"), {
      target: { value: "2" },
    });
    fireEvent.change(screen.getByLabelText("Kategorie für Auswahl setzen"), {
      target: { value: "radarr" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Entfernen" }));

    expect(onPause).toHaveBeenCalledTimes(1);
    expect(onResume).toHaveBeenCalledTimes(1);
    expect(onPriority).toHaveBeenCalledWith(2);
    expect(onCategory).toHaveBeenCalledWith("radarr");
    expect(onDelete).toHaveBeenCalledTimes(1);
  });
});

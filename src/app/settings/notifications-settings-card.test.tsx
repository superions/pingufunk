import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { useSettingsForm } from "@/hooks/use-settings-form";
import { NotificationsSettingsCard } from "./notifications-settings-card";

vi.mock("@/contexts/live-events-context", () => ({
  useWritesEnabled: () => true,
}));

function makeFormStub(overrides: Record<string, string> = {}) {
  const values: Record<string, string> = {
    "notifications.format": "generic",
    "notifications.telegramChatId": "",
    "notifications.onDownloadCompleted": "false",
    "notifications.onDownloadFailed": "false",
    "notifications.onSyncFailed": "false",
    "notifications.onWorkerAlert": "false",
    "notifications.onDiskLow": "false",
    "notifications.onAuthLockout": "false",
    "notifications.onExpiringSoon": "false",
    "notifications.expiringDays": "3",
    "notifications.diskLowThresholdMiB": "2048",
    ...overrides,
  };
  const setFieldValue = vi.fn((key: string, value: string) => {
    values[key] = value;
  });
  const handleSave = vi.fn(async () => true);
  return {
    values,
    setFieldValue,
    handleSave,
    form: {
      getFieldValue: (key: string) => values[key] ?? "",
      setFieldValue,
      handleSave,
      handleResetKey: vi.fn(async () => true),
      canResetSetting: () => false,
      isSaving: false,
      hasUnsavedChanges: () => false,
      formError: () => false,
    } as unknown as ReturnType<typeof useSettingsForm>,
  };
}

describe("NotificationsSettingsCard operational alert toggles & disk threshold validation (R7.2)", () => {
  afterEach(() => {
    cleanup();
  });

  it("renders all 5 new opt-in operational alert controls and saves all notification keys together", () => {
    const stub = makeFormStub();
    render(<NotificationsSettingsCard form={stub.form} webhookStatus="present" />);

    fireEvent.click(screen.getByLabelText("Bei abgeschlossenem Download benachrichtigen"));
    fireEvent.click(
      screen.getByLabelText("Bei Worker-, Enrichment- oder YouTube-Störungen benachrichtigen")
    );
    fireEvent.click(screen.getByLabelText("Bei niedrigem freiem Speicherplatz warnen"));
    fireEvent.click(screen.getByLabelText("Bei Web-UI-Login-Sperren (HTTP 429) warnen"));

    expect(stub.setFieldValue).toHaveBeenCalledWith("notifications.onDownloadCompleted", "true");
    expect(stub.setFieldValue).toHaveBeenCalledWith("notifications.onWorkerAlert", "true");
    expect(stub.setFieldValue).toHaveBeenCalledWith("notifications.onDiskLow", "true");
    expect(stub.setFieldValue).toHaveBeenCalledWith("notifications.onAuthLockout", "true");

    fireEvent.click(screen.getByRole("button", { name: "Speichern" }));
    expect(stub.handleSave).toHaveBeenCalledWith(
      expect.arrayContaining([
        "notifications.onDownloadCompleted",
        "notifications.onWorkerAlert",
        "notifications.onDiskLow",
        "notifications.onAuthLockout",
        "notifications.diskLowThresholdMiB",
      ])
    );
  });

  it("sets aria-invalid and blocks saving when diskLowThresholdMiB is out of bounds", () => {
    const stub = makeFormStub({ "notifications.diskLowThresholdMiB": "64" });
    render(<NotificationsSettingsCard form={stub.form} webhookStatus="present" />);

    const thresholdInput = screen.getByRole("spinbutton", {
      name: /Speicherplatz-Warnschwelle/i,
    });
    expect(thresholdInput.getAttribute("aria-invalid")).toBe("true");
    expect(screen.getByRole("alert").textContent).toContain("256");
    expect((screen.getByRole("button", { name: "Speichern" }) as HTMLButtonElement).disabled).toBe(
      true
    );
  });
});

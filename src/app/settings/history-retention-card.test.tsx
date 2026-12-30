import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import type { useSettingsForm } from "@/hooks/use-settings-form";
import { HistoryRetentionCard } from "./history-retention-card";

function makeForm(overrides: Record<string, string> = {}) {
  const values: Record<string, string> = {
    "download.historyRetentionDays": "14",
    "download.failedRetentionDays": "3",
    "download.historyMaxEntries": "500",
    ...overrides,
  };
  const setFieldValue = vi.fn((key: string, val: string) => {
    values[key] = val;
  });
  const handleSave = vi.fn(async () => {});
  const form = {
    getFieldValue: (key: string) => values[key] ?? "",
    setFieldValue,
    handleSave,
    isSaving: false,
    formError: (keys: string[]) =>
      keys.some((k) => {
        const num = Number(values[k]);
        const max = k === "download.historyMaxEntries" ? 10000 : 365;
        return !Number.isInteger(num) || num < 0 || num > max;
      }),
  } as unknown as ReturnType<typeof useSettingsForm>;
  return { form, setFieldValue, handleSave };
}

describe("HistoryRetentionCard (R2.1b)", () => {
  it("renders all three DB history retention fields including failedRetentionDays and saves them together", () => {
    const { form, setFieldValue, handleSave } = makeForm();
    render(<HistoryRetentionCard form={form} />);

    const failedInput = screen.getByLabelText(
      /Fehlgeschlagene Jobs \(Tage, 0 = allgemein\)/
    ) as HTMLInputElement;
    expect(failedInput.value).toBe("3");

    fireEvent.change(failedInput, { target: { value: "7" } });
    expect(setFieldValue).toHaveBeenCalledWith("download.failedRetentionDays", "7");

    fireEvent.click(screen.getByRole("button", { name: /Speichern/ }));
    expect(handleSave).toHaveBeenCalledWith([
      "download.historyRetentionDays",
      "download.failedRetentionDays",
      "download.historyMaxEntries",
    ]);
  });

  it("shows validation alert and disables save when failedRetentionDays exceeds 365", () => {
    const { form } = makeForm({ "download.failedRetentionDays": "400" });
    render(<HistoryRetentionCard form={form} />);

    expect(screen.getByRole("alert").textContent).toContain("0 und 365");
    expect((screen.getByRole("button", { name: /Speichern/ }) as HTMLButtonElement).disabled).toBe(
      true
    );
  });
});

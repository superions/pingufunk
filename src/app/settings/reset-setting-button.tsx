"use client";

import { RotateCcw } from "lucide-react";
import { Button } from "@/components/ui/button";
import { useWritesEnabled } from "@/contexts/live-events-context";
import type { useSettingsForm } from "@/hooks/use-settings-form";
import { DEFAULT_PRODUCT_SETTINGS, type WritableSettingKey } from "@/lib/settings-schema";

interface ResetSettingButtonProps {
  form: ReturnType<typeof useSettingsForm>;
  settingKey: WritableSettingKey;
  label?: string;
}

/** Inline single-setting reset control invoking serialized `DELETE /api/settings?key=…`. */
export function ResetSettingButton({ form, settingKey, label }: ResetSettingButtonProps) {
  const writesEnabled = useWritesEnabled();
  const currentValue = form.getFieldValue(settingKey);
  const defaultValue = DEFAULT_PRODUCT_SETTINGS[settingKey];
  if (!form.canResetSetting || currentValue === defaultValue) return null;

  return (
    <Button
      type="button"
      size="xs"
      variant="ghost"
      disabled={!writesEnabled || form.isSaving}
      aria-label={
        label
          ? `${label} auf Standard (${defaultValue}) zurücksetzen`
          : `Auf Standard (${defaultValue}) zurücksetzen`
      }
      title={
        !writesEnabled
          ? "Im Wartungsmodus deaktiviert"
          : `Auf Standardwert (${defaultValue}) zurücksetzen`
      }
      onClick={() => void form.handleResetKey(settingKey)}
      className="h-6 px-2 text-[11px] text-muted-foreground hover:text-foreground"
    >
      <RotateCcw className="w-3 h-3" />
      Standard ({defaultValue})
    </Button>
  );
}

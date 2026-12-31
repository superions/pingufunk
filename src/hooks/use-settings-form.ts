"use client";

import { useMemo, useRef, useState } from "react";
import type { useSettings } from "@/contexts/settings-context";
import { normalizeSetting, type WritableSettingKey } from "@/lib/settings-schema";
import {
  DEFAULT_LANGUAGE_POLICY,
  LANGUAGE_POLICY_SETTING_KEY,
  readLanguagePolicy,
  serializeLanguagePolicy,
  type LanguagePolicy,
} from "@/lib/language-policy";

/** A confirmed card write clears only its unchanged submitted fields. */
function clearSubmittedFields(
  previous: Partial<Record<WritableSettingKey, string>>,
  submitted: Partial<Record<WritableSettingKey, string>>
): Partial<Record<WritableSettingKey, string>> {
  const remaining: Partial<Record<WritableSettingKey, string>> = { ...previous };
  for (const [key, value] of Object.entries(submitted) as Array<[WritableSettingKey, string]>) {
    if (remaining[key] === value) delete remaining[key];
  }
  return remaining;
}

/** Draft state only; server validation and confirmed persistence remain in SettingsContext. */
export function useSettingsForm({
  settings,
  updateSettings,
  resetSetting,
}: Pick<ReturnType<typeof useSettings>, "settings" | "updateSettings"> & {
  resetSetting?: ReturnType<typeof useSettings>["resetSetting"];
}) {
  const [isSaving, setIsSaving] = useState(false);
  const saving = useRef(false);
  const [saveFeedback, setSaveFeedback] = useState<{ error: boolean; message: string } | null>(
    null
  );
  // Local form state
  const [formState, setFormState] = useState<Partial<Record<WritableSettingKey, string>>>({});

  const getFieldValue = (key: WritableSettingKey): string => {
    return formState[key] ?? settings?.[key] ?? "";
  };

  const setFieldValue = (key: WritableSettingKey, value: string): void => {
    setFormState((prev) => ({ ...prev, [key]: value }));
  };

  const dirtyKeys = useMemo(
    () =>
      (Object.keys(formState) as WritableSettingKey[]).filter(
        (key) => formState[key] !== undefined && formState[key] !== (settings?.[key] ?? "")
      ),
    [formState, settings]
  );

  const hasUnsavedChanges = (keys?: readonly WritableSettingKey[]): boolean => {
    if (!keys) return dirtyKeys.length > 0;
    return keys.some(
      (key) => formState[key] !== undefined && formState[key] !== (settings?.[key] ?? "")
    );
  };

  const resetDraft = (keys?: readonly WritableSettingKey[]): void => {
    if (!keys) {
      setFormState({});
      setSaveFeedback(null);
      return;
    }
    setFormState((prev) => {
      const next = { ...prev };
      for (const key of keys) delete next[key];
      return next;
    });
  };

  const dismissSaveFeedback = (): void => {
    setSaveFeedback(null);
  };

  const formError = (keys: readonly WritableSettingKey[]) =>
    keys.some((key) => normalizeSetting(key, getFieldValue(key)) === null);

  const integrationFormError = (app: "sonarr" | "radarr") => {
    const urlKey: WritableSettingKey =
      app === "sonarr" ? "integration.sonarr.url" : "integration.radarr.url";
    const enabledKey: WritableSettingKey =
      app === "sonarr" ? "integration.sonarr.enabled" : "integration.radarr.enabled";
    const extraKeys: WritableSettingKey[] =
      app === "sonarr"
        ? [
            "integration.sonarr.windowDays",
            "integration.sonarr.inventoryMaxMiB",
            "integration.sonarr.tagFilter",
            "inventory.includeCutoffUnmet",
          ]
        : [
            "integration.radarr.inventoryMaxMiB",
            "integration.radarr.tagFilter",
            "inventory.includeCutoffUnmet",
          ];
    if (formError([enabledKey, urlKey, ...extraKeys]))
      return "Ungültige Eingabe: Grenzen und HTTP(S)-URL ohne Zugangsdaten, Query oder Fragment prüfen.";
    if (getFieldValue(enabledKey) === "true" && !getFieldValue(urlKey).trim())
      return "Zum Aktivieren eine Basis-URL eingeben.";
    return null;
  };
  const sonarrFormError = integrationFormError("sonarr");
  const radarrFormError = integrationFormError("radarr");

  const getLanguagePolicy = () =>
    readLanguagePolicy(getFieldValue(LANGUAGE_POLICY_SETTING_KEY) || DEFAULT_LANGUAGE_POLICY);

  const setLanguagePreference = (key: Exclude<keyof LanguagePolicy, "version">, value: boolean) => {
    const current = getLanguagePolicy();
    setFieldValue(
      LANGUAGE_POLICY_SETTING_KEY,
      serializeLanguagePolicy({ ...current, [key]: value })
    );
  };

  const handleSave = async (keys: readonly WritableSettingKey[]): Promise<boolean> => {
    // Keep the focused button mounted/enabled while rejecting repeated activation.
    // State alone is too late for two activations in the same render turn.
    if (saving.current) return false;
    saving.current = true;
    setIsSaving(true);
    setSaveFeedback(null);
    try {
      const updates: Partial<Record<WritableSettingKey, string>> = {};
      for (const key of keys) {
        const value = formState[key];
        if (value !== undefined) {
          updates[key] = value;
        }
      }
      if (Object.keys(updates).length > 0) {
        await updateSettings(updates);
        // Saving one card must not discard unsaved changes in another card.
        setFormState((previous) => clearSubmittedFields(previous, updates));
      }
      setSaveFeedback({
        error: false,
        message: Object.keys(updates).length
          ? "Einstellungen gespeichert."
          : "Keine Änderungen zum Speichern.",
      });
      return true;
    } catch (err) {
      const rawMessage = err instanceof Error ? err.message.trim() : "";
      let message: string;
      if (!rawMessage) {
        message =
          "Speichern nicht bestätigt. Gespeicherten Stand neu laden, bevor du erneut speicherst. Eingaben bleiben zur Korrektur erhalten.";
      } else if (rawMessage.includes("Speichern nicht bestätigt")) {
        message = `${rawMessage.replace(/\.$/, "")}. Eingaben bleiben zur Korrektur erhalten.`;
      } else {
        message = `Speichern nicht bestätigt: ${rawMessage}. Eingaben bleiben zur Korrektur erhalten.`;
      }
      setSaveFeedback({
        error: true,
        message,
      });
      return false;
    } finally {
      saving.current = false;
      setIsSaving(false);
    }
  };

  const handleSaveAll = async (): Promise<boolean> => {
    if (dirtyKeys.length === 0) return true;
    if (formError(dirtyKeys)) {
      setSaveFeedback({
        error: true,
        message:
          "Mindestens eine geänderte Einstellung ist ungültig. Bitte markierte Felder vor dem Speichern korrigieren.",
      });
      return false;
    }
    return handleSave(dirtyKeys);
  };

  const handleResetKey = async (key: WritableSettingKey): Promise<boolean> => {
    if (!resetSetting || saving.current) return false;
    saving.current = true;
    setIsSaving(true);
    setSaveFeedback(null);
    try {
      await resetSetting(key);
      setFormState((prev) => {
        if (!(key in prev)) return prev;
        const next = { ...prev };
        delete next[key];
        return next;
      });
      setSaveFeedback({
        error: false,
        message: "Einstellung auf Standardwert zurückgesetzt.",
      });
      return true;
    } catch (err) {
      const rawMessage = err instanceof Error ? err.message.trim() : "";
      setSaveFeedback({
        error: true,
        message: rawMessage || "Zurücksetzen nicht bestätigt.",
      });
      return false;
    } finally {
      saving.current = false;
      setIsSaving(false);
    }
  };

  return {
    formState,
    dirtyKeys,
    getFieldValue,
    setFieldValue,
    hasUnsavedChanges,
    resetDraft,
    formError,
    sonarrFormError,
    radarrFormError,
    getLanguagePolicy,
    setLanguagePreference,
    handleSave,
    handleSaveAll,
    handleResetKey,
    canResetSetting: Boolean(resetSetting),
    isSaving,
    saveFeedback,
    dismissSaveFeedback,
  };
}

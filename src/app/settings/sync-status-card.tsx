"use client";

import { useCallback, useEffect, useState } from "react";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Badge } from "@/components/ui/badge";
import { RefreshCw, Save } from "lucide-react";
import { normalizeSetting, type WritableSettingKey } from "@/lib/settings-schema";
import type { useSettingsForm } from "@/hooks/use-settings-form";
import { ApiClientError, apiFetch } from "@/lib/api-client";

export interface SyncStatusTile {
  title: string;
  badgeText: string;
  badgeVariant: "default" | "secondary" | "destructive";
  lines: string[];
}

interface SyncStatusCardProps<TStatus> {
  form: ReturnType<typeof useSettingsForm>;
  title: string;
  description: string;
  endpoint: string;
  postBody?: Record<string, unknown>;
  extractPostStatus?: (payload: unknown) => TStatus | null;
  fallbackError: string;
  renderTiles: (status: TStatus, syncing: boolean) => SyncStatusTile[];
  settingKey: WritableSettingKey;
  defaultInputValue?: string;
  inputId: string;
  inputLabel: string;
  inputMin: number;
  inputMax: number;
  inputHelp: string;
  saveLabel: string;
  syncLabel: string;
  secondarySync?: {
    label: string;
    postBody: Record<string, unknown>;
  };
}

export function SyncStatusCard<TStatus>({
  form,
  title,
  description,
  endpoint,
  postBody,
  extractPostStatus,
  fallbackError,
  renderTiles,
  settingKey,
  defaultInputValue,
  inputId,
  inputLabel,
  inputMin,
  inputMax,
  inputHelp,
  saveLabel,
  syncLabel,
  secondarySync,
}: SyncStatusCardProps<TStatus>) {
  const { getFieldValue, setFieldValue, handleSave, isSaving } = form;
  const [status, setStatus] = useState<TStatus | null>(null);
  const [syncing, setSyncing] = useState(false);
  const [syncError, setSyncError] = useState<string | null>(null);

  const loadStatus = useCallback(async () => {
    try {
      setStatus(await apiFetch<TStatus>(endpoint));
    } catch {
      /* Status refresh is optional on transient network error. */
    }
  }, [endpoint]);

  useEffect(() => {
    void loadStatus();
  }, [loadStatus]);

  const triggerSync = async (overrideBody?: Record<string, unknown>) => {
    setSyncing(true);
    setSyncError(null);
    const bodyToSend = overrideBody ?? postBody;
    try {
      const response = await apiFetch<unknown>(endpoint, {
        method: "POST",
        ...(bodyToSend ? { body: bodyToSend } : {}),
      });
      const next = extractPostStatus ? extractPostStatus(response) : (response as TStatus);
      if (next) setStatus(next);
    } catch (error) {
      if (extractPostStatus && error instanceof ApiClientError && error.payload) {
        const next = extractPostStatus(error.payload);
        if (next) setStatus(next);
      }
      setSyncError(error instanceof Error && error.message ? error.message : fallbackError);
    } finally {
      setSyncing(false);
    }
  };

  const rawValue = getFieldValue(settingKey);
  const inputValue =
    form.formState[settingKey] === undefined && rawValue === "" && defaultInputValue !== undefined
      ? defaultInputValue
      : rawValue;
  const inputInvalid = normalizeSetting(settingKey, inputValue) === null;

  return (
    <Card>
      <CardHeader>
        <CardTitle>{title}</CardTitle>
        <CardDescription>{description}</CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        {status && (
          <div className="grid grid-cols-1 md:grid-cols-2 gap-3 text-sm">
            {renderTiles(status, syncing).map((tile) => (
              <div key={tile.title} className="rounded-md border p-3 space-y-1">
                <div className="flex items-center justify-between">
                  <span className="font-medium">{tile.title}</span>
                  <Badge variant={tile.badgeVariant}>{tile.badgeText}</Badge>
                </div>
                {tile.lines.map((line, index) => (
                  <p key={`${tile.title}-${index}`} className="text-xs text-muted-foreground">
                    {line}
                  </p>
                ))}
              </div>
            ))}
          </div>
        )}
        <div>
          <label htmlFor={inputId} className="text-sm font-medium">
            {inputLabel}
          </label>
          <Input
            id={inputId}
            type="number"
            min={inputMin}
            max={inputMax}
            step="1"
            value={inputValue}
            aria-invalid={inputInvalid}
            onChange={(event) => setFieldValue(settingKey, event.target.value)}
            className="mt-1"
          />
          <p className="text-xs text-muted-foreground mt-1">{inputHelp}</p>
        </div>
        <div className="flex flex-wrap gap-2">
          <Button
            onClick={() => void handleSave([settingKey])}
            disabled={inputInvalid}
            aria-disabled={isSaving}
            aria-busy={isSaving}
          >
            <Save className="w-4 h-4 mr-2" />
            {saveLabel}
          </Button>
          <Button
            variant="outline"
            onClick={() => void triggerSync()}
            disabled={syncing}
            aria-busy={syncing}
          >
            <RefreshCw className={`w-4 h-4 mr-2 ${syncing ? "animate-spin" : ""}`} />
            {syncLabel}
          </Button>
          {secondarySync && (
            <Button
              variant="outline"
              onClick={() => void triggerSync(secondarySync.postBody)}
              disabled={syncing}
              aria-busy={syncing}
            >
              <RefreshCw className={`w-4 h-4 mr-2 ${syncing ? "animate-spin" : ""}`} />
              {secondarySync.label}
            </Button>
          )}
        </div>
        {syncError && (
          <p role="alert" className="text-sm text-destructive">
            {syncError}
          </p>
        )}
      </CardContent>
    </Card>
  );
}

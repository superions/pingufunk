"use client";

import { useLocale } from "@/contexts/locale-context";
import type { useSettingsForm } from "@/hooks/use-settings-form";

interface MediaProcessingTogglesProps {
  form: ReturnType<typeof useSettingsForm>;
}

/** Checkbox toggles for MKV remuxing, subtitle embedding, audio tracks, cover art and NFO sidecars. */
export function MediaProcessingToggles({ form }: MediaProcessingTogglesProps) {
  const { t } = useLocale();
  const { getFieldValue, setFieldValue } = form;

  return (
    <>
      <label
        htmlFor="download-convert-to-mkv"
        aria-label={t("settings.general.mkvTitle")}
        className="flex items-center justify-between gap-4 rounded-md border border-input p-3 cursor-pointer"
      >
        <span>
          <span className="block text-sm font-medium">{t("settings.general.mkvTitle")}</span>
          <span className="block text-xs text-muted-foreground mt-1">
            {t("settings.general.mkvDesc")}
          </span>
        </span>
        <input
          id="download-convert-to-mkv"
          type="checkbox"
          checked={getFieldValue("download.convertToMkv") !== "false"}
          onChange={(e) => setFieldValue("download.convertToMkv", String(e.target.checked))}
          className="h-4 w-4 shrink-0 accent-primary"
        />
      </label>
      <label
        htmlFor="download-include-subtitles"
        aria-label={t("settings.general.subsTitle")}
        className="flex items-center justify-between gap-4 rounded-md border border-input p-3 cursor-pointer"
      >
        <span>
          <span className="block text-sm font-medium">{t("settings.general.subsTitle")}</span>
          <span className="block text-xs text-muted-foreground mt-1">
            {t("settings.general.subsDesc")}
          </span>
        </span>
        <input
          id="download-include-subtitles"
          type="checkbox"
          checked={getFieldValue("download.includeSubtitles") !== "false"}
          onChange={(e) => setFieldValue("download.includeSubtitles", String(e.target.checked))}
          className="h-4 w-4 shrink-0 accent-primary"
        />
      </label>
      <label
        htmlFor="download-include-original-audio"
        aria-label={t("settings.general.origAudioTitle")}
        className="flex items-center justify-between gap-4 rounded-md border border-input p-3 cursor-pointer"
      >
        <span>
          <span className="block text-sm font-medium">{t("settings.general.origAudioTitle")}</span>
          <span className="block text-xs text-muted-foreground mt-1">
            {t("settings.general.origAudioDesc")}
          </span>
        </span>
        <input
          id="download-include-original-audio"
          type="checkbox"
          checked={getFieldValue("download.includeOriginalAudio") === "true"}
          onChange={(e) => setFieldValue("download.includeOriginalAudio", String(e.target.checked))}
          className="h-4 w-4 shrink-0 accent-primary"
        />
      </label>
      <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
        <label
          htmlFor="download-prefer-surround-audio"
          aria-label={t("settings.general.surroundTitle")}
          className="flex items-center justify-between gap-4 rounded-md border border-input p-3 cursor-pointer"
        >
          <span>
            <span className="block text-sm font-medium">{t("settings.general.surroundTitle")}</span>
            <span className="block text-xs text-muted-foreground mt-1">
              {t("settings.general.surroundDesc")}
            </span>
          </span>
          <input
            id="download-prefer-surround-audio"
            type="checkbox"
            checked={getFieldValue("download.preferSurroundAudio") === "true"}
            onChange={(e) =>
              setFieldValue("download.preferSurroundAudio", String(e.target.checked))
            }
            className="h-4 w-4 shrink-0 accent-primary"
          />
        </label>
        <label
          htmlFor="download-include-additional-audio-tracks"
          aria-label={t("settings.general.addAudioTitle")}
          className="flex items-center justify-between gap-4 rounded-md border border-input p-3 cursor-pointer"
        >
          <span>
            <span className="block text-sm font-medium">{t("settings.general.addAudioTitle")}</span>
            <span className="block text-xs text-muted-foreground mt-1">
              {t("settings.general.addAudioDesc")}
            </span>
          </span>
          <input
            id="download-include-additional-audio-tracks"
            type="checkbox"
            checked={getFieldValue("download.includeAdditionalAudioTracks") === "true"}
            onChange={(e) =>
              setFieldValue("download.includeAdditionalAudioTracks", String(e.target.checked))
            }
            className="h-4 w-4 shrink-0 accent-primary"
          />
        </label>
      </div>
      <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
        <label
          htmlFor="download-embed-cover-art"
          aria-label={t("settings.general.coverTitle")}
          className="flex items-center justify-between gap-4 rounded-md border border-input p-3 cursor-pointer"
        >
          <span>
            <span className="block text-sm font-medium">{t("settings.general.coverTitle")}</span>
            <span className="block text-xs text-muted-foreground mt-1">
              {t("settings.general.coverDesc")}
            </span>
          </span>
          <input
            id="download-embed-cover-art"
            type="checkbox"
            checked={getFieldValue("download.embedCoverArt") === "true"}
            onChange={(e) => setFieldValue("download.embedCoverArt", String(e.target.checked))}
            className="h-4 w-4 shrink-0 accent-primary"
          />
        </label>
        <label
          htmlFor="download-write-nfo"
          aria-label={t("settings.general.nfoTitle")}
          className="flex items-center justify-between gap-4 rounded-md border border-input p-3 cursor-pointer"
        >
          <span>
            <span className="block text-sm font-medium">{t("settings.general.nfoTitle")}</span>
            <span className="block text-xs text-muted-foreground mt-1">
              {t("settings.general.nfoDesc")}
            </span>
          </span>
          <input
            id="download-write-nfo"
            type="checkbox"
            checked={getFieldValue("download.writeNfo") === "true"}
            onChange={(e) => setFieldValue("download.writeNfo", String(e.target.checked))}
            className="h-4 w-4 shrink-0 accent-primary"
          />
        </label>
      </div>
    </>
  );
}

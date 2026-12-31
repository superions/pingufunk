"use client";

import type { useSettingsForm } from "@/hooks/use-settings-form";

interface MediaProcessingTogglesProps {
  form: ReturnType<typeof useSettingsForm>;
}

/** Checkbox toggles for MKV remuxing, subtitle embedding, audio tracks, cover art and NFO sidecars. */
export function MediaProcessingToggles({ form }: MediaProcessingTogglesProps) {
  const { getFieldValue, setFieldValue } = form;

  return (
    <>
      <label
        htmlFor="download-convert-to-mkv"
        aria-label="MP4 in MKV konvertieren"
        className="flex items-center justify-between gap-4 rounded-md border border-input p-3 cursor-pointer"
      >
        <span>
          <span className="block text-sm font-medium">MP4 in MKV konvertieren</span>
          <span className="block text-xs text-muted-foreground mt-1">
            Deaktivieren, wenn ein externes Tool wie Tdarr die Medienverarbeitung übernimmt.
            Heruntergeladene MP4-Dateien bleiben dann unverändert.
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
        aria-label="Untertitel herunterladen und einbetten"
        className="flex items-center justify-between gap-4 rounded-md border border-input p-3 cursor-pointer"
      >
        <span>
          <span className="block text-sm font-medium">Untertitel herunterladen und einbetten</span>
          <span className="block text-xs text-muted-foreground mt-1">
            Lädt verfügbare Mediathek-Untertitel (TTML/VTT → SRT) herunter und muxt sie verlustfrei
            in MKV bzw. legt sie bei MP4 als Sidecar-<code>.srt</code> ab.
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
        aria-label="Originalton als zweite Tonspur beibehalten"
        className="flex items-center justify-between gap-4 rounded-md border border-input p-3 cursor-pointer"
      >
        <span>
          <span className="block text-sm font-medium">
            Originalton als zweite Tonspur beibehalten
          </span>
          <span className="block text-xs text-muted-foreground mt-1">
            ARD (MP4→MKV), ARTE &amp; ZDF/3sat (HLS→MKV): behält neben Deutsch (Standard) eine
            verifizierte Originaltonspur bei — niemals Audiodeskription.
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
          aria-label="5.1-Surround-Tonspuren bevorzugen"
          className="flex items-center justify-between gap-4 rounded-md border border-input p-3 cursor-pointer"
        >
          <span>
            <span className="block text-sm font-medium">5.1-Surround bevorzugen</span>
            <span className="block text-xs text-muted-foreground mt-1">
              Wählt bei HLS-Manifesten mit <code>CHANNELS=&quot;6&quot;</code> (DD5.1 / DDP5.1)
              bevorzugt Mehrkanalton statt Stereo.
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
          aria-label="Weitere Zusatz-Tonspuren (AD / Klare Sprache) im MKV muxen"
          className="flex items-center justify-between gap-4 rounded-md border border-input p-3 cursor-pointer"
        >
          <span>
            <span className="block text-sm font-medium">Zusatz-Tonspuren (AD / KS) muxen</span>
            <span className="block text-xs text-muted-foreground mt-1">
              Muxt optionale Zusatzspuren (z. B. Audiodeskription mit <code>visual_impaired</code>
              -Disposition, Klare Sprache) in einem FFmpeg-Pass.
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
          aria-label="Cover-Art in MKV einbetten"
          className="flex items-center justify-between gap-4 rounded-md border border-input p-3 cursor-pointer"
        >
          <span>
            <span className="block text-sm font-medium">Cover-Art einbetten</span>
            <span className="block text-xs text-muted-foreground mt-1">
              Lädt verfügbare Sender-/YouTube-Vorschaubilder SSRF-geprüft (max. 5 MiB) und bettet
              sie als MKV-Anhang ein.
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
          aria-label="Kodi-/Jellyfin-/Plex-NFO-Sidecar schreiben"
          className="flex items-center justify-between gap-4 rounded-md border border-input p-3 cursor-pointer"
        >
          <span>
            <span className="block text-sm font-medium">
              Sidecar-<code>.nfo</code> schreiben
            </span>
            <span className="block text-xs text-muted-foreground mt-1">
              Erzeugt eine Kodi-/Jellyfin-/Plex-kompatible <code>.nfo</code>-Metadatendatei und
              verschiebt sie atomar neben die Videodatei.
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

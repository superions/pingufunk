# Konfigurationsreferenz

Pingufunk trennt Konfiguration strikt in drei Ebenen:

1. **Umgebungsvariablen** (Infrastruktur, Pfade, Logging, Schreibschalter) —
   zentral deklariert in `src/lib/env.ts` (`RUNTIME_ENV_SPEC`).
2. **Serverseitige Secrets** (19 Secret-Paare, bevorzugt über `*_FILE`) —
   niemals in der Datenbank im Klartext an die UI ausgeliefert, automatisch
   redaktiert.
3. **Produkteinstellungen in der Datenbank** (63 validierte Keys in
   `src/lib/settings-schema.ts`) — pflegbar über `/settings` sowie exportier-
   und importierbar über das geheimnisfreie Backup (`GET /api/settings/export`).

---

## 1. Umgebungsvariablen (`RUNTIME_ENV_SPEC` & Container)

### Kernbetrieb & Container

| Variable                   | Standard           | Beschreibung                                                                                                                                         |
| -------------------------- | ------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| `TZ`                       | `UTC`              | Zeitzone für Zeitfenster (`download.schedule.*`) und Log-Zeitstempel (empfohlen: `Europe/Berlin`)                                                    |
| `PUID` / `PGID`            | `1001`             | Benutzer- und Gruppen-ID im Container (`entrypoint.sh`; Compose-Vorlage setzt `1000`)                                                                |
| `PORT`                     | `6767`             | HTTP-Port des Standalone-Servers im Container (`3000` im lokalen `dev`-Modus)                                                                        |
| `PINGUFUNK_PUBLIC_URL`     | Request-Origin     | Öffentliche Basis-URL für Newznab-Links, CSRF und `addurl`. Keine Zugangsdaten/Query/Fragment. Siehe Hinweis in [reverse-proxy.md](reverse-proxy.md) |
| `PINGUFUNK_WRITES_ENABLED` | SQLite `1`, PG `0` | Expliziter Schreibschalter (`0` = strikter Lesemodus / Wartung, `1` = Schreib- und Worker-Betrieb)                                                   |
| `PINGUFUNK_BOOT_QUEUE`     | automatisch        | Wird von `entrypoint.sh` / `application-entrypoint.mjs` bei `WRITES_ENABLED=1` gesetzt; startet Worker                                               |

### Datenbank

| Variable                          | Standard                        | Beschreibung                                                                            |
| --------------------------------- | ------------------------------- | --------------------------------------------------------------------------------------- |
| `DATABASE_URL`                    | `file:./data/rundfunkarr.db`    | Verbindungs-URL (`file:` für SQLite relativ zu `prisma/`, `postgresql://` für PG)       |
| `DATABASE_URL_FILE`               | ungesetzt                       | Absoluter Pfad zu regulärer, nicht-symbolischer Secret-Datei (Alternative zu Env-Var)   |
| `DATABASE_PROVIDER`               | aus URL abgeleitet              | Optionale strikte Zusicherung (`sqlite` oder `postgresql`); Widerspruch bricht Start ab |
| `PINGUFUNK_AUTO_MIGRATE`          | `0`                             | Opt-in (`1`/`true`) für automatische append-only Migration beim Containerstart          |
| `PINGUFUNK_CATALOGUE_SQLITE_PATH` | `<sqlite-dir>/catalogue.sqlite` | Alternativer Pfad für die separate SQLite-Filmlisten-Datenbank                          |

### Downloads, Medienwerkzeuge & Worker-Lease

| Variable                              | Standard                                         | Beschreibung                                                                                                                                             |
| ------------------------------------- | ------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `DOWNLOAD_FOLDER_PATH`                | `<cwd>/downloads` (`/downloads` in Compose)      | Dreistufige Auflösung: DB `download.path` → Env `DOWNLOAD_FOLDER_PATH` → `<cwd>/downloads` (`/app/downloads` im Image)                                   |
| `DOWNLOAD_TEMP_PATH`                  | `<DOWNLOAD_FOLDER_PATH>/incomplete`              | Temporäres Staging-Verzeichnis für laufende Transfers                                                                                                    |
| `DOWNLOAD_FOLDER_PATH_MAPPING`        | ungesetzt                                        | Optionaler Pfad-Präfix, den SABnzbd-History als `storage` an Sonarr/Radarr meldet                                                                        |
| `PINGUFUNK_FFMPEG_PATH`               | `./ffmpeg/ffmpeg` (`/usr/bin/ffmpeg` im Image)   | Expliziter Pfad zur FFmpeg-Binary (kein automatischer `$PATH`-Scan)                                                                                      |
| `PINGUFUNK_FFPROBE_PATH`              | `./ffmpeg/ffprobe` (`/usr/bin/ffprobe` im Image) | Expliziter Pfad zur FFprobe-Binary                                                                                                                       |
| `PINGUFUNK_YTDLP_PATH`                | `./ytdlp/yt-dlp` (`/app/ytdlp/yt-dlp` im Image)  | Optionaler serverseitiger Pfad zu einer eigenen `yt-dlp`-Binary (leer = Standardpfad / Bare-Metal-Auto-Install)                                          |
| `PINGUFUNK_YOUTUBE_COOKIES_FILE`      | ungesetzt                                        | Optionaler Pfad (nur Dateipfad, kein `*_FILE_FILE`) zu einer regulären, nicht-symbolischen Netscape-`cookies.txt` für YouTube (`O_RDONLY \| O_NOFOLLOW`) |
| `PINGUFUNK_WORKER_LEASE_TTL_MS`       | `30000`                                          | Gültigkeitsdauer des exklusiven DB-Worker-Leases in Millisekunden (nur für Test-/Rehearsal-Overrides vorgesehen)                                         |
| `PINGUFUNK_WORKER_LEASE_MARGIN_MS`    | `5000`                                           | Sicherheitsabstand vor Lease-Ablauf in Millisekunden (nur für Test-/Rehearsal-Overrides vorgesehen)                                                      |
| `PINGUFUNK_WORKER_LEASE_HEARTBEAT_MS` | `5000`                                           | Erneuerungsintervall des Worker-Heartbeats in Millisekunden (nur für Test-/Rehearsal-Overrides vorgesehen)                                               |

> **Dreistufiger `DOWNLOAD_FOLDER_PATH`-Vertrag:** Sowohl `entrypoint.sh`
> (`scripts/download-directories.mjs`) beim Containerstart als auch
> `getDownloadBasePath()` zur Laufzeit lösen in exakt drei Stufen auf:
> (1) DB-Setting `download.path` (falls in der DB gespeichert; UI-Standard
> `/downloads`), (2) `DOWNLOAD_FOLDER_PATH`, (3) Fallback `<cwd>/downloads`
> (im Container `/app/downloads`). Die Compose-Vorlagen (`docker-compose.yml`
> und `docker-compose.dev.yml`) mounten daher `./downloads:/downloads` mit
> `DOWNLOAD_FOLDER_PATH=/downloads`, sodass Env-Fallback, `download.path` und
> Sonarr/Radarr ohne Pfad-Drift auf dasselbe Volume zeigen.

### Logging & externe Metadaten-Seeds

| Variable       | Standard                        | Beschreibung                                                                                         |
| -------------- | ------------------------------- | ---------------------------------------------------------------------------------------------------- |
| `LOG_LEVEL`    | `info`                          | Minimales Log-Level: `debug`, `info`, `warn` oder `error` (ungültige Werte fallen auf `info` zurück) |
| `LOG_FORMAT`   | `pretty`                        | Ausgabeformat: `pretty` (menschenlesbar) oder `json` (NDJSON mit `ts`, `level`, `scope`, `msg`)      |
| `SHOWS_URL`    | gebündelte `data/shows.json`    | Optionale HTTP(S)-URL für kuratierte Show-Metadaten (strikter Opt-in; ungesetzt = rein lokal)        |
| `RULESETS_URL` | gebündelte `data/rulesets.json` | Optionale HTTP(S)-URL für externe Rulesets (strikter Opt-in; ungesetzt = rein lokal gebündelt)       |

---

## 2. Alle 19 serverseitigen Secret-Paare (`SERVER_SECRET_ENVS`)

Jedes Secret unterstützt entweder die direkte Umgebungsvariable **oder** die
zugehörige `*_FILE`-Variable mit absolutem Pfad auf eine reguläre Datei.

**Verbindliche Fail-Closed-Regeln:**

- Niemals direkte Env-Var **und** `*_FILE` gleichzeitig setzen (Konflikt bricht ab).
- `*_FILE` muss ein absoluter Pfad auf eine reguläre Datei sein (keine Symlinks,
  keine Verzeichnisse, nicht leer). Im Container müssen alle App-Secrets außer
  `DATABASE_URL_FILE` (wird von `entrypoint.sh` vor dem Privilegienwechsel
  aufgelöst) für `PUID:PGID` lesbar sein (z. B. Eigentümer `PUID:PGID`, Modus
  `0400`/`0600`).
- Secrets werden niemals über `/api/settings` im Klartext zurückgegeben und
  niemals in Logs, Fehlermeldungen oder `GET /api/settings/export` ausgegeben.

| #   | Umgebungsvariable                  | Secret-Datei-Variante                   | Zweck & Geltung                                                                                                  |
| --- | ---------------------------------- | --------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| 1   | `DATABASE_URL`                     | `DATABASE_URL_FILE`                     | SQLite- oder PostgreSQL-Verbindungs-URL (Env-only)                                                               |
| 2   | `PINGUFUNK_API_KEY`                | `PINGUFUNK_API_KEY_FILE`                | API-Key für Newznab & SABnzbd (Env schlägt optionalen Legacy-DB-Eintrag; ohne Key offen)                         |
| 3   | `PINGUFUNK_UI_PASSWORD`            | `PINGUFUNK_UI_PASSWORD_FILE`            | Browser-Login für Web-UI & interne APIs (Env-only; widerrufbare Sessions)                                        |
| 4   | `PINGUFUNK_FORWARD_AUTH_SECRET`    | `PINGUFUNK_FORWARD_AUTH_SECRET_FILE`    | Shared-Secret-Vertrauensanker (`X-Pingufunk-Proxy-Secret`) für `X-Forwarded-*` & Forward-Auth (`Remote-User`)    |
| 5   | `PINGUFUNK_TOKEN_SECRET`           | `PINGUFUNK_TOKEN_SECRET_FILE`           | Optionales HMAC-SHA256-Secret für signierte `v2`-Release-Tokens (sonst `PINGUFUNK_API_KEY` bzw. CSPRNG-DB-Key)   |
| 6   | `PINGUFUNK_WEBHOOK_URL`            | `PINGUFUNK_WEBHOOK_URL_FILE`            | Ziel-URL für Benachrichtigungen (inkl. Telegram-Bot-Token im Pfad)                                               |
| 7   | `PINGUFUNK_WEBHOOK_TOKEN`          | `PINGUFUNK_WEBHOOK_TOKEN_FILE`          | Bearer / `X-Gotify-Key` / Pushover `<app_token>:<user_key>`                                                      |
| 8   | `PINGUFUNK_TVDB_KEY`               | `PINGUFUNK_TVDB_KEY_FILE`               | TVDB-v4-API-Key (Env schlägt optionalen Legacy-DB-Eintrag)                                                       |
| 9   | `PINGUFUNK_TVDB_PIN`               | `PINGUFUNK_TVDB_PIN_FILE`               | Optionale TVDB-Subscriber-PIN                                                                                    |
| 10  | `PINGUFUNK_TMDB_READ_TOKEN`        | `PINGUFUNK_TMDB_READ_TOKEN_FILE`        | TMDB-v3-Read-Access-Token (Bearer-JWT `eyJ…`, Film- & Serien-Metadaten)                                          |
| 11  | `PINGUFUNK_SONARR_API_KEY`         | `PINGUFUNK_SONARR_API_KEY_FILE`         | Read-Only-API-Key für Sonarr v3+                                                                                 |
| 12  | `PINGUFUNK_RADARR_API_KEY`         | `PINGUFUNK_RADARR_API_KEY_FILE`         | Read-Only-API-Key für Radarr v3+                                                                                 |
| 13  | `PINGUFUNK_SRGSSR_CONSUMER_KEY`    | `PINGUFUNK_SRGSSR_CONSUMER_KEY_FILE`    | SRG-SSR OAuth Consumer Key für optionale SRF-Live-Suche                                                          |
| 14  | `PINGUFUNK_SRGSSR_CONSUMER_SECRET` | `PINGUFUNK_SRGSSR_CONSUMER_SECRET_FILE` | SRG-SSR OAuth Consumer Secret für optionale SRF-Live-Suche                                                       |
| 15  | `PINGUFUNK_STREAMING_PROXY_URL`    | `PINGUFUNK_STREAMING_PROXY_URL_FILE`    | Globaler HTTP(S)-Fallback-Proxy für `yt-dlp`/HLS/SRF/ORF/YouTube (inkl. optional `user:pass@`, kein `socks5://`) |
| 16  | `PINGUFUNK_PROXY_ORF_URL`          | `PINGUFUNK_PROXY_ORF_URL_FILE`          | Pro-Sender-HTTP(S)-Proxy für ORF (AT; überschreibt globalen Fallback; ARD/ZDF/ARTE bleiben direkt)               |
| 17  | `PINGUFUNK_PROXY_SRF_URL`          | `PINGUFUNK_PROXY_SRF_URL_FILE`          | Pro-Sender-HTTP(S)-Proxy für SRF/SRG-SSR (CH; überschreibt globalen Fallback)                                    |
| 18  | `PINGUFUNK_PROXY_YOUTUBE_URL`      | `PINGUFUNK_PROXY_YOUTUBE_URL_FILE`      | Pro-Sender-HTTP(S)-Proxy für YouTube-Metadaten & `googlevideo.com`-Downloads (überschreibt globalen Fallback)    |
| 19  | `PINGUFUNK_YOUTUBE_PO_TOKEN`       | `PINGUFUNK_YOUTUBE_PO_TOKEN_FILE`       | Optionales YouTube-Proof-of-Origin-Token (Opt-in; `<client>+<token>` oder bare Token für `web.gvs+<token>`)      |

---

## 3. Alle 63 Produkteinstellungen (`SETTING_DEFINITIONS`)

Alle 63 öffentlichen Einstellungen werden in `src/lib/settings-schema.ts` strikt
validiert. Korrupte DB-Werte werden niemals still auf Defaults zurückgesetzt,
sondern über `X-Pingufunk-Invalid-Settings` in `/settings` zur Korrektur gemeldet.

### Downloads, Medienverarbeitung & Bandbreite (24 Keys)

| Setting-Key                             | Typ / Bereich                                  | Default      | Beschreibung                                                                                                             |
| --------------------------------------- | ---------------------------------------------- | ------------ | ------------------------------------------------------------------------------------------------------------------------ |
| `download.path`                         | Pfad (max. 4096 B, kein Schema)                | `/downloads` | Zielverzeichnis für fertige Downloads                                                                                    |
| `download.quality`                      | `all` \| `best` \| `1080p` \| `720p` \| `480p` | `all`        | Qualitätsfilter für ausgegebene Newznab-Releases                                                                         |
| `download.convertToMkv`                 | Boolean                                        | `true`       | Verlustfreies Remuxen von MP4 nach MKV (deaktivieren z. B. bei externem Tdarr)                                           |
| `download.includeSubtitles`             | Boolean                                        | `true`       | Untertitel laden (TTML/VTT → SRT), in MKV muxen bzw. als `.srt`-Sidecar ablegen                                          |
| `download.includeOriginalAudio`         | Boolean                                        | `false`      | Zweite verifizierte Originaltonspur im MKV behalten (ARD/ZDF/ARTE/SRF/ORF)                                               |
| `download.preferSurroundAudio`          | Boolean                                        | `false`      | Opt-in: bevorzugt 5.1-Surround-Tonspuren (`CHANNELS="6"`, DD5.1/DDP5.1) gegenüber Stereo in HLS-Manifesten               |
| `download.includeAdditionalAudioTracks` | Boolean                                        | `false`      | Opt-in: muxt optionale Zusatz-Tonspuren (>2 Spuren, z. B. AD mit `visual_impaired`-Disposition & Klare Sprache) ins MKV  |
| `download.embedCoverArt`                | Boolean                                        | `false`      | Opt-in: bettet verfügbare Sender-/YouTube-Cover-Bilder SSRF-geprüft (max. 5 MiB, Bild-MIME-Prüfung) als MKV-Anhang ein   |
| `download.writeNfo`                     | Boolean                                        | `false`      | Opt-in: schreibt eine Kodi-/Jellyfin-/Plex-kompatible Sidecar-`.nfo`-Datei und verschiebt sie atomar mit der Videodatei  |
| `download.parallel.mp4`                 | Ganzzahl `1..16`                               | `4`          | Parallele Download-Slots in der MP4-Lane                                                                                 |
| `download.parallel.hls`                 | Ganzzahl `1..16`                               | `1`          | Parallele Download-Slots in der HLS-Lane                                                                                 |
| `download.parallel.youtube`             | Ganzzahl `1..16`                               | `1`          | Parallele Download-Slots in der YouTube-Lane                                                                             |
| `download.categories`                   | Kommaliste (max. 32 Namen)                     | `""`         | Zusätzliche SABnzbd-Kategorien neben `sonarr`, `tv`, `radarr`, `movies`, `sonarr_blackhole`, `radarr_blackhole`          |
| `download.historyRetentionDays`         | Ganzzahl `0..365` Tage                         | `0`          | DB-only-Aufbewahrung abgeschlossener (und mangels eigener Regel fehlgeschlagener) History-Einträge (`0` = unbegrenzt)    |
| `download.failedRetentionDays`          | Ganzzahl `0..365` Tage                         | `0`          | Separate DB-only-Aufbewahrung nur für fehlgeschlagene History-Einträge (`0` = erbt `download.historyRetentionDays`)      |
| `download.historyMaxEntries`            | Ganzzahl `0..10000`                            | `0`          | Maximale Anzahl gespeicherter History-Zeilen in der DB (`0` = unbegrenzt)                                                |
| `download.autoCleanOrphans`             | Boolean                                        | `false`      | Optionale automatische Bereinigung verifizierter verwaister Dateien & leerer Job-Ordner während der periodischen Wartung |
| `download.autoRetryMaxAttempts`         | Ganzzahl `0..5`                                | `2`          | Begrenzte automatische Wiederholungen mit Backoff ausschließlich für transiente Transferfehler (nie 404/403/SSRF/ENOSPC) |
| `download.resumeAcrossRestarts`         | Boolean                                        | `true`       | Behält partielle Staging-Dateien samt `.resume.json` bei Neustart/Retry-Fehlern und setzt per `Range`/`If-Range` fort    |
| `download.speedLimitKbps`               | Ganzzahl `0..1000000` KB/s                     | `0`          | Globales Bandbreitenlimit (`0` = unbegrenzt)                                                                             |
| `download.schedule.enabled`             | Boolean                                        | `false`      | Zeitgesteuertes Bandbreitenlimit aktivieren                                                                              |
| `download.schedule.startTime`           | `HH:MM` (`00:00`–`23:59`)                      | `07:00`      | Beginn des Zeitfensters (Container-`TZ`; unterstützt Über-Nacht-Fenster)                                                 |
| `download.schedule.endTime`             | `HH:MM` (`00:00`–`23:59`)                      | `23:00`      | Ende des Zeitfensters                                                                                                    |
| `download.schedule.speedLimitKbps`      | Ganzzahl `0..1000000` KB/s                     | `0`          | Bandbreitenlimit innerhalb des Zeitfensters (`0` = unbegrenzt)                                                           |

### Quellen & Provider (7 Keys)

| Setting-Key                      | Typ / Bereich                   | Default | Beschreibung                                                                                                                  |
| -------------------------------- | ------------------------------- | ------- | ----------------------------------------------------------------------------------------------------------------------------- |
| `provider.mediathekview.enabled` | Boolean                         | `true`  | Lokalen Mediathek-Katalog (ARD/ZDF/ARTE/3sat/KiKA/Phoenix usw.) aktivieren                                                    |
| `provider.orf.enabled`           | Boolean                         | `false` | Natives ORF-ON-Sendermodul aktivieren (in DE oft geoblockt; Proxy beachten)                                                   |
| `provider.srf.enabled`           | Boolean                         | `true`  | SRF-Sendermodul aktivieren (öffentliches `il.srgssr.ch`-Enrichment ohne Secrets; Live-Suche erfordert SRG-SSR-OAuth)          |
| `provider.youtube.enabled`       | Boolean                         | `false` | Kuratiertes YouTube-Quellenregister aktivieren                                                                                |
| `youtube.allowAgeRestricted`     | Boolean                         | `false` | Opt-in: altersbeschränkte YouTube-Videos (`age_limit > 0`) zulassen (erfordert i. d. R. `PINGUFUNK_YOUTUBE_COOKIES_FILE`)     |
| `youtube.sponsorblock.mode`      | `off` \| `chapters` \| `remove` | `off`   | Opt-in-SponsorBlock bei YouTube-Downloads: `off` (0 Anfragen), `chapters` (MKV-Kapitel) oder `remove` (verlustfreier Schnitt) |
| `youtube.maxEntriesPerSource`    | Ganzzahl `100..5000`            | `1000`  | Maximale Anzahl gescannter Playlist-Einträge pro YouTube-Quelle (>10 private Videos werden isoliert übersprungen)             |

### Matching & Sprachpolitik (7 Keys)

| Setting-Key                        | Typ / Bereich           | Default                                                                   | Beschreibung                                                                       |
| ---------------------------------- | ----------------------- | ------------------------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| `matching.strategy`                | `fuzzy` \| `strict`     | `fuzzy`                                                                   | Titel-Abgleichsmodus für generische Suchen                                         |
| `matching.threshold`               | Dezimal `0..1`          | `0.7`                                                                     | Ähnlichkeitsschwellwert für Fuzzy-Matching                                         |
| `matching.minDuration`             | Ganzzahl `≥ 0` s        | `300`                                                                     | Mindestdauer bei Suchtreffern in Sekunden                                          |
| `matching.movie.tolerancePercent`  | Ganzzahl `0..25` %      | `10`                                                                      | Laufzeittoleranz beim Film-Matching (`0` = exakt; sonst 5-s-Boden, max. 25 %)      |
| `matching.sonarr.tolerancePercent` | Ganzzahl `0..25` %      | `10`                                                                      | Laufzeittoleranz beim Serien-Episoden-Matching                                     |
| `matching.movie.yearTolerance`     | Ganzzahl `1..5` Jahre   | `1`                                                                       | Zulässige Abweichung gegen das kanonische Erscheinungsjahr eines Films             |
| `matching.languagePolicy`          | JSON (`LanguagePolicy`) | `includeClearSpeech: true`, `includeUnverifiedLegacy: true`; Rest `false` | Steuert Sichtbarkeit von OV, OmU, AD, Gebärdensprache, Klarer Sprache & Altbestand |

### Arr-Integrationen, Katalog & Caches (13 Keys)

| Setting-Key                          | Typ / Bereich             | Default | Beschreibung                                                                                               |
| ------------------------------------ | ------------------------- | ------- | ---------------------------------------------------------------------------------------------------------- |
| `integration.sonarr.enabled`         | Boolean                   | `false` | Read-Only-Sonarr-Integration aktivieren                                                                    |
| `integration.sonarr.url`             | HTTP(S)-URL (ohne Creds)  | `""`    | Basis-URL der Sonarr-Instanz (optional mit Unterpfad, ohne Query/Fragment)                                 |
| `integration.sonarr.windowDays`      | Ganzzahl `1..90` Tage     | `14`    | Aktualitätsfenster für überwachte Sonarr-Serien im TV-RSS-Sync                                             |
| `integration.sonarr.inventoryMaxMiB` | Ganzzahl `1..64` MiB      | `16`    | Maximale Antwortgröße für den Sonarr-Serien-Bestandsabruf großer Bibliotheken                              |
| `integration.sonarr.tagFilter`       | Kommaliste (max. 32 Tags) | `""`    | Optionale Filterung überwachter Sonarr-Serien auf bestimmte Arr-Tags (`""` = alle Serien)                  |
| `integration.radarr.enabled`         | Boolean                   | `false` | Read-Only-Radarr-Integration aktivieren                                                                    |
| `integration.radarr.url`             | HTTP(S)-URL (ohne Creds)  | `""`    | Basis-URL der Radarr-Instanz (optional mit Unterpfad, ohne Query/Fragment)                                 |
| `integration.radarr.inventoryMaxMiB` | Ganzzahl `1..64` MiB      | `10`    | Maximale Antwortgröße für den Radarr-Bestandsabruf                                                         |
| `integration.radarr.tagFilter`       | Kommaliste (max. 32 Tags) | `""`    | Optionale Filterung überwachter Radarr-Filme auf bestimmte Arr-Tags (`""` = alle Filme)                    |
| `inventory.syncIntervalMinutes`      | Ganzzahl `1..1440` Min    | `15`    | Periodisches Synchronisationsintervall des Read-Only-Arr-Snapshots                                         |
| `inventory.includeCutoffUnmet`       | Boolean                   | `false` | Opt-in: bezieht `cutoffUnmet`-Dateien (z. B. 720p→1080p / EN→DE-Upgrades) in Bestand, RSS & Warmup mit ein |
| `catalogue.minDurationSeconds`       | Ganzzahl `0..7200` s      | `120`   | Filtert kurze Clips bereits beim Import von `Filmliste-akt.xz` / `diff.xz`                                 |
| `cache.ttl.metadata`                 | Ganzzahl `0..604800` s    | `86400` | Aufbewahrungsdauer für zwischengespeicherte TVDB-/TMDB-Metadaten                                           |

### Benachrichtigungen & System (12 Keys)

| Setting-Key                         | Typ / Bereich                                                            | Default   | Beschreibung                                                                                      |
| ----------------------------------- | ------------------------------------------------------------------------ | --------- | ------------------------------------------------------------------------------------------------- |
| `notifications.format`              | `generic` \| `ntfy` \| `gotify` \| `discord` \| `telegram` \| `pushover` | `generic` | Payload-Format für den serverseitig konfigurierten Webhook                                        |
| `notifications.telegramChatId`      | Numerische ID / `-100…` / `@channel`                                     | `""`      | Ziel-Chat-ID für `notifications.format = telegram` (nicht geheim)                                 |
| `notifications.onDownloadCompleted` | Boolean                                                                  | `false`   | Opt-in-Benachrichtigung bei erfolgreich abgeschlossenem Download                                  |
| `notifications.onDownloadFailed`    | Boolean                                                                  | `false`   | Benachrichtigung bei dauerhaft fehlgeschlagenem Download                                          |
| `notifications.onExpiringSoon`      | Boolean                                                                  | `false`   | Benachrichtigung bei bald ablaufenden überwachten Arr-Titeln                                      |
| `notifications.onSyncFailed`        | Boolean                                                                  | `false`   | Benachrichtigung nach ≥ 3 aufeinanderfolgenden Katalog-/Arr-Sync-Fehlern                          |
| `notifications.onWorkerAlert`       | Boolean                                                                  | `false`   | Opt-in-Warnung bei Worker-Lease-Verlust, Enrichment-Störung oder YouTube-Refresh-Fehler (dedupl.) |
| `notifications.onDiskLow`           | Boolean                                                                  | `false`   | Opt-in-Warnung bei freiem Speicherplatz unterhalb von `notifications.diskLowThresholdMiB`         |
| `notifications.onAuthLockout`       | Boolean                                                                  | `false`   | Opt-in-Sicherheitswarnung bei Web-UI-Login-Sperren (`HTTP 429`)                                   |
| `notifications.expiringDays`        | Ganzzahl `1..14` Tage                                                    | `3`       | Vorwarnfenster für das Ablauf-Radar in Tagen                                                      |
| `notifications.diskLowThresholdMiB` | Ganzzahl `256..1048576` MiB                                              | `2048`    | Speicherplatz-Warnschwelle in MiB für die proaktive Wartungsprüfung (`notifications.onDiskLow`)   |
| `system.setupComplete`              | Boolean                                                                  | `false`   | Markiert den geführten Erst-Setup-Assistenten (`/setup`) als abgeschlossen                        |

---

## 4. Sizing- & Tuning-Empfehlungen

- **Standard-Homelab (100–500 Mbit/s):** Defaults beibehalten (`mp4: 4`, `hls: 1`,
  `youtube: 1`, `catalogue.minDurationSeconds: 120`, `inventory.syncIntervalMinutes: 15`).
- **Begrenzte Leitung / geteiltes NAS:** `download.speedLimitKbps` oder
  `download.schedule.*` nutzen; für HLS wird automatisch mindestens `64 KB/s`
  pro aktivem Slot weitergegeben.
- **Große Sonarr-/Radarr-Bibliotheken (> 1.000 Serien / > 2.000 Filme):**
  `integration.sonarr.inventoryMaxMiB` (Default `16` MiB) bzw.
  `integration.radarr.inventoryMaxMiB` (Default `10` MiB) auf `24`–`32` erhöhen;
  bei vielen parallelen Schreibvorgängen PostgreSQL 18 erwägen.
- **Externe Transcoding-Pipeline (z. B. Tdarr):** `download.convertToMkv = false`
  setzen (Untertitel werden dann als `.srt`-Sidecar abgelegt; YouTube-VP9/AV1/Opus
  muxen weiterhin verlustfrei nach MKV).

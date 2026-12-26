# Pingufunk Architektur

Pingufunk ist ein eigenständiger Mediathek-Indexer und Downloader für Sonarr,
Radarr und Prowlarr (historisch aus RundfunkArr hervorgegangen). Das System folgt
einer strikten **4-Säulen-Architektur** nach KISS: Pingufunk übernimmt
**Suche, Metadaten-/Quellen-Anreicherung und Download** — Filter- und
Import-Hoheit verbleiben bei Sonarr, Radarr und Prowlarr.

## Die 4 Säulen

1. **Säule 1 — Metadaten-Schicht (`src/metadata/`):**
   Quellenunabhängige Fassade über TVDB, TMDB (inkl. persistentem DB-Cache
   `TvdbSeries`/`TvdbEpisode`/`TmdbMovie`, direkter Nutzung bekannter
   `ArrSeries.tmdbId` mit fail-closed `external_ids.tvdb_id`-Verifikation und
   `/find`-Fallback, DACH-`alternative_titles` für `DE`/`AT`/`CH` sowie
   persistierter Sprach-Provenienz `TvdbSeries.slug = "tmdb:de"` für
   sprachbewusstes, unveränderliches `mergeSonarrShow` auf exakt identischem
   `airedDay` bei voller Erhaltung der `P19.1`-Konfliktsperre — vor `S2.2`
   gecachte `TvdbSeries`-Zeilen erhalten `alternative_titles`/`slug: "tmdb:de"`
   nach TTL-Ablauf oder Metadaten-Cache-Reset), kuratierte Bindungen in
   `data/shows.json` (inkl. `mediathekProgrammes`) und Arr-Metadaten. Alle
   Downloadquellen (ARD, ARTE, ZDF, SRF, YouTube) greifen auf exakt dieselbe
   Metadaten-Schicht zu.
2. **Säule 2 — Bestands- / Wanted-Snapshot (`src/inventory/`):**
   Persistenter **Read-Only-Snapshot** des überwachten Bestands aus Sonarr und
   Radarr (`ArrSeries`, `ArrEpisode`, `ArrMovie`, periodischer Sync). Sonarr und
   Radarr bleiben alleinige _Source of Truth_ für Überwachung und Dateibesitz.
   Die Quellen-Verfügbarkeit wird aus `ArrInventory` × `CatalogueStore` ×
   `SourceEnrichment` abgeleitet.
3. **Säule 3 — Quellen-Katalog, Sendermodule & Enrichment (`src/catalogue/` + `src/sources/*`):**
   - **Lokaler Mediathek-Katalog** (`Filmliste-akt.xz` täglich + `Filmliste-diff.xz`
     stündlich im backend-nativen `CatalogueStore`, Standard-Mindestdauer `120 s`).
     Lokale Suchen sortieren standardmäßig über den indexierten `broadcastAt`-Zeitstempel
     (mit deterministischem `broadcastAt`-Tiebreaker bei identischen Full-Sync-`catalogueUpdatedAt`-
     Werten auf SQLite und PostgreSQL sowie in `selectLanguageVariants`), sodass
     aktuelle Sendungen auch direkt nach einem Full-Sync reproduzierbar vorn erscheinen.
   - **7 isolierte Sendermodule** (`ard/`, `zdf/`, `arte/`, `srf/`, `orf/`, `youtube/`, `generic/`)
     hinter einer gemeinsamen Fehler-Firewall inkl. gemeinsamem RFC-8216-HLS-Parser
     (`src/lib/hls-manifest.ts`) und generischem `resolveStream`-Dispatch.
   - **Persistentes `SourceEnrichment`** (inkl. stabilem Negativ-Cache mit
     Mindest-TTL `>= 60 s` bzw. `900 s` Standard für `unavailable`, ohne
     `expiresAt` bei vergangenem `availableUntil` in die Vergangenheit zu klemmen,
     sowie Single-Owner-Health-Aggregation `getEnrichmentHealthSummary()` und
     selektivem Sender-Reset `clearStoredEnrichments()` über `GET`/`DELETE /api/cache?scope=enrichment`
     und `EnrichmentCacheCard` im `/settings`-Tab _Cache_)
     - **Demand-Driven Enrichment-Worker** (prozessweiter `globalThis`-Status für
       Next.js-Chunk-Konsistenz in `/api/system`), der lokal `ArrInventory` ×
       `CatalogueStore` (+ SRF/YouTube) abgleicht, fehlende Serien nach neuestem
       Ausstrahlungsdatum priorisiert und nur tatsächlich ungecachte Treffer gegen
       das Vorwärm-Budget zählt.
4. **Säule 4 — Protokoll, Matching, Downloads, Orchestrierung & Transport (`src/matching/`, `src/protocol/`, `src/downloads/`, `src/orchestration/`, `src/transports/*`):**
   - Eine lineare, sender-agnostische Matching-Pipeline (`src/matching/{pipeline,series,series-programme,series-episode-match,series-rulesets,series-candidates,movies,title-normalize,explain,explain-common,explain-movie,explain-series}.ts`)
     ohne versteckte Titelwort-Filter und ohne altes `tv-search-delivery`-Journal.
     Für Serien normalisiert `buildSeasonConsistentRuntimes` (`src/matching/series-episode-match.ts`)
     Laufzeiten streng staffelintern (nur reguläre Staffeln `seasonNumber > 0`,
     homogener Median innerhalb Toleranz, niemals staffelübergreifend oder über
     positive Episodenlaufzeiten hinweg), sodass fehlende `runtime: 0`/`null`-Werte
     bei laufenden Staffeln sicher aufgelöst werden und gemischte Staffeln
     fail-closed bleiben; Stage-3-Rulesets (`src/matching/series-rulesets.ts`)
     erzwingen denselben `verifiedDurationCheck`-Laufzeitschutz wie Stage 2,
     und der Ruleset-Cache (`src/matching/rulesets.ts`) liegt prozessweit auf
     `globalThis` (gebunden an `DATABASE_URL`), sodass Änderungen über
     `POST`/`DELETE /api/rulesets` sofort in allen Server-Chunks wirken.
     Für Filme teilt `resolveMovieTitleMatch` (Single Owner für Live-Suche und
     Dry-Run-Match-Debugger) das strikte Fail-Closed-Stripping dokumentierter
     ÖR-Filmreihen- und `topic`-Präfixe bei unveränderten Laufzeit- und
     Jahresbelegen.
   - Die historische Schatten-Schicht `src/services/` ist vollständig aufgelöst;
     `scripts/tooling/verify-architecture-boundaries.mjs` (`architecture.guard` in
     `./scripts/pf check` und CI) erzwingt vollständige positive `ALLOWED_TARGETS`
     für alle 15 Nicht-`app`-Schichten (`types`, `lib`, `metadata`, `catalogue`,
     `inventory`, `sources`, `matching`, `orchestration`, `transports`, `server`,
     `downloads`, `protocol`, `contexts`, `hooks`, `components`) bei **0**
     `ALLOWED_EXACT_PATHS`-Ausnahmen sowie deterministische Layer- und
     Datei-DFS-Zyklenfreiheit zusammen mit Knip 6 (`code.dead-code`):
     `types` importiert nur `types`, `lib` nur `types`/`lib`, `sources` und
     `transports` haben keine `server`-Importe mehr (`ytdlp-binary` liegt in
     `src/lib/`, `ffmpeg`/`download-transfer` in `src/transports/`),
     `matching` bleibt rein fachlich oberhalb von `sources`/`catalogue`/`inventory`
     (0 `orchestration`/`protocol`-Imports), `orchestration` koordiniert Suche,
     `sonarr-rss`, `tv-search-candidates` und zyklenfreie `availability*`-Module
     ohne `protocol`/`server`-Importe, `downloads` importiert niemals `protocol`,
     und die 5 Newznab-Orchestrierer sitzen im obersten Fachlayer
     `src/protocol/newznab/`.
   - Vollständiges Newznab-/RSS- & SABnzbd-Interface:
     - Kanonische Newznab-Kategorie-Taxonomie (`1000`–`8000` in
       `src/lib/newznab-taxonomy.ts`) als alleinige `<caps>`- und
       Kategorie-Filter-Quelle sowie vollständige ISO-639-/Arr-Sprachen-Registry
       (`src/lib/languages.ts`).
     - Vollständige Newznab-Suche (`tvsearch` inkl. `imdbid`/`tmdbid`/`tvmazeid`/`rid`,
       `movie` inkl. `genre`, gemischtes `cat=2000,5000`, realistische HLS-Größenschätzung,
       Daily-Shows via `ArrSeries.seriesType`, 60-s-Seiten-Snapshots für RSS und
       TV-ID-Pagination ohne Secret-/Origin-Kontamination, O(1)-Episodentitel-Index
       in `matchSonarrEpisodes`, strikte Topic-Eigentümerschaft plus Jahres-/Laufzeit-Plausibilität
       und isoliertes Teilbudget für max. 12 neutrale TV-Kandidaten — bei exakten
       Einzelepisoden-Treffern werden neutrale Beifänge vollständig übersprungen —,
       budget-isolierter TV-RSS-Sync — lädt zuerst das primäre Katalogfenster,
       matcht alle überwachten `ArrInventory`-Serien in-memory in `O(N+M)` ohne
       alphabetische Benachteiligung, rotiert ältere Wiederholungen in begrenzten
       Backfill-Slices und reserviert ≥ 6 s Budget für `enrichTvMatches`, sodass
       Releases verlässlich mit Auflösung/Sprachtag statt `UNKNOWN` und ohne
       HTTP-503-Kaskade erscheinen —, standardkonforme XML-Fehler
       `<error code="100|200|201|202|203|300|900"/>`, kompaktes zustandsloses
       `t=get`/`t=details` inkl. Release-Größe (`sz`) und vollständiger
       Kategorie-Taxonomie mit Deflate-Bomben-Limit, optionaler Query-`apikey`-Weitergabe
       ausschließlich auf eigenen NZB-Download-URLs sowie abwärtskompatiblem
       `/api/newznab/fake_nzb_download`).
     - Vollständige SABnzbd-API (`src/protocol/sab-api.ts`, `src/downloads/{download,sab-status,queue-read,queue-mutations,history,categories}.ts`,
       `src/lib/enqueue-request.ts`): persistente Prioritäten (`Download.priority`,
       `-100 → 0`, `-2` Pause), Live-Abbruch laufender Transfers via
       `AbortSignal.any`, `queue`-/globale `pause`/`resume` (persistent über Neustarts
       in `Config["internal.queue.paused"]`, nicht über `/api/settings` exponiert),
       `priority`/`change_cat`/`delete`, vollständige Queue-Kopfzeilensummen
       (`mb`, `mbleft`, `speed`, `kbpersec`, `status`) über alle aktiven Slots auch
       bei paginiertem `mode=queue`, reale `fullstatus`/`status`/`qstatus`- &
       `statfs`-Diskspace-Metriken, strukturiertes `multipart/form-data`,
       `application/x-www-form-urlencoded`, begrenztes Streaming-`gzip`, SSRF-freies
       In-Process-`addurl` (inkl. Subpath-`PINGUFUNK_PUBLIC_URL` und Secret-Redaktion),
       `get_cats` + dynamische Kategorien (`download.categories`), NZB-1.1-`<head><meta>`,
       optionaler fail-closed API-Key (`PINGUFUNK_API_KEY` / `PINGUFUNK_API_KEY_FILE`
       in `src/lib/api-key-auth.ts`) und einheitliche `{ status: false, error }`-Fehler.
     - Dedizierte interne Web-UI-Download-API (`/api/downloads`, entkoppelt von
       `PINGUFUNK_API_KEY`) inkl. bestätigter History-Bulk-Aktionen
       (`deleteHistoryItemsDetailed` für Status-Filter `completed`/`failed`/`all`
       mit standardmäßigem `delFiles=false` & Shared-File-Isolation, Sidecar-`.srt`-
       Cleanup bei Job-Ordner-Löschung sowie `retryFailedDownloads` / `action: "retry_failed"`),
       optionaler DB-only-History-Retention (`src/server/history-retention.ts` mit
       `download.historyRetentionDays` / `download.historyMaxEntries`, exklusivem
       `WorkerLease`, Post-Drain-Aufruf und 6-Stunden-Scheduler — niemals Dateilöschung),
       Read-Only-Orphan-Scanner & bestätigter Einzeldatei-Bereinigung
       (`src/server/orphan-scanner.ts`, `/api/system/orphans`, `OrphanFilesCard` im
       `/settings`-Tab _System_, 10-Minuten-Altersgrenze, Symlink-/Mapping-Schutz)
       sowie Live-Event-Stream (`/api/events`, SSE via `src/lib/live-events.ts` mit
       1-s-Drosselung, 20-s-Heartbeat und 32-Client-Cap) für Queue-Steuerung,
       Diskspace-Anzeige und Echtzeit-Updates in `/`, `/downloads` und `/logs`.
     - Auto-redaktierender Logger (`src/lib/logger.ts`), Live-Diagnose-Ringpuffer
       (`src/lib/activity-log.ts` + SSE-Relay `src/lib/live-events.ts`, inkl.
       kompakter Newznab-Such-/Ablehnungsbilanz `detail` aus
       `snapshotCurrentDecisions()` sowie bis zu 3 URL-/API-Key-freien
       `releaseSample`-Titeln im `/logs`-Tab _Live-Aktivität_) und streng
       schreibfreier Dry-Run-Match-Debugger (`src/matching/explain.ts` +
       `src/matching/explain-series.ts`, `POST /api/diagnostics/match-explain`
       inkl. `TvdbSeries`/`shows.json`/`ArrSeries`-Parität, `verifiedRuleTopics`
       mit Cap 6, `applyStoredFacts`-Hydration inkl. `resolvedUrl`, Stage-1–3-
       Auswertung ohne Auto-Generierung, jahresbasierter Staffeln bis `2999` und
       ursachenspezifischer Ablehnungsgründe, Tab _Match-Diagnose_ auf `/logs`).
     - Ablauf-Radar (`availableUntil`, `earliestAvailableUntil`, `expiringSoonCount`,
       `GET /api/inventory?expiringWithinDays=1..90`) in `/shows` und `/` inkl.
       aufklappbarer Episoden-Verfügbarkeit der neuesten bis zu 50 fehlenden
       Episoden (`src/orchestration/availability-context.ts`,
       `src/orchestration/episode-availability.ts`,
       `src/app/shows/wanted-series-table.tsx`, Topic-Ownership- und Laufzeit-Prüfung
       mit `match_blocked`-Gründen `topic_mismatch`/`runtime_mismatch`/`runtime_missing`)
       sowie Film-Bestands-Parität (`src/orchestration/movie-availability.ts`,
       `src/app/shows/wanted-movies-table.tsx`, Sequel-, Jahr- und Laufzeit-Prüfung
       über `matchMovieItems` und `resolveMovieTitleMatch` mit `match_blocked`-Gründen
       `year_conflict`/`runtime_mismatch`/`runtime_missing`/`identity_unverified`;
       Fremdtreffer/Sequels wie _Men in Black 3_ für _Men in Black_ erscheinen ehrlich
       als `not_found`). Unmatchbare Treffer setzen stets `earliestAvailableUntil: null`
       und verfälschen weder `expiringSoonCount` noch `availability=available`; ein
       1-Klick-Deep-Link (`matchExplainHref`) führt direkt in den Dry-Run-Match-Debugger
       auf `/logs`, und `/movies` leitet schlank auf `/search?type=movies` um.
     - Web-UI-Suche (`/search`, `/api/search`) hydriert gecachte
       `SourceEnrichment`-Fakten (Auflösung, Ton-/Untertitelsprachen, Ablaufdatum)
       rein lesend ohne externe Live-Abrufe, unterstützt einen validierten
       `channel`-Filter inkl. `channels[]`-Übersicht und erlaubt eine explizite
       Ziel-Kategorie-Auswahl für manuelle Downloads (`movies`/`tv`/`default` +
       benutzerdefinierte Kategorien).
     - Interaktiver Ruleset-Editor (`/rulesets`, `POST/DELETE /api/rulesets`,
       schreibfreier Katalog-Dry-Run `POST /api/rulesets/test`) mit geteilter
       Filter-/Regex-Evaluation (`src/matching/ruleset-eval.ts`), ReDoS-Schutz
       (Längenlimit 512, keine verschachtelten Quantifier), durchgängiger
       Angleichung aller 5 kanonischen `MatchingStrategy`-Werte inkl.
       `config-backup.ts`-Roundtrip sowie schreibfreier 1-Klick-Entwurfsbrücke
       von `/logs?tab=match` nach `/rulesets?draft=1&...` über
       `src/lib/ruleset-draft.ts` (Erstell-Modus ohne Auto-Save inkl. geschlossener
       Allowlist `sePreset` für ReDoS-sichere S/E-Konstanten bei strikt
       ignorierten rohen Regex-URL-Parametern).
   - Flaches `JobSpec` (`src/lib/job-spec.ts`, `schema: "job_spec_v1"`) mit
     schlankem Lese-Adapter für historische `v1`–`v7`-Queue-/History-Zeilen und
     3 isolierten Transport-Modulen (`src/transports/{dispatch,mp4,hls,hls-downloader,youtube}.ts`,
     getrennt von `src/server/worker/{supervisor,job-runner,recovery}.ts`,
     `src/server/ytdlp-binary.ts` und `src/sources/youtube/metadata.ts`). Wählt ein
     YouTube-Job `vp9`, `av1` oder `opus`, erzwingt `youtubeDownloadAdapter`
     verlustfreies `.mkv`-Muxing auch bei deaktiviertem `download.convertToMkv`;
     `mergeVideoAudio` setzt den verifizierten ISO-639-2/T-Sprachtag (`deu`,
     `eng`, `fra`, …) der ausgewählten Tonspur, und redaktionelle YouTube-VTT-
     Untertitel aus `SourceEnrichment` werden über den normalen Worker-Pfad ins
     MKV gemuxt. Der HLS-Downloader (`src/transports/hls-downloader.ts`) parst
     `yt-dlp`-Größenangaben (`B`/`KiB`–`TiB` binär, `KB`–`TB` dezimal; bei
     `N/A`/`Unknown` ehrlich `0`) und meldet monotone, kumulierte Byte-Fortschritte
     über Video- (0–85 %) und Audio-Phase (85–95 %) bis zum Abschluss, sodass
     `mb`/`mbleft` in SABnzbd und `/downloads` realistisch herunterzählen.

## Download-Abschluss, Audio-Tagging & Job-Diagnose

- **Keine Post-Download-Medienprüfung:** Pingufunk führt nach dem Transfer keine
  `ffprobe`-Laufzeit-/Auflösungs-Gates (`file_changed`) mehr aus; die
  Qualitäts- und Laufzeitprüfung erfolgt vor dem Enqueue bzw. durch Sonarr/Radarr.
- **Verlustfreie Audio-Sprachtag-Korrektur, Untertitel & optionales Dual-Audio:**
  Nachweislich deutschsprachige MP4/MKV-Dateien mit fehlendem oder `und`-Sprachtag
  werden verlustfrei per `ffmpeg`-Stream-Copy auf `deu` umgeschrieben
  (`src/server/audio-language.ts`). Bei aktivem `download.includeSubtitles`
  (Standard `true`) löst der Worker Untertitel tokenfrei aus `SourceEnrichment`
  bzw. `CatalogueStore` auf, konvertiert TTML/EBU-TT-D & WebVTT XXE-sicher zu
  UTF-8-SRT (`src/lib/subtitle-convert.ts`) und muxt sie verlustfrei in MKV
  (inkl. `hearing_impaired`/`forced`-Disposition) bzw. legt sie bei deaktiviertem
  MKV-Remux atomar als Sidecar-`.srt` neben der MP4 ab. Bei aktivem
  `download.includeOriginalAudio` (Standard `false`) muxt der HLS-Transport für
  mehrspurige ARTE- und ZDF/3sat-Streams sowie `src/server/secondary-audio.ts`
  für progressive ARD- und ZDF/3sat-MP4-Downloads (via kleinste verifizierte
  Standard-OV-MP4 aus `SourceEnrichment.extraJson.audioTracks`, Single-Pass in
  `convertMp4ToMkv` mit nahtlosem Fallback auf einspuriges DE-MKV) optional die
  verifizierte Originaltonspur (niemals AD) als zweite, nicht-standardmäßige
  Tonspur ins MKV. Über
  `src/server/ffmpeg-args.ts` schreiben MP4-, HLS- und YouTube-Transporte zudem
  sanitisierte MKV-Container-Metadaten (`title`, `date`, `comment=Sender: ...`
  aus einem einmaligen lokalen `CatalogueStore.findDownloadMetadataByVideoUrl`-
  Lookup mit Fallback auf `Download.title`) verlustfrei im selben `-c copy`-
  Durchgang; `muxSubtitlesIntoMkv` und `correctGermanAudioTag` erhalten diese
  Container-Tags per `-map_metadata 0`.
- **Speicherplatz-Guard, Bandbreiten-Steuerung, begrenzter CDN-Retry & validiertes MP4-Range-Resume:**
  Vor jedem Transfer prüft `assertSufficientDiskSpace` (`src/server/disk-space.ts`)
  Temp- und Zielverzeichnis (`ceil(totalSize * 1.2) + 512 MiB`). Ein globales
  Download-Limit (`download.speedLimitKbps`) samt optionalem Zeitfenster
  (`download.schedule.*` in `src/lib/bandwidth-policy.ts`, lokal nach
  Container-`TZ`, inkl. Über-Nacht-Fenstern) drosselt MP4- und YouTube-Transfers
  kooperativ über einen prozessweiten `TokenBucketPacer`
  (`src/server/bandwidth-pacer.ts`, pausiert den Stall-Timer und reagiert
  sofort auf `AbortSignal`), übergibt `--limit-rate <N>K` (min. `64K`/Slot) an
  HLS/`yt-dlp` und ist über SABnzbd `mode=config&name=set_speedlimit` steuerbar
  (mit ehrlichen `speedlimit`/`speedlimit_abs`-Feldern in `queue`/`fullstatus`).
  Transiente CDN-Störungen (`429`/`502`/`503`/`504`, Timeouts, Stream-Abbrüche) werden in
  `src/server/download-transfer.ts` maximal 3× mit begrenztem Backoff wiederholt;
  progressive MP4-Downloads nutzen validiertes `Range`/`If-Range`-Resume nur bei
  exakter `ETag`/`Last-Modified`- und `Content-Range`-Übereinstimmung und starten
  andernfalls sauber ab Byte 0 neu.
- **Atomarer Abschluss (`src/server/download-completion.ts`):** Fertige Dateien
  werden exklusiv aus dem temporären Job-Ordner in den Kategorie-/Job-Ordner
  verschoben (Hardlink mit `COPYFILE_EXCL`-Fallback über Dateisystemgrenzen),
  bevor der DB-Status unter aktivem Worker-Lease auf `completed` gesetzt wird.
- **Job-Diagnose (`/api/downloads/[id]/diagnostics`):** Zeigt ehrlich nur den
  Auftragsstatus, lokalen Dateizustand (vorhanden/fehlend/unsicher) und den
  optionalen Arr-API-Importstatus. `completed` allein ist kein Importbeleg.
- **HTTP-200/503-Vertrag & Observability:** Teilausfälle einzelner Sender oder
  Metadaten-Zeilen liefern valides Newznab-XML (`HTTP 200`, kein Prowlarr-Cooldown)
  und erscheinen redaktiert im Diagnose-Ringpuffer (`/logs`). `HTTP 503` erfolgt
  nur bei Totalausfall (DB nicht bereit oder alle aktiven Primärquellen ausgefallen).

## Web-UI-Sicherheit & optionale Benachrichtigungs-Webhooks

- **Standardmäßig aktiver CSRF-Origin-Guard (`src/lib/csrf-guard.ts`):** Alle
  mutierenden Web-UI-API-Routen (`POST`/`PUT`/`PATCH`/`DELETE`) sowie mutierende
  SABnzbd-Endpunkte (`/api`, `/api/download`) prüfen `Sec-Fetch-Site`, `Origin`
  und `Referer` gegen Request-Host, `X-Forwarded-Host` und optional
  `PINGUFUNK_PUBLIC_URL`. Cross-Site-Anfragen werden mit `HTTP 403` abgelehnt;
  direkte CLI-/Server-/Arr-Aufrufe ohne Browser-Origin bleiben funktionsfähig.
  Der rein lesende Newznab-Endpunkt (`/api/newznab*`) bleibt davon unberührt.
- **Optionale Web-UI-Authentifizierung (`src/lib/ui-auth.ts`, `src/proxy.ts`):**
  Serverseitig über `PINGUFUNK_UI_PASSWORD_FILE` (oder `PINGUFUNK_UI_PASSWORD`)
  aktivierbar; ohne Konfiguration bleibt die UI offen (volle Kompatibilität mit
  internen LAN- und Reverse-Proxy-Forward-Auth-Setups wie Authelia, Authentik
  oder Traefik). Bei aktivierter Auth schützt die Next-16-Node.js-Proxy-Schicht
  (`src/proxy.ts`) alle UI-Seiten (`/login`-Redirect) und UI-APIs inkl.
  `/api/downloads` und `/api/events` (`HTTP 401`) per HMAC-SHA256-signiertem
  `HttpOnly`/`SameSite=Lax`-Session-Cookie (inkl. Login-Rate-Limit). Bei
  Fehlkonfiguration schlägt der Zugriff fail-closed (`HTTP 503`) fehl.
  `/api/newznab*`, `/api`, `/api/download`, `/api/health`, `/login` und
  `/api/auth/*` bleiben von der UI-Auth ausgenommen; außerhalb eines
  vertrauenswürdigen LANs stets **beide** Secrets (`PINGUFUNK_API_KEY_FILE` und
  `PINGUFUNK_UI_PASSWORD_FILE`) konfigurieren.
- **Optionale SSRF-geschützte Benachrichtigungs-Webhooks (`src/lib/notifications.ts`, `src/lib/notification-formats.ts`):**
  Ziel-URL und optionales Token ausschließlich serverseitig über
  `PINGUFUNK_WEBHOOK_URL_FILE` (oder `PINGUFUNK_WEBHOOK_URL`) und
  `PINGUFUNK_WEBHOOK_TOKEN_FILE`. Unterstützt `generic` (JSON), `ntfy`,
  `gotify`, `discord` (farbcodierte `embeds`), `telegram` (`sendMessage` mit
  nicht-geheimer `notifications.telegramChatId`, Bot-Token strikt in
  `PINGUFUNK_WEBHOOK_URL_FILE`) und `pushover` (`messages.json` mit
  `<app_token>:<user_key>` in `PINGUFUNK_WEBHOOK_TOKEN_FILE`) über
  `NotificationsSettingsCard` auf `/settings` mit striktem 5-s-Timeout,
  `redirect: "error"` (keine 3xx-Weiterleitungen), Pre-Fetch-Fail-Closed bei
  fehlender `chat_id` bzw. ungültigem Pushover-Paar und automatischer
  Secret-Redaktion (inkl. Telegram-`/bot<id>:<secret>`- und
  Discord-`/api/webhooks/<id>/<token>`-Pfaden in `src/lib/logger.ts`). Feuert
  optional und rauschfrei bei dauerhaft fehlgeschlagenen Downloads
  (`download.failed`), bei wiederholten Katalog-, Sonarr- oder Radarr-Sync-Störungen
  (`sync.failed`, ab ≥ 3 aufeinanderfolgenden Fehlern, tagesweise pro Quelle
  dedupliziert, ohne URLs/API-Keys) sowie (dedupliziert über
  `Config["internal.notifications.sent"]`) bei bald ablaufenden überwachten
  Titeln, inkl. manuellem Test über `POST /api/notifications/test`.

## Worker-Ownership, Readiness & Einstellungen

- Ein aktiver Prozess hält einen exklusiven DB-Lease (`worker-lease.ts`), sodass
  parallele Repliken nicht denselben Download-Bestand gleichzeitig bearbeiten.
- `PINGUFUNK_WRITES_ENABLED=0` startet die Anwendung strikt im Lesemodus
  (keine DB-Schreibzugriffe bei Suchen, Caches oder Hintergrund-Syncs).
- `/api/health?mode=ready` meldet Prozess- und DB-Bereitschaft; laufende
  Katalog- oder Bestands-Syncs blockieren die Container-Readiness nicht.
- Alle Geheimnisse (API-Keys, Tokens, `DATABASE_URL`, Proxy-URLs) liegen
  ausschließlich serverseitig (`*_FILE` unterstützt) und werden im Logger und
  in API-Antworten automatisch redaktiert. `/api/settings` liefert für
  `api.pingufunk.key` lediglich den Status-Header `X-Pingufunk-Api-Key-Status`
  (`present` / `missing` / `invalid`), den `/settings` als schreibgeschützte
  Statuskarte anzeigt; benutzerdefinierte SAB-Kategorien (`download.categories`)
  werden in `/settings` mit strenger Client- und Server-Validierung gepflegt.
  `POST /api/settings/test-connection` prüft serverseitig konfigurierte
  Integrationen (`sonarr`, `radarr`, `tvdb`, `tmdb`, `srgssr`) mit 5-s-Timeout
  und redaktierter Antwort; `GET /api/settings/export` &
  `POST /api/settings/import` (`pingufunk_config_v1` in `src/lib/config-backup.ts`,
  inkl. `?dryRun=1` und atomarer Prisma-Transaktion) sichern nicht-geheime
  Settings, Rulesets und YouTube-Zuordnungen strikt ohne Secrets.

## Laufzeit- & Plattform-Stack

- **Runtime & Paketmanager:** Node.js 26 LTS (`.node-version`), Yarn `4.19.0`
  (im Repository gepinnt), zentraler Wrapper `./scripts/pf` (`scripts/pf.mjs`).
- **Web & UI:** Next.js `16.5` (App Router, Standalone-Ausgabe, React Compiler
  `reactCompiler: true`), React `19.3`, Tailwind CSS `4.3` (CSS-first).
- **Persistenz:** Prisma `7.10.1` (`prisma-client`, Rust-frei) über die zentrale
  Client-Factory `scripts/create-prisma-client.mjs` mit `@prisma/adapter-pg`
  (PostgreSQL 18) und `@prisma/adapter-better-sqlite3` (SQLite) sowie separatem
  `catalogue.sqlite` via `node:sqlite`.
- **Qualität & Tests:** TypeScript `7` (`tsgo`), Oxlint + `oxlint-tsgolint`,
  Prettier `3.10`, Vitest `5` (4 isolierte Projekte) und Domänen-Test-Matrix
  unter `test-matrix/`.

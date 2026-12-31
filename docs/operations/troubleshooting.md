# Monitoring & Fehlerbehebung (Troubleshooting)

Diese Referenz fasst alle Betriebssignale von Pingufunk sowie 9 konkrete
Fehler-Playbooks für häufige Störungen zusammen.

---

## 1. Monitoring, Healthchecks & Logs

### Betriebs-Endpunkte

| Endpunkt                              | Zweck                                                                                                                                                         | Typischer Einsatz             |
| ------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------- |
| `GET /api/health?mode=live`           | Prozess lebt (`HTTP 200`, keine DB-Abfrage)                                                                                                                   | Liveness-Probe                |
| `GET /api/health?mode=ready`          | Prozess + DB erreichbar (`HTTP 200`, sonst `503`); Schema-Prüfung einmalig gecacht, laufend nur leichte DB-Abfrage                                            | Docker/Kubernetes Readiness   |
| `GET /api/metrics`                    | Prometheus-Textformat (`text/plain; version=0.0.4`): Request-/Latenz-, Katalog-, Worker-, Cache-, Enrichment-, DB- & Disk-Metriken (`X-Api-Key` / UI-Session) | Prometheus / Grafana Scraping |
| `GET /api/system`                     | Backend, DB-Schema-Status, Katalog-Anzahl, Worker-Lease, FFmpeg/yt-dlp-Fähigkeit                                                                              | Betriebs-Check & `/settings`  |
| `GET /api/diagnostics`                | Persistentes redaktiertes Audit-Log (`ActivityEvent`, bis 3.000 Einträge) + Live-Ringpuffer                                                                   | Ursachenanalyse & `/logs`     |
| `GET /api/diagnostics/decisions/[id]` | Abruf eines gespeicherten, redaktierten `DecisionReport` per `X-Pingufunk-Diagnostic-Id`-UUID (5-Min-TTL)                                                     | Newznab-/Such-Korrelation     |
| `POST /api/diagnostics/match-explain` | Schreibfreier Dry-Run-Match-Debugger für Serien und Filme                                                                                                     | Matching-Diagnose in `/logs`  |

### Prometheus-Scraping (`/api/metrics`)

- `GET /api/metrics` liefert Standard-Prometheus-Textformat ohne Secrets oder
  Suchbegriffe (`Cache-Control: no-store`).
- **Auth-Vertrag:** Zulässig mit gültigem `PINGUFUNK_API_KEY` (`X-Api-Key`-Header
  oder `?apikey=`, auch wenn `PINGUFUNK_UI_PASSWORD` aktiv ist), einer gültigen
  Web-UI-Session (bzw. verifizierter Forward-Auth) oder im offenen Betrieb ohne
  konfigurierte Auth; sonst `401` (`503` bei fehlkonfigurierten Secrets).

### Strukturierte Logs & Request-Korrelation

- Mit `LOG_FORMAT=json` schreibt `src/lib/logger.ts` zeilenweises NDJSON mit den
  Feldern `ts`, `level`, `scope`, `msg`, automatischer `requestId` (über
  `AsyncLocalStorage`, optional via `X-Request-Id`-Header) sowie `correlationId`
  (identisch zum Antwort-Header `X-Pingufunk-Diagnostic-Id` auf `/api/newznab`)
  und automatisch redaktierten Kontext-Metadaten (geeignet für Loki, Vector,
  Fluent Bit oder `journald`).
- Jede `X-Pingufunk-Diagnostic-Id`-UUID aus einem Newznab-Response lässt sich
  innerhalb von 5 Minuten über `GET /api/diagnostics/decisions/<uuid>` oder
  direkt unter `/logs` nachschlagen.
- Über `LOG_LEVEL=warn` lässt sich das Grundrauschen reduzieren (`info` ist
  Standard; `LOG_LEVEL=debug` aktiviert zusätzliche Diagnosemeldungen wie
  gecachte Quellen-Fehlschläge).
- Optionale Webhooks (`PINGUFUNK_WEBHOOK_URL_FILE`, 6 Formate: `generic`,
  `ntfy`, `gotify`, `discord`, `telegram`, `pushover`) nutzen begrenzte
  non-blocking Retries (`2 s`, `8 s`, `20 s`) bei transienten Zustellfehlern
  und unterstützen 7 Opt-in-Ereignisse mit DB-Deduplizierung: abgeschlossene
  Downloads (`notifications.onDownloadCompleted`), dauerhaft fehlgeschlagene
  Downloads (`notifications.onDownloadFailed`), bald ablaufende überwachte
  Titel (`notifications.onExpiringSoon`), wiederholte Sync-Fehler ≥ 3×
  (`notifications.onSyncFailed`), Worker-/Enrichment-/YouTube-Störungen
  (`notifications.onWorkerAlert`), geringen freien Speicherplatz
  (`notifications.onDiskLow`) sowie Login-Lockouts (`notifications.onAuthLockout`).

---

## 2. Fehler-Playbooks

### Playbook 1: Sonarr/Radarr importiert fertige Downloads nicht

- **Symptom:** Download steht in Pingufunk auf `completed`, erscheint aber
  nicht in Sonarr/Radarr oder meldet „No files found are eligible for import“.
- **Prüfung:**
  1. In `/downloads` die Job-Diagnose öffnen (`GET /api/downloads/<id>/diagnostics`):
     prüft realen Dateipfad und Arr-Importstatus.
  2. Pfade vergleichen: Stimmt der gemeldete Pfad mit dem Mount in Sonarr/Radarr
     überein? Falls nicht, `DOWNLOAD_FOLDER_PATH_MAPPING` setzen oder den
     Container-Mount identisch wählen.
  3. Dateirechte prüfen: Nutzen Pingufunk und Sonarr/Radarr dieselbe `PUID`/`PGID`?
- **Behebung:** `PUID`/`PGID` und Mount bzw. `DOWNLOAD_FOLDER_PATH_MAPPING`
  angleichen; bestehende Datei-Rechte auf dem Host-Download-Ordner einmalig
  korrigieren.

### Playbook 2: Geoblock (`HTTP 403`) bei ORF, SRF oder ARTE

- **Symptom:** Downloads oder Anreicherungen von ORF/SRF schlagen mit `HTTP 403`
  oder `unavailable` fehl.
- **Prüfung:**
  1. Prüfen, ob ein gültiger `http://`- oder `https://`-Proxy über
     `PINGUFUNK_PROXY_ORF_URL_FILE`, `PINGUFUNK_PROXY_SRF_URL_FILE` (oder den
     globalen Fallback `PINGUFUNK_STREAMING_PROXY_URL_FILE`) konfiguriert ist.
     Authentifizierte HTTP(S)-Proxys (`http://user:pass@host:port`) werden
     unterstützt und automatisch redaktiert; `socks5://` wird von Undici
     `ProxyAgent` abgelehnt.
  2. Verbindung direkt in `/settings` → _Allgemein_ mit passendem **Proxy-Scope**
     (`ORF`, `SRF`, `YouTube` oder `Global`) über **Proxy testen** (oder per
     `POST /api/proxy-test` mit `{ "scope": "orf" | "srf" | "youtube" | "default" }`)
     prüfen — arbeitet rein lesend und läuft auch im Wartungsmodus
     (`PINGUFUNK_WRITES_ENABLED=0`).
- **Behebung:** Geeigneten geographisch passenden HTTP(S)-Proxy über das
  sender-spezifische Secret bereitstellen (ARD/ZDF/ARTE bleiben direkt);
  anschließend betroffenen Sender-Cache unter `/settings` → _Cache_ leeren.

### Playbook 3: Disk-Space-Guard blockiert Downloads / verwaiste Dateien

- **Symptom:** Downloads brechen vor Transferstart wegen zu wenig freiem
  Speicherplatz ab (`assertSufficientDiskSpace`: benötigt
  `ceil(totalSize * 1.2) + 512 MiB`).
- **Prüfung:**
  1. Freien Speicher in Temp- (`DOWNLOAD_TEMP_PATH`) und Zielverzeichnis
     (`download.path`) prüfen.
  2. In `/settings` → Tab _System_ die Karte **Verwaiste Dateien**
     (`GET /api/system/orphans`) auf abgebrochene Transfers älter als 10 Minuten
     prüfen.
- **Behebung:** Speicherplatz freigeben und bestätigte verwaiste Dateien über
  die UI bereinigen; optional DB-History-Retention (`download.historyRetentionDays`,
  `download.failedRetentionDays`, `download.historyMaxEntries`) aktivieren.

### Playbook 4: `SQLITE_BUSY` oder Legacy-Ledger-Abbruch beim Start

- **Symptom:** Start bricht mit „Legacy SQLite database without migration ledger“
  ab oder meldet Sperrfehler (`SQLITE_BUSY`).
- **Prüfung:**
  1. Sicherstellen, dass **kein zweiter** Pingufunk-Container oder CLI-Prozess
     auf dieselbe SQLite-Datei zugreift.
  2. Sicherstellen, dass `catalogue.sqlite` nicht auf einem extrem langsamen
     Netzwerk-Share (NFS/SMB ohne Locking) liegt — SQLite gehört auf lokales
     Dateisystem.
- **Behebung:** Zweiten Writer beenden; bei sehr alten Alt-DBs ohne
  `_prisma_migrations` den expliziten Baseline-Übergang via
  `scripts/sqlite-baseline.mjs` (siehe [database.md](database.md)) durchführen.

### Playbook 5: Vergifteter oder veralteter `SourceEnrichment`-Cache

- **Symptom:** Ein Sender liefert dauerhaft `UNKNOWN`, falsche Auflösung oder
  `unavailable`, obwohl die Sendung online wieder abrufbar ist.
- **Prüfung:** In `/settings` → Tab _Cache_ → **Enrichment-Cache pro Sender**
  die Spalten _Unvollständig_ und _Nicht verfügbar_ prüfen.
- **Behebung:** Für den betroffenen Sender (oder alle Sender) auf **Cache
  leeren** klicken (`DELETE /api/cache?scope=enrichment&sourceModule=<id>`).
  Optional per `./scripts/pf canary-sources --source <sender>` testen, ob der
  Sender-Contract intakt ist.

### Playbook 6: Serie oder Film wird in Sonarr/Radarr nicht gefunden

- **Symptom:** Sendung existiert in der Mediathek, erscheint aber nicht im
  Newznab-Feed oder in `/shows` als `match_blocked`.
- **Prüfung:**
  1. In `/shows` auf **Match prüfen** klicken — öffnet den schreibfreien
     Match-Debugger (`/logs` → Tab _Match-Diagnose_) mit exaktem
     `blockReason` (`topic_mismatch`, `year_conflict`, `runtime_mismatch`,
     `runtime_missing`, `identity_unverified`) sowie je Kandidat
     `rejectionStage` (`"stream" | "matching" | "language_policy"`) und
     `rejectionReason`.
  2. Sprachpolitik unter `/settings` → _Matching_ prüfen (`OV`, `OmU`, `AD` und
     `Gebärdensprache` sind standardmäßig deaktiviert; `Klare Sprache` und
     `Altbestand` sind standardmäßig aktiv).
- **Behebung:** Falls ein spezifisches Mediathek-Topic-Format abweicht, über
  den 1-Klick-Entwurf im Match-Debugger ein eigenes Ruleset in `/rulesets`
  testen (`Gegen Katalog testen`) und speichern; Toleranzen nur bewusst
  anpassen.

### Playbook 7: `yt-dlp` oder `ffmpeg` nicht verfügbar / fehlgeschlagen

- **Symptom:** HLS- oder YouTube-Downloads oder MKV-Muxing schlagen fehl;
  `/api/system` meldet fehlendes Tool.
- **Prüfung:**
  1. `/api/system` prüfen: zeigt `ffmpeg`, `ffprobe` und `yt-dlp`-Status.
  2. Im Bare-Metal-Betrieb sicherstellen, dass `PINGUFUNK_FFMPEG_PATH` und
     `PINGUFUNK_FFPROBE_PATH` explizit gesetzt sind (kein `$PATH`-Scan!).
- **Behebung:** Korrekte Binary-Pfade setzen; für `yt-dlp` entweder
  `PINGUFUNK_YTDLP_PATH` leer lassen (automatischer SHA-256-verifizierter
  Download) oder auf ein aktuelles Host-Binary zeigen.

### Playbook 8: PostgreSQL startet unerwartet im Lesemodus (`HTTP 503`)

- **Symptom:** Suche funktioniert, aber Downloads, Settings-Speichern oder
  manuelle Syncs liefern `HTTP 503` („Maintenance: writes disabled“).
- **Ursache:** PostgreSQL startet aus Sicherheitsgründen standardmäßig mit
  `PINGUFUNK_WRITES_ENABLED=0`.
- **Behebung:** Nachdem Schema, `/api/health?mode=ready` und Datenbestand
  geprüft sind, `PINGUFUNK_WRITES_ENABLED=1` explizit in der Umgebung setzen
  und Pingufunk neu starten.

### Playbook 9: Start bricht ab mit `Database configuration unavailable`

- **Symptom:** Container beendet sich unmittelbar beim Start mit
  `ERROR: Database configuration unavailable` (ohne die URL zu drucken).
- **Ursache:** Eine der Fail-Closed-Prüfungen in `scripts/database-config.mjs`
  hat ausgelöst:
  - `DATABASE_URL` **und** `DATABASE_URL_FILE` sind gleichzeitig gesetzt
    (im PostgreSQL-Overlay `DATABASE_URL: !reset null` prüfen!).
  - `DATABASE_URL_FILE` ist ein Symlink, leer, relativ oder unlesbar.
  - `DATABASE_PROVIDER` widerspricht dem URL-Protokoll.
  - Ungültige PG-Query-Parameter (z. B. `pgbouncer=true`,
    ungültiges `sslmode` bzw. `sslmode=prefer` beim Cutover, `connection_limit > 20`).
- **Behebung:** Konfiguration gemäß [database.md](database.md) korrigieren und
  Container neu starten.

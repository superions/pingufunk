<p align="center">
  <img src="public/logo.png" alt="Pingufunk Logo" width="128">
</p>

# Pingufunk

[![License: MIT](https://img.shields.io/badge/License-MIT-orange.svg)](LICENSE)

_Diese README gibt es auch auf [Englisch (English)](README.md)._

Öffentlich-rechtlicher Mediathek-Indexer und Downloader für **Sonarr**, **Radarr** und **Prowlarr**. Pingufunk indiziert deutschsprachige Mediatheken (ARD, ZDF, ARTE, 3sat, ORF, SRF, KiKA, Phoenix u. a.) sowie optionale YouTube-Quellen und stellt standardkonforme Newznab- und SABnzbd-Schnittstellen bereit.

> Pingufunk ist historisch aus RundfunkArr hervorgegangen und wird als eigenständiges Produkt mit klarer **4-Säulen-Architektur** weiterentwickelt. **SQLite und PostgreSQL (18) werden gleichwertig unterstützt** — ohne PostgreSQL-Konfiguration kommt standardmäßig SQLite zum Einsatz.

## Kernarchitektur (4 Säulen)

Pingufunk folgt einer strikten Aufgabentrennung nach KISS: Pingufunk übernimmt **Suche, Metadaten-/Quellen-Anreicherung und Download**, während **Sonarr, Radarr und Prowlarr alleinige Source of Truth** für Bibliotheksbesitz, Qualitätsprofile, Filterung und Import bleiben.

1. **Metadaten-Schicht (`src/metadata/`)** — Quellenunabhängige Fassade über TVDB, TMDB (inkl. persistentem DB-Cache), kuratierte Zuordnungen in `data/shows.json` und Read-Only-Arr-Metadaten. Alle Downloadquellen nutzen exakt dieselbe kanonische Metadaten-Schicht.
2. **Read-Only Arr-Bestands-Snapshot (`src/inventory/`)** — Periodischer reiner Lese-Snapshot überwachter Sonarr-Serien/-Episoden und Radarr-Filme (`ArrSeries`, `ArrEpisode`, `ArrMovie`), kompatibel mit Sonarr v5+ und Radarr v7+ inkl. Per-Row-Fehlerisolation. Die Quellen-Verfügbarkeit wird dynamisch aus `ArrInventory × CatalogueStore × SourceEnrichment` abgeleitet.
3. **Lokaler Mediathek-Katalog & isolierte Sendermodule (`src/catalogue/` + `src/sources/`)**:
   - **Lokaler Mediathek-Katalog:** Streamt täglich `Filmliste-akt.xz` und stündlich `Filmliste-diff.xz` in einen backend-nativen Speicher (`catalogue.sqlite` mit WAL + FTS5 + Video-URL-Indizes unter SQLite bzw. `CatalogueItem` mit deutschem GIN-Volltextindex + Video-URL-Indizes unter PostgreSQL 18) und filtert kurze Clips unter konfigurierbarem Standard `120 s`. Suchen und RSS-Sync laufen lokal in Millisekunden ohne Live-Abhängigkeit von externen Such-APIs.
   - **9 isolierte Sendermodule (`ard`, `zdf`, `arte`, `srf`, `orf`, `kika`, `phoenix`, `youtube`, `generic`):** Laufen hinter einer gemeinsamen Fehler-Firewall mit deklarativen Capabilities, begrenzter Parallelität, Einzel-Timeouts, Pro-Sender-HTTP(S)-Proxys (`ORF`, `SRF`, `YouTube`) und gemeinsamem RFC-8216-HLS-Master-Parser (`src/lib/hls-manifest.ts`), sodass ein defekter Eintrag oder Teilausfall niemals eine gesamte Suche sprengt oder Prowlarr-Cooldowns auslöst.
   - **Persistentes `SourceEnrichment` & Demand-Driven Worker:** Speichert bestätigte Audiosprache, Auflösungs-Buckets (inkl. Cinemascope und 4:3-HD) sowie Fassungs-Flags (`AD`, `OV`, Klare Sprache) und wärmt gezielt nur Kandidaten fehlender überwachter Arr-Titel vor.
4. **Lineare Matching-Pipeline, flaches `JobSpec` & Protokoll-Transporte (`src/matching/`, `src/transports/`)**:
   - **Lineares Matching:** Explizite Programm-/YouTube-Bindung → kanonischer Metadaten-Abgleich (inkl. Mehrteiler `(1/6)` über alle Sender) → Rulesets → neutrale Rohkandidaten. Keine versteckten Titelwort-Filter.
   - **Flaches `JobSpec` (`job_spec_v1`) & parallele Worker:** Drei registrierte Protokoll-Transporte (`mp4`, `hls`, `youtube`) mit getrennt konfigurierbarer Parallelität (`download.parallel.mp4/hls/youtube`), atomarem Dateiabschluss und verlustfreier deutscher Audio-Sprachtag-Korrektur (`ffmpeg`-Stream-Copy bei nachgewiesenem deutschem Ton). Keine Post-Download-Medienprüfungs-Gates.

## Funktionen im Überblick

- **Newznab-kompatibler Indexer** — Funktioniert mit Prowlarr, Sonarr und Radarr (`caps`, `tvsearch`, `movie`, `search`, `t=get`, `t=details`, optionaler `X-Api-Key`- / `apikey`-Schutz).
- **SABnzbd-kompatibler Downloader** — Parallele MP4-, HLS- und YouTube-Worker mit exklusivem DB-Worker-Lease, Queue-Steuerung (`pause`, `resume`, `priority`, `change_cat`, `reorder`, `delete`, Bulk-Aktionen), begrenztem Auto-Retry & Cross-Restart-Resume, globalen Bandbreiten-Limits & Zeitfenstern (`mode=config&name=set_speedlimit`), `fullstatus`, `get_cats`, eigenen Kategorien, DB-only-History-Retention, optionaler automatischer Orphan-Bereinigung und SSRF-freiem `addurl`.
- **Verlustfreies Audio-Tagging, Untertitel, optionales Dual-Audio, Surround & Medien-Metadaten** — Setzt bei nachweislich deutschsprachigem Ton den Sprachtag verlustfrei auf `deu`; lädt TTML-/WebVTT-Untertitel und muxt sie verlustfrei als SRT in MKV bzw. legt sie bei MP4 als Sidecar-`.srt` ab; behält auf Wunsch bei ARD-, ZDF/3sat-, ARTE-, SRF- und ORF-Downloads die verifizierte Originaltonspur als zweite Tonspur bei; unterstützt Opt-in-5.1-Surround-Präferenz, Mehrspur-AD-/Klare-Sprache-Muxing, SSRF-geprüfte MKV-Cover-Art und atomare Kodi-/Jellyfin-/Plex-`.nfo`-Sidecars; prüft freien Speicherplatz vor Transferstart und nutzt begrenzten CDN-Retry samt validiertem `Range`/`If-Range`-Resume.
- **Gleichwertige SQLite- & PostgreSQL-Unterstützung** — Bewusste Backend-Auswahl über `DATABASE_URL` oder `DATABASE_URL_FILE` mit append-only Migrationen pro Provider, ohne stilles Fallback, WAL-sicherem 1-Klick-Online-SQLite-Backup (`GET /api/system/backup`) sowie veröffentlichtem One-Shot-Image `ghcr.io/superions/pingufunk-migrator`.
- **Observability, Match-Debugger, visueller Ruleset-Builder, Setup & Live-Desktop-UI (DE/EN)** — Auto-redaktierender Logger (`LOG_LEVEL`, `LOG_FORMAT=pretty|json`, Request-/Diagnose-Korrelation), Prometheus `/api/metrics`, `X-Pingufunk-Diagnostic-Id`-Abruf (`/api/diagnostics/decisions/[id]`), persistentes redaktiertes Audit-Log (`ActivityEvent`, bis 3.000 Einträge) + schreibfreier Dry-Run-Match-Debugger unter `/logs`, visueller Ruleset-Builder + 110 klonbare gebündelte Rulesets + Muster-Auto-Suggest (`/api/rulesets/suggest`) mit ReDoS-Schutz unter `/rulesets`, geführter Setup-Assistent unter `/setup`, dedizierte UI-Download-API (`/api/downloads`) mit geteiltem 1-Stream-SSE (`/api/events`), Light-/Dark-/System-Theme & DE/EN-Lokalisierung, Verbindungs- & Pro-Sender-Proxy-Tests, 7 Opt-in-Webhook-Alerts mit begrenzten Retries, manueller Sender-Contract-Canary (`./scripts/pf canary-sources`) sowie geheimnisfreies Konfigurations-Backup (`GET /api/settings/export`, `POST /api/settings/import?mode=merge|replace&dryRun=1`).
- **Bestand & Ablauf-Radar (`/shows` & `/`)** — Übersicht aller überwachten fehlenden (sowie Opt-in-`cutoffUnmet`-Upgrade-) Sonarr-Serien und Radarr-Filme mit abgeleiteten Quellen-Badges (_ARD_, _ARTE_, _ZDF_, _SRF_, _ORF_, _KiKA_, _Phoenix_, _YouTube_, _Match blockiert_ oder _nicht gefunden_), `availableUntil`-Ablauf-Radar (`≤ 7 Tage`-Filter & Top-5-Dashboard-Karte), 1-Klick-Direkt-Enqueue und konsolidierter Suche (`/movies` leitet schlank auf `/search?type=movies` um).
- **Optionales YouTube-Quellenregister** — Kanäle sowie Playlist-/Video-Zuordnungen per Web-UI pflegen inkl. kanonischem Zuordnungsbericht, Dual-Audio- & redaktioneller Untertitel-Unterstützung, Request-Pacing sowie Opt-in-Cookies (`O_NOFOLLOW`), PO-Token, Age-Gate und SponsorBlock-Modi.

## Einstieg

### Docker-Compose-Schnellstart (Produktions-Image)

```bash
# Vorgebautes Produktions-Image (ghcr.io/superions/pingufunk:main) starten
# Beim Erststart Opt-in-Migration aktivieren (oder vorab das One-Shot-Target `migrator` ausführen):
PINGUFUNK_AUTO_MIGRATE=1 docker compose up -d
```

- [docker-compose.yml](docker-compose.yml) startet das veröffentlichte Produktions-Image `ghcr.io/superions/pingufunk:main` standardmäßig mit SQLite (für unveränderliche Rollouts ein `sha-<commit>`-Tag oder `@sha256:<digest>` pinnen).
- [docker-compose.postgresql.yml](docker-compose.postgresql.yml) ergänzt den optionalen PostgreSQL-18-Override mit gemounteten Secret-Dateien (startet zunächst im Lesemodus `PINGUFUNK_WRITES_ENABLED=0`).
- [docker-compose.dev.yml](docker-compose.dev.yml) baut Pingufunk direkt aus dem lokalen Checkout zusammen mit isolierten Sonarr-, Radarr- und Prowlarr-Testinstanzen.

### Lokale Entwicklung (Node.js 26 LTS & Yarn 4.19.0)

```bash
yarn install --immutable
./scripts/pf preflight
mkdir -p prisma/data
./scripts/pf db:migrate
./scripts/pf dev
```

Normale App-Starts initialisieren oder migrieren keine Datenbank automatisch, solange im Container kein Opt-in `PINGUFUNK_AUTO_MIGRATE=1` gesetzt ist; Migrationen werden ausdrücklich über `./scripts/pf db:migrate` (bzw. das One-Shot-Target `migrator`) ausgeführt. Details zu SQLite, PostgreSQL, Secret-Files und Migrations-Runbooks stehen in [Datenbankbetrieb & Cutover](docs/operations/database.md).

### Wichtige Umgebungsvariablen

| Variable                                     | Beschreibung                                                                                     | Standard                                    |
| -------------------------------------------- | ------------------------------------------------------------------------------------------------ | ------------------------------------------- |
| `PUID` / `PGID`                              | Benutzer-/Gruppen-ID für Dateiberechtigungen im Container                                        | `1001` (`1000` in Compose)                  |
| `DOWNLOAD_FOLDER_PATH`                       | Fallback-Verzeichnis für fertige Downloads, wenn DB-`download.path` ungesetzt ist                | `<cwd>/downloads` (`/downloads` in Compose) |
| `DOWNLOAD_TEMP_PATH`                         | Verzeichnis für laufende Transfers (`incomplete`)                                                | `$DOWNLOAD_FOLDER_PATH/incomplete`          |
| `DOWNLOAD_FOLDER_PATH_MAPPING`               | Container-zu-Host-Pfadmapping für die SABnzbd-History-Antwort                                    | nicht gesetzt                               |
| `DATABASE_URL_FILE`                          | Absoluter Pfad zu gemounteter Nicht-Symlink-Secret-Datei mit DB-URL                              | nicht gesetzt                               |
| `DATABASE_URL`                               | `file:...` (SQLite) oder `postgresql://...` (PostgreSQL)                                         | lokale SQLite-Datei                         |
| `DATABASE_PROVIDER`                          | Optionale strikte Zusicherung (`sqlite` oder `postgresql`); muss zur URL passen                  | aus URL abgeleitet                          |
| `PINGUFUNK_AUTO_MIGRATE`                     | Opt-in für automatische append-only Migration beim Containerstart (`0` oder `1`)                 | `0`                                         |
| `PINGUFUNK_WRITES_ENABLED`                   | Expliziter Schreibschalter (`0` = strikter Lesemodus / Maintenance)                              | SQLite `1`, PostgreSQL `0`                  |
| `PINGUFUNK_PUBLIC_URL`                       | Optionale öffentliche URL für Newznab-Links, CSRF & `addurl` (eigene Subdomain für Web-UI)       | Request-Origin                              |
| `SHOWS_URL` / `RULESETS_URL`                 | Optionale Opt-in-URLs für externe Show-/Ruleset-Seeds (Standard: lokal gebündelte `data/*.json`) | gebündelte `data/*.json`                    |
| `PINGUFUNK_API_KEY_FILE`                     | Optionale Secret-Datei (`PINGUFUNK_API_KEY`) für Newznab & SABnzbd                               | nicht gesetzt (im LAN offen)                |
| `PINGUFUNK_UI_PASSWORD_FILE`                 | Optionales Web-UI-Passwort (`PINGUFUNK_UI_PASSWORD`) für Browser-Login                           | nicht gesetzt (offen/Forward-Auth)          |
| `PINGUFUNK_FORWARD_AUTH_SECRET_FILE`         | Shared-Proxy-Secret (`X-Pingufunk-Proxy-Secret`) für `X-Forwarded-*` & `Remote-User`             | nicht gesetzt (ignoriert Proxy-Header)      |
| `PINGUFUNK_TOKEN_SECRET_FILE`                | Optionales HMAC-SHA256-Secret für signierte `v2`-Release-Tokens                                  | `PINGUFUNK_API_KEY` bzw. CSPRNG-DB-Key      |
| `PINGUFUNK_WEBHOOK_URL_FILE`                 | Optionale Webhook-URL (`generic`/`ntfy`/`gotify`/`discord`/`telegram`/`pushover`, ohne 3xx)      | nicht gesetzt                               |
| `PINGUFUNK_WEBHOOK_TOKEN_FILE`               | Optionales Bearer- / `X-Gotify-Key`- / Pushover-`<app_token>:<user_key>`-Token                   | nicht gesetzt                               |
| `PINGUFUNK_TVDB_KEY_FILE`                    | Serverseitige Secret-Datei für TVDB API-Key (`PINGUFUNK_TVDB_PIN_FILE` opt.)                     | nicht gesetzt                               |
| `PINGUFUNK_TMDB_READ_TOKEN_FILE`             | Serverseitige Secret-Datei für TMDB Read Access Token                                            | nicht gesetzt                               |
| `PINGUFUNK_SONARR_API_KEY_FILE`              | Serverseitige Secret-Datei für Read-Only Sonarr-Anbindung                                        | nicht gesetzt                               |
| `PINGUFUNK_RADARR_API_KEY_FILE`              | Serverseitige Secret-Datei für Read-Only Radarr-Anbindung                                        | nicht gesetzt                               |
| `PINGUFUNK_SRGSSR_*_FILE`                    | Serverseitige Secret-Dateien für SRG-SSR Consumer Key & Secret (SRF)                             | nicht gesetzt                               |
| `PINGUFUNK_STREAMING_PROXY_URL_FILE`         | Globaler Fallback-HTTP(S)-Proxy (`http(s)://[user:pass@]host:port`)                              | nicht gesetzt                               |
| `PINGUFUNK_PROXY_{ORF,SRF,YOUTUBE}_URL_FILE` | Pro-Sender-HTTP(S)-Proxy-Overrides (ARD/ZDF/ARTE bleiben direkt)                                 | nicht gesetzt                               |
| `PINGUFUNK_YOUTUBE_COOKIES_FILE`             | Optionale pfadbasierte Netscape-`cookies.txt` (`O_NOFOLLOW`) für `yt-dlp`                        | nicht gesetzt                               |
| `PINGUFUNK_YOUTUBE_PO_TOKEN_FILE`            | Optionales YouTube-Proof-of-Origin-Token für `yt-dlp`                                            | nicht gesetzt                               |

Eine vollständige kommentierte Vorlage liegt in [.env.example](.env.example). Alle 19 Server-Secrets verbleiben strikt serverseitig, schlagen bei Fehlkonfiguration fail-closed fehl und werden in Logs, Diagnosen und UI-Antworten automatisch redaktiert. Alle mutierenden Web-UI-APIs prüfen standardmäßig Origin/Host gegen CSRF. Für verifizierte Reverse-Proxy-Forward-Auth (Authelia, Authentik, Traefik) bleibt `PINGUFUNK_UI_PASSWORD_FILE` ungesetzt und `PINGUFUNK_FORWARD_AUTH_SECRET_FILE` wird gesetzt; außerhalb eines vertrauenswürdigen LANs ohne Forward-Auth stets **beide** Secrets (`PINGUFUNK_API_KEY_FILE` und `PINGUFUNK_UI_PASSWORD_FILE`) konfigurieren.

## Sonarr-, Radarr- & Prowlarr-Einrichtung

1. **Indexer (Prowlarr, Sonarr oder Radarr):** _Generic Newznab_-Indexer mit URL `http://<pingufunk-host>:6767/api/newznab` anlegen. Ohne konfiguriertes `PINGUFUNK_API_KEY_FILE` / `PINGUFUNK_API_KEY` genügt ein beliebiger nicht-leerer API-Key; bei gesetztem Key muss exakt derselbe Wert hier und im SABnzbd-Download-Client hinterlegt werden.
2. **Download-Client (direkt in Sonarr und Radarr):** _SABnzbd_-Client mit Host `<pingufunk-host>`, Port `6767` und Kategorie `sonarr` bzw. `radarr` (sowie optionalen eigenen Kategorien aus `/settings`) anlegen. Bei konfiguriertem `PINGUFUNK_API_KEY_FILE` / `PINGUFUNK_API_KEY` denselben API-Key hier eintragen. Prowlarr synchronisiert ausschließlich den Indexer — der Download-Client muss direkt in Sonarr und Radarr konfiguriert werden.

## API-Übersicht

| Bereich        | Endpunkte                                                                                                                                                                                                                                                                                                                         |
| -------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Newznab**    | `GET /api/newznab?t=caps\|tvsearch\|movie\|search\|get\|details`, `/api/newznab/api`, `/api/newznab/fake_nzb_download` (optional `apikey` oder `X-Api-Key`-Header)                                                                                                                                                                |
| **SABnzbd**    | `GET /api?mode=version\|get_config\|get_cats\|fullstatus\|queue\|history\|pause\|resume`, `POST /api?mode=addfile\|addurl&cat=...`                                                                                                                                                                                                |
| **System/Ops** | `GET /api/health?mode=ready`, `GET /api/metrics` (Prometheus), `GET /api/system`, `GET /api/system/backup` (SQLite), `GET/POST /api/system/orphans`, `GET /api/diagnostics`, `GET /api/diagnostics/decisions/[id]`, `POST /api/diagnostics/match-explain`, `GET /api/events` (SSE)                                                |
| **Sync/UI**    | `GET/POST /api/downloads`, `GET /api/inventory?expiringWithinDays=7`, `GET/POST/DELETE /api/rulesets`, `POST /api/rulesets/{test,suggest}`, `POST /api/settings/test-connection`, `GET /api/settings/export`, `POST /api/settings/import?mode=merge\|replace`, `POST /api/notifications/test`, `/api/auth/{login,logout,session}` |

## Projektstruktur

```text
src/
├── metadata/      # Säule 1: TVDB, TMDB, shows.json & Arr-Metadaten-Fassade
├── inventory/     # Säule 2: Read-Only Arr-Snapshots & Arr-Clients
├── catalogue/     # Säule 3a: Lokaler Filmlisten-Parser, Sync & SQLite/PG-Stores
├── sources/       # Säule 3b: 9 isolierte Sendermodule (ard, zdf, arte, srf, orf, kika, phoenix, youtube, generic) + SourceEnrichment
├── matching/      # Säule 4a: Lineare Serien- & Film-Matching-Pipeline, Rulesets & Match-Debugger
├── protocol/      # Säule 4b: Newznab-XML, NZB-Releases & SABnzbd-API
├── downloads/     # Säule 4c: Queue-, History-, Kategorien- & Job-Diagnose-Services
├── orchestration/ # Säule 4d: Quellensuche, YouTube-Orchestrierung & Bestands-Verfügbarkeit
├── transports/    # Säule 4e: Protokoll-Transporte (mp4, hls, youtube)
├── server/        # Download-Worker, Enrichment-Worker, Untertitel, Retention & Orphan-Scanner
├── lib/           # DB-Client, Env-Registry, Errors, API-Client/Handler, JobSpec, Logger, SSE, Auth & Webhooks
└── app/           # Next.js App Router UI & API-Routen
```

## Dokumentation & Mitwirkung

- [Dokumentations-Hub](docs/README.md)
- **Betrieb:** [Deployment](docs/operations/deployment.md) · [Konfiguration](docs/operations/configuration.md) · [Reverse Proxy & SSE](docs/operations/reverse-proxy.md) · [Datenbank & Cutover](docs/operations/database.md) · [Troubleshooting](docs/operations/troubleshooting.md)
- **Entwicklung:** [Architektur](docs/development/architecture.md) · [Sendermodule & Arr](docs/development/providers.md) · [API-Referenz](docs/development/api-reference.md) · [Erweiterungs-Handbuch](docs/development/extending.md) · [Testing & CI](docs/development/testing-and-ci.md) · [ADRs](docs/development/decisions.md)
- [Sicherheitsrichtlinie](SECURITY.md)
- [Changelog](CHANGELOG.md)
- [Marke & Artwork](artwork/README.md)
- [Mitwirken (Contributing)](CONTRIBUTING.md)

### Prüf- und Testbefehle

```bash
./scripts/pf check
./scripts/pf test --tier fast --tier contract --strict
./scripts/pf test --suite database.postgresql --strict   # Isolierte PostgreSQL-18-Integrationssuite inkl. PG-Coverage (Docker)
./scripts/pf test --suite quality.coverage --strict      # V8-Coverage-Thresholds über ganz src/ (inkl. UI & Proxy)
./scripts/pf test --suite ui.e2e --strict                # Desktop-Playwright-E2E gegen das gebaute Standalone-Bundle
./scripts/pf canary-sources                              # Manueller Sender-Contract-Canary
./scripts/pf build
```

## Ursprung & Credits

- [RundfunkArr](https://github.com/rundfunkarr/rundfunkarr) — historischer Ursprung; Pingufunk wird eigenständig weiterentwickelt.
- [PCJones/MediathekArr](https://github.com/PCJones/MediathekArr) — ursprüngliche .NET-Inspiration.
- Veröffentlicht unter der [MIT-Lizenz](LICENSE).

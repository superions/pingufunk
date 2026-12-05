# Pingufunk Architektur

Pingufunk ist ein eigenständiger Mediathek-Indexer und Downloader für Sonarr,
Radarr und Prowlarr (historisch aus RundfunkArr hervorgegangen). Das System folgt
einer strikten **4-Säulen-Architektur** nach KISS: Pingufunk übernimmt
**Suche, Metadaten-/Quellen-Anreicherung und Download** — Filter- und
Import-Hoheit verbleiben bei Sonarr, Radarr und Prowlarr.

## Die 4 Säulen

1. **Säule 1 — Metadaten-Schicht (`src/metadata/`):**
   Quellenunabhängige Fassade über TVDB, TMDB (inkl. persistentem DB-Cache
   `TvdbSeries`/`TvdbEpisode`/`TmdbMovie`), kuratierte Bindungen in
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
   - **5 isolierte Sendermodule** (`ard/`, `arte/`, `srf/`, `youtube/`, `generic/`)
     hinter einer gemeinsamen Fehler-Firewall.
   - **Persistentes `SourceEnrichment`** + **Demand-Driven Enrichment-Worker**,
     der lokal `ArrInventory` × `CatalogueStore` (+ SRF/YouTube) abgleicht und
     gezielt nur relevante Treffer vorwärmt.
4. **Säule 4 — Protokoll, Matching & Transport (`src/matching/`, Newznab/SAB, `src/transports/*`):**
   - Eine lineare, sender-agnostische Matching-Pipeline (`src/matching/{pipeline,series,movies,title-normalize}.ts`)
     ohne versteckte Titelwort-Filter und ohne altes `tv-search-delivery`-Journal.
   - Dünnes Newznab-/SAB-Interface (`src/services/release-title.ts`,
     `src/services/newznab-xml.ts`, erhaltene Endpunkte, Kategorien, GUIDs,
     Downloadpfade und gespeicherte Einstellungen) inkl. auto-redaktierendem
     Logger (`src/lib/logger.ts`) und Live-Diagnose-Ringpuffer (`/logs`).
   - Flaches `JobSpec` (`src/lib/job-spec.ts`, `schema: "job_spec_v1"`) mit
     schlankem Lese-Adapter für historische `v1`–`v7`-Queue-/History-Zeilen und
     3 isolierten Transport-Modulen (`src/transports/{dispatch,mp4,hls,hls-downloader,youtube,programme}.ts`,
     getrennt von `src/server/ytdlp-binary.ts` und `src/sources/youtube/metadata.ts`).

## Download-Abschluss, Audio-Tagging & Job-Diagnose

- **Keine Post-Download-Medienprüfung:** Pingufunk führt nach dem Transfer keine
  `ffprobe`-Laufzeit-/Auflösungs-Gates (`file_changed`) mehr aus; die
  Qualitäts- und Laufzeitprüfung erfolgt vor dem Enqueue bzw. durch Sonarr/Radarr.
- **Verlustfreie Audio-Sprachtag-Korrektur:** Nachweislich deutschsprachige
  MP4/MKV-Dateien mit fehlendem oder `und`-Sprachtag werden verlustfrei per
  `ffmpeg`-Stream-Copy auf `deu` umgeschrieben (`src/server/audio-language.ts`).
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

## Worker-Ownership, Readiness & Einstellungen

- Ein aktiver Prozess hält einen exklusiven DB-Lease (`worker-lease.ts`), sodass
  parallele Repliken nicht denselben Download-Bestand gleichzeitig bearbeiten.
- `PINGUFUNK_WRITES_ENABLED=0` startet die Anwendung strikt im Lesemodus
  (keine DB-Schreibzugriffe bei Suchen, Caches oder Hintergrund-Syncs).
- `/api/health?mode=ready` meldet Prozess- und DB-Bereitschaft; laufende
  Katalog- oder Bestands-Syncs blockieren die Container-Readiness nicht.
- Alle Geheimnisse (API-Keys, Tokens, `DATABASE_URL`, Proxy-URLs) liegen
  ausschließlich serverseitig (`*_FILE` unterstützt) und werden im Logger und
  in API-Antworten automatisch redaktiert.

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

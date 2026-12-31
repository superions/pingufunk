# Architektur-Entscheidungen (ADRs)

Kompakte Dokumentation der acht tragenden Architektur-Entscheidungen von
Pingufunk im Format _Kontext / Entscheidung / Konsequenzen_.

---

## ADR-01: Single-Replica-Betrieb mit exklusivem `WorkerLease`

- **Kontext:** Pingufunk führt Downloads, FFmpeg-Postprocessing und periodische
  Hintergrund-Syncs im selben Node.js-Prozess aus. Mehrere konkurrierende
  Container gegen dieselbe Datenbank würden Downloads doppelt starten und
  Staging-Dateien beschädigen.
- **Entscheidung:** Pingufunk unterstützt genau **eine schreibende Instanz** pro
  Datenbank und sichert diese über einen exklusiven, zeitbegrenzten DB-Lease
  (`Config["internal.workerLease.v1"]` in `src/server/worker-lease.ts`) mit
  Heartbeat ab.
- **Konsequenzen:** Klare Ownership für Dateisystem, Bandbreiten-Pacer und
  SSE-Hub ohne externen Broker (kein Redis/RabbitMQ). PostgreSQL allein macht
  die In-Process-Download-Queue nicht multi-replica-fähig; Skalierung erfolgt
  über parallele Transport-Lanes (`download.parallel.mp4/hls/youtube`).

---

## ADR-02: Gleichwertiges Dual-Backend (SQLite & PostgreSQL 18) via Prisma 7

- **Kontext:** Einzel-Host-Homelabs bevorzugen wartungsfreies SQLite, größere
  oder bestehende PostgreSQL-Umgebungen erwarten zentrale PostgreSQL-Backups und
  höhere Nebenläufigkeit.
- **Entscheidung:** SQLite und PostgreSQL 18 werden gleichwertig über Rust-freie
  Prisma-7-Driver-Adapter (`@prisma/adapter-better-sqlite3` und
  `@prisma/adapter-pg`) und zwei strikt getrennte, append-only Migrationsketten
  unterstützt. Der Provider wird deterministisch aus `DATABASE_URL` /
  `DATABASE_URL_FILE` abgeleitet — ohne stilles Fallback.
- **Konsequenzen:** Jede Schema-Änderung pflegt beide Schemas und beide
  Migrationsketten (verifiziert durch `db-schema.test.ts` + SQLite- und
  PG-Integrationstests). Betreiber wechseln niemals versehentlich das Backend.

---

## ADR-03: Separates `catalogue.sqlite` (WAL + FTS5) vs. PG-GIN-Tabellen

- **Kontext:** Die tägliche MediathekView-Filmliste umfasst hunderttausende
  Zeilen. Ein Voll-Import in dieselbe SQLite-Hauptdatei würde aktive Downloads,
  Queue-Schreibzugriffe und Web-UI-Anfragen blockieren und Backups aufblähen.
- **Entscheidung:** Unter SQLite liegt der lokale Katalog in einer separaten,
  rekonstruierbaren Datei `catalogue.sqlite` (`node:sqlite`, WAL, FTS5,
  Video-URL-B-Tree-Indizes). Unter PostgreSQL nutzt der Katalog native Tabellen
  (`CatalogueItem` + `CatalogueSyncState`) mit deutschem GIN-Volltextindex und
  identischen B-Tree-Video-URL-Indizes.
- **Konsequenzen:** Millisekundenschnelle lokale Suchen ohne externe API-Aufrufe,
  keine Schreibsperren auf operativen Tabellen unter SQLite und schlanke
  operative Backups (da der Katalog vollständig rekonstruierbar ist).

---

## ADR-04: Verzicht auf Post-Download-`ffprobe`-Qualitäts-Gates

- **Kontext:** Historische Post-Download-Validierungen (`file_changed`) über
  `ffprobe` führten zu falsch-positiven Abbrüchen bei legitimen ÖR-Schnittfassungen
  und verdoppelten die Qualitätsprüfung von Sonarr und Radarr.
- **Entscheidung:** Pingufunk validiert Laufzeit, Auflösung und Sprachfakten
  **vor** dem Enqueue über `SourceEnrichment` und Metadaten; nach dem Transfer
  erfolgen ausschließlich Staging-Integritätsprüfung (reguläre Datei > 0 Bytes),
  verlustfreies Audio-Tagging (`deu`), optionales Untertitel-/Dual-Audio-Muxing
  und atomares Verschieben.
- **Konsequenzen:** Klare Aufgabentrennung: Sonarr und Radarr bleiben alleinige
  Instanz für Import- und Qualitätsprofile; Downloads scheitern nicht erst nach
  vollständigem Transfer an redundanten Post-Gates.

---

## ADR-05: 4-Säulen-KISS & dauerhafte Auflösung von `src/services/`

- **Kontext:** Eine flache `src/services/`-Ablage fördert zyklische Abhängigkeiten
  zwischen Metadaten, Sendern, Matching, Protokoll und Download-Workern.
- **Entscheidung:** Die Codebasis ist in 4 fachliche Säulen und 15 gerichtete
  Schichten gegliedert; `src/services/` ist dauerhaft aufgelöst.
  `scripts/tooling/verify-architecture-boundaries.mjs` erzwingt positive
  `ALLOWED_TARGETS` ohne Ausnahmen sowie Schicht- und Datei-Zyklenfreiheit in
  jedem `./scripts/pf check`-Lauf.
- **Konsequenzen:** Jede Änderung hat genau einen fachlichen Owner; ungewollte
  Querverbindungen (z. B. `metadata -> inventory` oder private
  `@sources/ard/*`-Imports außerhalb `src/sources/`) scheitern sofort in CI.

---

## ADR-06: Fail-Closed-Sprachpolitik ohne versteckte Titelwort-Blacklists

- **Kontext:** Mediatheken mischen deutsche Standardfassungen mit Originalton,
  Audiodeskription, Gebärdensprache und unklarem Altbestand. Heuristische
  Wort-Blacklists verschlucken legitime Sendungen und liefern bei unbekannten
  Formulierungen falsche `GERMAN`-Tags an Sonarr/Radarr.
- **Entscheidung:** `GERMAN` wird ausschließlich bei nachgewiesener deutscher
  Tonspur vergeben (Fail-Closed). Zusätzliche Fassungen (`OV`, `OmU`, `AD`,
  `DGS`, `Klare Sprache`, `Altbestand`) werden explizit über `LanguagePolicy`
  gesteuert und niemals über versteckte Titelwort-Filter unterdrückt.
- **Konsequenzen:** Hohe Verlässlichkeit für automatische Arr-Grabs; alle
  Ablehnungsgründe sind im Match-Debugger (`/logs`) transparent nachvollziehbar.

---

## ADR-07: Gebündeltes `ffmpeg`-APK, expliziter Pfad & transparente Seed-Egress-Politik

- **Kontext:** Automatisches Nachladen unverifizierter Binaries zur Laufzeit
  verletzt Integritätsanforderungen (CWE-494), und unklare `$PATH`-Funde
  erschweren reproduzierbare Bare-Metal-Setups.
- **Entscheidung:** Der Container baut `ffmpeg`/`ffprobe` reproduzierbar im
  `media-tools`-Stage (Alpine), bündelt ein SHA-256-verifiziertes `yt-dlp`-Binary
  und setzt explizite Pfade (`PINGUFUNK_FFMPEG_PATH`, `PINGUFUNK_FFPROBE_PATH`);
  Pingufunk lädt niemals unverifizierte FFmpeg-Binaries nach und scannt kein
  `$PATH`. Sowohl `data/rulesets.json` als auch `data/shows.json` sind
  standardmäßig lokal im Image gebündelt (`RULESETS_URL` und `SHOWS_URL` sind
  strikter Opt-in mit sicherem Offline-Fallback).
- **Konsequenzen:** Deterministische Medienverarbeitung im Container und auf
  Bare-Metal, nachvollziehbares Egress-Verhalten und robuste Offline-Fähigkeit.

---

## ADR-08: Ablehnung DRM-/Login-gebundener Nicht-Filmlisten-Plattformen (Gate G3)

- **Kontext:** Im Rahmen von `R5.3b` wurde geprüft, ob externe
  Nicht-Filmlisten-Plattformen (`Play Suisse`, `ServusTV On`; `Joyn`/`RTL+`
  bereits vorab wegen Widevine-DRM ausgeschlossen) als optionale
  Sendermodule angebunden werden sollen.
- **Entscheidung:** `Play Suisse` (Account-Login via `sso.srgssr.ch` +
  Widevine-/FairPlay-DRM) und `ServusTV On` (hohe DRM-Quote, fehlende stabile
  secret-freie Public-API) werden dokumentiert ausgeschlossen. Pingufunk
  konzentriert sich auf freie, secret-frei oder über dokumentierte
  Nutzer-Credentials ansprechbare ÖR-Mediatheken und kuratierte YouTube-Quellen
  (9 isolierte Sendermodule inkl. `KiKA`, `Phoenix` und `SRG-SSR` `SRF`/`RTS`/`RSI`/`RTR`).
- **Konsequenzen:** Keine fest einkodierten Plattform-Secrets, kein DRM-Bypass,
  keine fragilen Scraper und geringe Wartungsfläche.

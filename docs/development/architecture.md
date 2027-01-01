# Pingufunk Architektur & Domänen-Invarianten

Pingufunk ist ein eigenständiger Mediathek-Indexer und Downloader für Sonarr,
Radarr und Prowlarr. Das System folgt einer streng gerichteten
**4-Säulen-Architektur** nach KISS:

- **Pingufunk** verantwortet **Suche, Metadaten-/Quellen-Anreicherung und Download**.
- **Sonarr, Radarr und Prowlarr** bleiben alleinige _Source of Truth_ für
  Bibliotheksbesitz, Überwachung, Qualitätsprofile und Import.

---

## 1. Die 4 Säulen & der zyklenfreie 15-Schichten-DAG

Die historische Schatten-Schicht `src/services/` ist endgültig aufgelöst.
`scripts/tooling/verify-architecture-boundaries.mjs` (`architecture.guard` in
`./scripts/pf check` und CI) erzwingt positive `ALLOWED_TARGETS` für alle 15
Nicht-`app`-Schichten bei **0 Pfad-Ausnahmen** sowie vollständige Schicht- und
Datei-Zyklenfreiheit per DFS.

```mermaid
flowchart TD
  types["types (Basis-Typen)"]
  lib["lib (Node-freie Verträge, DB, Logger, Auth, Env)"]

  subgraph P1["Säule 1: Metadaten"]
    metadata["metadata (TVDB, TMDB, shows.json, Arr-Fassade)"]
  end

  subgraph P2["Säule 2: Bestand"]
    inventory["inventory (Read-Only Arr-Snapshots & Clients)"]
  end

  subgraph P3["Säule 3: Katalog & Quellen"]
    catalogue["catalogue (Filmliste-Parser, Sync, SQLite/PG Stores)"]
    sources["sources (7 Sendermodule hinter registry.ts + SourceEnrichment)"]
  end

  subgraph P4["Säule 4: Matching, Protokoll, Downloads & Transport"]
    matching["matching (Lineare Pipeline, Rulesets, Match-Debugger)"]
    orchestration["orchestration (Suche, RSS, Availability, YouTube)"]
    transports["transports (MP4, HLS, YouTube, FFmpeg, Retry/Resume)"]
    server["server (Worker-Lease, Supervisor, Job-Runner, Subtitles, Retention)"]
    downloads["downloads (Queue, History, Kategorien, Job-Diagnose)"]
    protocol["protocol (Newznab-XML, NZB-Token, SABnzbd-API)"]
  end

  subgraph UI["Desktop-UI-Schichten"]
    contexts["contexts"]
    hooks["hooks"]
    components["components"]
  end

  app["app (Next.js App Router: UI-Seiten & 32 API-Routen)"]

  lib --> types
  metadata --> lib
  catalogue --> lib
  inventory --> metadata
  sources --> metadata
  matching --> metadata
  matching --> catalogue
  matching --> inventory
  matching --> sources
  orchestration --> matching
  transports --> sources
  server --> orchestration
  server --> transports
  downloads --> orchestration
  downloads --> server
  protocol --> orchestration
  protocol --> downloads
  contexts --> lib
  hooks --> contexts
  components --> hooks
  app --> protocol
  app --> server
  app --> components
```

### Schichten-Kapselung

- Alle Unterverzeichnisse unter `src/sources/*/` (derzeit die 7 privaten
  Sendermodul-Ordner `ard`, `zdf`, `arte`, `srf`, `orf`, `youtube`, `generic`,
  dynamisch erkannt durch `architecture.guard`) dürfen außerhalb von
  `src/sources/**` niemals direkt importiert werden — der einzige Einstieg
  sind `src/sources/registry.ts` und die Top-Level-Fassaden (`enrichment-store.ts`,
  `enrichment-renditions.ts`, `facts-hydration.ts`, `batch-enrichment.ts`,
  `hls-audio-classify.ts`, `canary.ts`, `types.ts`).
- Client-sichere Shared-Module (`src/lib/{env,errors,api-client,settings-schema,notification-format-meta}.ts`,
  `src/sources/types.ts`) enthalten strikt **0** Node-Builtins, Server-Logger
  oder Dateisystem-Imports.

---

## 2. Zentrale Datenflüsse

### A. Newznab-Suche → Lineares Matching → Demand-Enrichment

```mermaid
sequenceDiagram
  participant Arr as Sonarr / Radarr / Prowlarr
  participant Proto as protocol/newznab
  participant Meta as metadata & inventory
  participant Cat as catalogue & sources
  participant Match as matching/pipeline
  participant Enrich as SourceEnrichment + Worker

  Arr->>Proto: GET /api/newznab?t=tvsearch|movie|search
  Proto->>Meta: Kanonische Serien-/Film-Metadaten + Arr-Snapshot
  Proto->>Cat: Lokale Suche in CatalogueStore (+ optional SRF/YouTube)
  Cat-->>Proto: Kandidaten mit warmen SourceEnrichment-Fakten
  Proto->>Match: Stufe 1 Bindings -> Stufe 2 Kanonisch -> Stufe 3 Rulesets -> Stufe 4 Roh
  Match->>Enrich: Begrenzte Live-Anreicherung + Hintergrund-Demand-Queue
  Enrich-->>Match: Verifizierte Sprache, Auflösung, Fassungsflags
  Match-->>Proto: Gefilterte Releases nach LanguagePolicy
  Proto-->>Arr: Newznab XML mit zustandslosem t=get Token
```

### B. SABnzbd-Enqueue → `WorkerLease` → Transport → Atomarer Abschluss

```mermaid
sequenceDiagram
  participant Client as Sonarr / Radarr / Web-UI
  participant Sab as protocol/sab-api & downloads
  participant Lease as server/worker-lease
  participant Runner as server/worker/job-runner
  participant Trans as transports (mp4/hls/youtube)
  participant Post as Postprocessing & Completion

  Client->>Sab: POST /api?mode=addfile|addurl (oder /api/downloads)
  Sab->>Sab: JobSpec (job_spec_v1) + EnqueueIntent atomar speichern
  Lease->>Runner: Exklusiver DB-Lease aktiv -> Slot in Transport-Lane starten
  Runner->>Trans: Disk-Space-Guard -> Transfer mit Retry/Resume & Bandwidth-Pacer
  Trans-->>Runner: Geprüftes Staging-Artefakt (kein Symlink, > 0 Bytes)
  Runner->>Post: Optional MKV-Remux, deutsches Audio-Tagging, SRT-Untertitel, Dual-Audio
  Post->>Post: Atomarer Move in Zielordner -> DB-Status completed unter Lease
```

### C. Hintergrund-Syncs & Wartungsschleifen

```mermaid
flowchart LR
  Boot["instrumentation.ts (nur bei WRITES_ENABLED=1 & BOOT_QUEUE=1)"]
  Worker["Download-Supervisor (MP4/HLS/YouTube-Lanes unter WorkerLease)"]
  CatLoop["Katalog-Sync: Filmliste-akt täglich + diff stündlich"]
  InvLoop["Arr-Inventory-Sync: Read-Only Snapshot (Default 15 Min)"]
  EnrichLoop["Demand-Enrichment-Worker: fehlende Arr-Titel vorwärmen"]
  ExpiryLoop["Unabhängiges 60-Min-Intervall: Ablauf-Benachrichtigungen"]
  RetLoop["6-Stunden-Scheduler: DB-only History-Retention"]
  YTL["Optionaler YouTube-Registry-Refresh"]

  Boot --> Worker
  Boot --> CatLoop
  Boot --> InvLoop
  Boot --> EnrichLoop
  EnrichLoop --> ExpiryLoop
  Boot --> RetLoop
  Boot --> YTL
```

Bei einem Teilfehler während des Server-Starts rollt `src/instrumentation.ts`
bereits gestartete Subsysteme deterministisch in umgekehrter Reihenfolge zurück.

---

## 3. Domänen-Glossar & Invarianten-Katalog

| Begriff / Invariante                  | Owner                                                                         | Verbindliche Garantie                                                                                                                                                                                                                          |
| ------------------------------------- | ----------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **`JobSpec` (`job_spec_v1`)**         | `src/lib/job-spec.ts`                                                         | Flache, typisierte Transfer-Spezifikation (`transport`, `audioLanguage`, `youtubeRef`, `programmeBinding`). Ein Lese-Adapter erhält historische Queue-/History-Zeilen.                                                                         |
| **`WorkerLease`**                     | `src/server/worker-lease.ts`                                                  | Exklusiver DB-Lease mit Heartbeat und Sicherheitsmarge; verhindert parallele Doppelverarbeitung durch zwei Prozesse.                                                                                                                           |
| **`WriteGate`**                       | `src/lib/write-gate.ts`                                                       | `PINGUFUNK_WRITES_ENABLED=0` erzwingt strikten Lesemodus ohne DB-Schreibzugriffe, Hintergrund-Syncs oder Worker-Boot.                                                                                                                          |
| **`EnqueueIntent`**                   | `src/downloads/enqueue-intent.ts`                                             | Idempotente Enqueue-Quittungen (`X-Pingufunk-Enqueue-Key`) gegen Doppel-Einreihungen bei Client-Retries.                                                                                                                                       |
| **`SourceEnrichment`**                | `src/sources/enrichment-store.ts`                                             | Persistenter Quellen-Cache (Sprache, Auflösung, Fassungen, `availableUntil`, `resolvedUrl`-Alias, Negativ-Cooldown ≥ 60 s).                                                                                                                    |
| **`urlIdentityHash`**                 | `src/sources/enrichment-store.ts`                                             | Stabile URL-Identität ohne kurzlebige Query-Tokens; Grundlage für Cache-Treffer und Multi-Slot-Deduplizierung.                                                                                                                                 |
| **`HttpRequestBudget`**               | `src/lib/fetch-retry.ts` (`src/types/budget.ts`)                              | Begrenzt externe HTTP-Abrufe und Laufzeit pro Suche/RSS-Lauf, damit Teilausfälle keine HTTP-503-Kaskaden auslösen.                                                                                                                             |
| **`DecisionDiagnostics`**             | `src/lib/decision-diagnostics-runtime.ts`                                     | Kompakte Entscheidungs- und Ablehnungsbilanz pro Suche für Live-Aktivität (`/logs`) und Dry-Run-Match-Debugger.                                                                                                                                |
| **Fail-Closed-Sprachpolitik**         | `src/lib/language-policy.ts`                                                  | `GERMAN` wird ausschließlich bei belastbarem Sprachnachweis vergeben. OV, OmU, AD und Gebärdensprache sind standardmäßig aus (`false`); Klare Sprache und Altbestand sind standardmäßig aktiv (`true`). Keine versteckten Wort-Blacklists.     |
| **Bestandsparität (`match_blocked`)** | `src/orchestration/{availability,episode-availability,movie-availability}.ts` | `/shows` nutzt dieselbe Matching-/Sequel-/Laufzeit-Logik wie Newznab. Blockierte Treffer melden den exakten Grund (`topic_mismatch`, `year_conflict`, `runtime_mismatch`, `runtime_missing`, `identity_unverified`) ohne falsches Ablaufdatum. |
| **Process Singleton & DB-Identität**  | `src/lib/{process-singleton,database-identity}.ts`                            | Next.js-Chunk-übergreifende Singletons liegen über `globalThis` und setzen sich bei Wechsel der DB-Identität automatisch zurück.                                                                                                               |
| **Einheitlicher API-Vertrag**         | `src/lib/{errors,api-handler,api-client}.ts`                                  | `PingufunkError` (mit `code`, `httpStatus`, `safeMessage`), `withApiHandler` (CSRF, Write-Gate, Fehler-Redaktion) und clientseitiges `apiFetch` / `apiFetchResponse`.                                                                          |
| **Server-/Client-Grenze**             | `next.config.ts`, `src/proxy.ts`, `architecture.guard`                        | Secrets, DB-Zugriffe und Identitätsentscheidungen bleiben serverseitig (`"use client"`-Server-Import-Guard); 6 HTTP-Security-Header (inkl. CSP & konditionalem HSTS) + Origin/Host-CSRF-Guard schützen alle Browser-Routen.                    |

---

## 4. Quantitative Bestandsinvarianten & Schutzgrenzen

Dieser Abschnitt ist Bestandteil der verbindlichen Bestandsarchitektur und muss
bei jeder architektur- oder kapazitätsrelevanten Änderung im selben Commit
fortgeschrieben werden (siehe
[TODO-Authoring-Skill](../../.agents/skills/pingufunk-agentic-todo-authoring/SKILL.md)):

| Bereich                                 | Aktiver Bestand & Schutzgrenze                                                                                                                                                                                                                                                                                                                                                     | Konsequenz für Änderungen                                                                                                                                                                                                                                                            |
| --------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **Katalog-Hot-Table (`CatalogueItem`)** | ~600.000+ Zeilen (~1,44 GB PG-Gesamtgröße nach Index-Kompaktierung `20261227200000` und FTS-Parität `20270102000000`), `fillfactor = 80` (HOT-Updates bei täglichen Full-Syncs), 3 kompakte partielle `md5(...)`-URL-B-Trees, 1 sprachneutraler `simple`-GIN-Volltextindex über `pingufunk_fold_search(...)` (0 Stopwords, 0 Extensions); `NOSUPERUSER` (kein `CREATE EXTENSION`). | Keine Voll-Tabellen-`UPDATE`s oder schweren synchronen GIN-Neubauten im Container-Boot (`PINGUFUNK_AUTO_MIGRATE`); keine redundanten Textspalten oder Zusatz-GIN-Indizes für ungenutzte Felder; Schema-Änderungen nur mit explizitem Entscheidungsgate und Laufzeit-/Größenrechnung. |
| **Pool-, Timeout- & Boot-Budgets**      | PG-Standardpool `connection_limit = 5`, `socket_timeout = 30 s` (`scripts/database-config.mjs`); Docker-`HEALTHCHECK` (`start-period=10s`, `interval=30s`, `retries=3` → ~100 s Boot-Fenster); `scripts/database-migrate.mjs` 120 s Timeout.                                                                                                                                       | Parallele Katalog-/Availability-Abfragen dürfen den 5er-Pool nicht aushungern (Health-Probes bleiben unter 3 s); langlaufende DDL gehört nicht in unbegrenzte Einzeltransaktionen im App-Start.                                                                                      |
| **Reverse-Proxy- & Origin-Topologie**   | Installationen hinter Reverse Proxys können eine interne Container-/Overlay-HTTP-URL in `PINGUFUNK_PUBLIC_URL` für Arr-NZB-Links parallel zu einem externen HTTPS-Browser-Origin betreiben. Next.js 16.5 setzt `request.nextUrl.protocol` serverseitig vor `src/proxy.ts`.                                                                                                         | Änderungen an `src/proxy.ts`, `src/lib/ui-auth.ts` und `src/lib/csrf-guard.ts` müssen diesen Dual-Origin-Betrieb erhalten und gegen den echten Next.js-Server geprüft werden (nicht nur gegen synthetische `NextRequest`-Unit-Mocks).                                                |
| **Dateisystem- & Container-Vertrag**    | Downloads und DB-Volumes können auf Netzwerklaufwerken (NFS/SMB) mit explizitem `PUID`/`PGID` liegen; `scripts/download-directories.mjs` fasst bestehende Verzeichnisrechte nicht an; kein `chown -R` auf bestehende Volumes.                                                                                                                                                      | Orphan-Scanner, Resume-Staging und Move-Logik müssen strikt auf Pingufunk-eigene Pfade begrenzt bleiben und Cross-FS-/SMB-Fehler sauber behandeln.                                                                                                                                   |
| **Gebündelte Bestandsdaten**            | `data/rulesets.json` (110 Einträge) und `data/shows.json` sind reale Bestandsartefakte im Image.                                                                                                                                                                                                                                                                                   | Jede Schema- oder Parser-Verschärfung (z. B. Zod `.strict()`) muss gegen **alle** realen Einträge dieser Dateien geprüft werden — nicht nur gegen eine synthetische Fixture.                                                                                                         |
| **Reale Aufrufer (KISS)**               | 34 API-Routen, 45 DB-Settings, 7 isolierte Sendermodule, 15 gerichtete Schichten (`0` Ausnahmen in `architecture.guard`).                                                                                                                                                                                                                                                          | Audit-Befunde auf ungenutzten Typfeldern/Optionen (0 reale Aufrufer) werden entfernt statt durch neue Indizes oder Subsysteme ausgebaut.                                                                                                                                             |

---

## 5. Laufzeit- & Plattform-Stack

- **Runtime & Paketmanager:** Node.js 26 LTS (`.node-version`), Yarn `4.19.0`
  (im Repository gepinnt), zentraler CLI-Wrapper `./scripts/pf`.
- **Web & UI:** Next.js `16.5` (App Router, Standalone-Ausgabe, React Compiler
  `reactCompiler: true`), React `19.3`, Tailwind CSS `4.3` (CSS-first),
  desktop-zentrierte UI.
- **Persistenz:** Prisma `7.10.1` (`prisma-client`, Rust-frei) über
  `scripts/create-prisma-client.mjs` mit `@prisma/adapter-pg` (PostgreSQL 18)
  und `@prisma/adapter-better-sqlite3` (SQLite) sowie separatem
  `catalogue.sqlite` via `node:sqlite`.
- **Qualität & Tests:** TypeScript `7` (`tsgo`), Oxlint (`--deny-warnings`) +
  `oxlint-tsgolint`, Knip `6` (`exports` & `types`), Prettier `3.10`,
  Vitest `5` (5 Projekte inkl. `unit-ui` unter `happy-dom` und V8-Coverage)
  sowie Domänen-Test-Matrix unter `test-matrix/`.

# Pingufunk: Code-Exzellenz, Erweiterbarkeit & 10/10 Dokumentation (Phasen-TODOs)

> **Status: GEPLANT (Nachfolgevertrag nach `todo/systematic-matching-and-enrichment.md`, vollständig abgeschlossen)**
> Gültig gegen den aktuellen Stand von `origin/main` (bewusst ohne
> festgeschriebene Commit-SHAs). Der Vorgängervertrag
> `todo/systematic-matching-and-enrichment.md` (`S1.1`–`S4.2`) ist vollständig
> abgeschlossen; `E0.1` schaltet diesen Vertrag direkt auf `Status: AKTIV` und
> aktualisiert `AGENTS.md` sowie die Status-Banner aller 6 abgeschlossenen
> Vorgänger.

Dieses Dokument ist der umfassende, codeverankerte Phasenvertrag, um Pingufunk
bei **Codequalität, Wartbarkeit, Erweiterbarkeit sowie Entwicklungs- und
Betriebsdokumentation** systematisch auf **9–10/10** zu heben — streng nach
KISS, in fein geschnittenen 1-Commit-Arbeitspaketen, ohne Big-Bang-Risiko und
bei vollem Erhalt aller bestehenden Produkt-, Sicherheits- und
Dual-Backend-Verträge.

---

## Gemeinsame Leitlinien, Nutzerentscheidungen und Abnahmepolitik

- **Bestätigte Zielsetzung (2026-12-26):**
  - **KISS & pragmatische Exzellenz statt Abstraktions-Theater:** Jede
    Abstraktion (`createProcessSingleton`, `env.ts`, `SourceModule`-Capabilities,
    `TRANSPORT_REGISTRY`, `NOTIFICATION_FORMAT_REGISTRY`, `withApiHandler`,
    `apiClient`) wird **ausschließlich gemeinsam mit ihren realen Consumern**
    eingeführt — keine spekulativen Frameworks, keine generischen Plugin-Loader
    ohne Abnehmer.
  - **Keine unnötige Pfad-Churn-Explosion:** Die 23 geschützten
    Container-/Migrationsskripte unter `PROTECTED_RUNTIME_SCRIPTS`
    (`scripts/tooling/forbid-legacy-tooling.mjs`) und die bewährte
    `src/lib/`-Importbasis bleiben an ihren stabilen Pfaden.
  - **Bewusste Ausschlüsse:**
    - **Kein** Multi-Replica-Queue-Umbau (In-Process-Worker + exklusiver
      `WorkerLease` bleibt bewusste Produktarchitektur).
    - **Kein** UI-i18n-Framework (Web-UI bleibt einheitlich deutsch; verbliebene
      englische Überschriften/Meldungen werden auf konsistentes Deutsch
      bereinigt).
    - **Keine** neue Arr-Eigenverwaltung (Sonarr, Radarr und Prowlarr behalten
      die alleinige _Source of Truth_).
    - **Keine** neuen Produkt-Features oder neue UI-Hauptseiten; ausschließlich
      Qualitäts-, Wartbarkeits-, Erweiterbarkeits-, Test- und
      Dokumentations-Härtung.
- **Architektur-, Größen-, Bundle- & Null-Leichen-Regel:**
  - `src/services/` bleibt dauerhaft aufgelöst;
    `scripts/tooling/verify-architecture-boundaries.mjs` (`architecture.guard`)
    wird in `E2.1`–`E2.3` auf **alle** Layer samt File-/Layer-DFS-Zyklusdetektor
    und Verbot privater Sendermodul-Unterordner-Importe verschärft.
  - **Next.js Server-/Client-Bundle-Grenze:** Kein Modul mit Node-APIs
    (`node:fs`, `node:crypto`, Prisma, `logger.ts`, Server-Secrets,
    `sourceModules`) darf transitiv in `"use client"`-Dateien oder
    client-importierte Module (`settings-schema.ts`, `sources/types.ts`)
    gezogen werden. Reine Client-Metadaten liegen strikt in Node-freien Modulen.
  - Knip 6 (`code.dead-code`) wird ab `E2.4` inklusive `exports` und `types`
    auf **0 Verstöße** gehalten.
  - **Ehrliche ~450-LOC-Richtgrenze:** Alle geänderten/neuen
    Produktionsdateien und alle entflochtenen Orchestrator-/UI-Hotspots liegen
    ≤ 450 LOC. Bewusste, dokumentierte KISS-Ausnahmen (nicht durch diesen
    Vertrag umgebaut) bleiben reine Datentabellen (`src/lib/languages.ts`),
    zusammenhängende Binär-/Stream-/Dokument-Parser
    (`src/lib/mp4-audio-language.ts`, `src/catalogue/filmliste-parser.ts`,
    `src/sources/zdf/document.ts`) sowie die zwei kohäsiven Store-/Sync-Module
    knapp über 450 LOC (`src/inventory/store.ts` 476 LOC, `src/catalogue/sync.ts`
    465 LOC).
  - Oxlint (`--deny-warnings` ab `E1.4`), `oxlint-tsgolint`, Prettier `3.10`
    und TypeScript 7 (`tsgo`) melden **0 Fehler und 0 Warnungen**.
  - Jede nicht-triviale Änderung pflegt knappe englische Inline-Verträge gemäß
    `.agents/skills/pingufunk-inline-doc/SKILL.md`.
- **Dual-Backend-Parität & Migrations-Disziplin (SQLite & PostgreSQL 18 gleichwertig):**
  - Genau **eine** neue, rein additive, PG-only Prisma-Migration entsteht in
    `E1.1` (B-Tree-Indizes auf `CatalogueItem.{urlVideoHd,urlVideo,urlVideoLow}`,
    ohne Berührung der 12 gemeinsamen Modelle oder historischer SQLite-SQL;
    `src/lib/db-schema.test.ts` bleibt unverändert grün). Alle übrigen Pakete
    benötigen **0 Prisma-Migrationen**.
  - Jede Persistenz-, Store-, Env- oder DB-Änderung wird kausal auf disposable
    SQLite **und** disposable PostgreSQL 18 verifiziert (auf dem Dev-Host bzw.
    in Forgejo CI; **lokal auf macOS niemals Docker/Colima starten oder
    installieren** — Nutzerentscheidung 2026-11-01).
- **Secret-, Auth-, CSRF-, SSRF- & Schreibschutz-Invarianten:**
  - Alle 13 Server-Secrets (`*_FILE`/Env) bleiben strikt serverseitig,
    fail-closed bei Env+File-Kollision oder Symlinks (`O_NOFOLLOW`) und
    durchgängig über `src/lib/logger.ts` redaktiert.
  - Alle mutierenden Web-UI-APIs bleiben hinter `src/proxy.ts`,
    `checkCsrfOrigin(request)` und bei DB-Schreibzugriffen `writesEnabled()`
    (`HTTP 503` im Wartungsmodus).
- **Verifikations-, UI-, Cleanup- & Git-Politik:**
  - Direkt auf `main` arbeiten (Nutzerentscheidung 2026-12-05) und jedes
    abgeschlossene, grün verifizierte Paket als kleinen englischen Conventional
    Commit direkt auf `origin/main` pushen.
  - Verbindliche Gates je Paket (Auswahl gemäß
    `.agents/skills/pingufunk-test-gates/SKILL.md`): `./scripts/pf check`,
    `./scripts/pf test --tier fast --tier contract --strict`, bei
    DB-/Store-/Worker-/PG-Test-Paketen zusätzlich
    `./scripts/pf test --suite database.postgresql --strict` (Dev-Host/CI),
    sowie `./scripts/pf build` bei UI-/Next-/Route-Änderungen.
  - Bei sichtbaren UI-Änderungen (`E1.4`, `E1.5`, `E3.4`, `E3.5`, `E4.6`):
    Desktop-only Visual QA (`.agents/skills/pingufunk-visual-qa/SKILL.md` —
    Maus für Klicks, Tastatur nur für Texteingaben, 0 Konsolen- und
    0 Netzwerkfehler; keine Mobil-/Gerätechecks). Alle temporären Prüfreste/
    Screenshots vor Abschluss restlos entfernen (Nutzerentscheidung 2026-11-16).
  - Neue `devDependencies` (ausschließlich in `E5.2`) folgen strikt
    `.agents/skills/pingufunk-dependency-review/SKILL.md` und `./scripts/pf audit`
    (`--severity low`).
  - **Explizite Freigabegrenze:** Plan- und Umsetzungsfreigabe ersetzen
    **niemals** eine Produktions-Deployment-, Live-Grab-, DB-Cutover- oder
    Release-Freigabe im Homelab.

---

### Phasen-Übersicht und Abhängigkeits-DAG (29 Pakete: `E0.1`, `E1.1`–`E6.5`)

0. **Aktivierung (`E0.1`):** Vertrag nach Abschluss von
   `todo/systematic-matching-and-enrichment.md` auf `Status: AKTIV` schalten,
   alle 6 abgeschlossenen Vorgänger mit `Status: ABGESCHLOSSEN` kennzeichnen
   und `AGENTS.md` umstellen.
1. **Phase 1 (`E1`) — Korrektheit, Performance & Laufzeit-Härtung (`E1.1`–`E1.5`):**
   Katalog-Video-URL-Indizes & SQLite/PG-Parität + `store-sqlite.ts` ≤ 450 LOC
   (`E1.1`, _benötigt `E0.1`_), prozessweite Singleton-Registry +
   `getDatabaseIdentity()` + Startup-Rollback (`E1.2`, _benötigt `E0.1`_),
   100 % redaktierendes Server-Logging + `LOG_LEVEL`/`LOG_FORMAT` +
   `no-console: "error"` (`E1.3`, _benötigt `E0.1`_), alle 40 `jsx-a11y`-Warnungen
   beheben + `--deny-warnings` (`E1.4`, _benötigt `E0.1`_), UI-Korrektheitsfixes
   `/shows` & `/setup` (inkl. `setup/page.tsx` ≤ 450 LOC & `useSettingsForm` → `src/hooks/`) +
   `next.config.ts` HTTP-Security-Header (`E1.5`, _benötigt `E0.1`_).
   _Nach `E0.1` sind `E1.1`–`E1.5` unabhängig parallel startbar._
2. **Phase 2 (`E2`) — Strikte Architektur-Grenzen, Zyklusfreiheit & Dead-Code-Hygiene (`E2.1`–`E2.4`):**
   Unteren/Runtime-DAG zyklenfrei schneiden (`types`/`lib`, `sources`/`server`,
   `transports`/`server`, `downloads`/`server`, `supervisor`/`job-runner`,
   `E2.1`, _benötigt `E1.2`_), oberen Domänen-DAG (`matching`/`orchestration`/
   `protocol` + 4-Datei-`availability`-SCC) auflösen & vollständigen
   Boundary-Guard inkl. File-/Layer-DFS aktivieren (`E2.2`, _benötigt `E1.5`,
   `E2.1`_), private `@/sources/<mod>/*`-Leaks einkapseln +
   `verifySourceAudio`-Entscheidungsgate (`E2.3`, _benötigt `E2.2`_),
   Legacy-`ContentProvider`-Interfaces + 229-Symbol-Knip-`exports`/`types`-Sweep
   (`E2.4`, _benötigt `E2.3`_).
3. **Phase 3 (`E3`) — Deklarative Erweiterbarkeit (`E3.1`–`E3.5`):**
   Node-freies `src/lib/env.ts` + 13 Secrets + dokumentierter
   `DOWNLOAD_FOLDER_PATH`-Vertrag (`E3.1`, _benötigt `E1.2`, `E1.3`_),
   typsichere Settings-API + strenger `SettingsContext`/`useSettingsForm` +
   gezielte Cache-Invalidierung (`E3.2`, _benötigt `E1.5`, `E3.1`_),
   deklaratives `SourceModule`-Capability-Modell mit client-sicherem
   `SOURCE_MODULE_DISPLAY_NAMES` (`E3.3`, _benötigt `E2.3`, `E3.2`_),
   einheitliche `TRANSPORT_REGISTRY` (`mp4`/`hls`/`youtube`) + SSRF-sichere
   SRF-HLS-Entkopplung (`E3.4`, _benötigt `E2.1`, `E3.2`_), client-sicheres
   `notification-format-meta.ts` + deklarative `NOTIFICATION_FORMAT_REGISTRY`
   (`E3.5`, _benötigt `E3.2`_).
4. **Phase 4 (`E4`) — Querschnitts-Vereinheitlichung & Entflechtung der Kern-Monolithen (`E4.1`–`E4.6`):**
   `PingufunkError`-Hierarchie + `isPrismaErrorCode` (7 Stellen) + geteiltes
   `boundedRead` + `sab-api.ts` ≤ 450 LOC bei Erhalt externer SAB-Statuscodes
   (`E4.1`, _benötigt `E1.3`, `E2.1`, `E3.1`_), `withApiHandler` für interne
   Web-UI-APIs + `proxy-test` Read-Only-Fix + `ui-search.ts`-Extraktion
   (`E4.2`, _benötigt `E4.1`_), Transfer- & Worker-Monolithen schneiden
   (`src/transports/download-transfer.ts`, `job-runner.ts`,
   `enrichment-worker.ts`, `E4.3`, _benötigt `E2.1`, `E4.1`_), Matching- &
   YouTube-Store-Monolithen schneiden (`src/orchestration/sonarr-rss.ts`,
   `ruleset-generator.ts`, `youtube/registry-store.ts`, `E4.4`, _benötigt
   `E1.2`, `E2.2`, `E4.1`_), Frontend-`apiClient` (`apiFetch` +
   `apiFetchResponse`) über alle 23 Client-Dateien (`E4.5`, _benötigt `E1.5`,
   `E4.2`_), UI-Monolithen entflechten (`downloads/page.tsx` →
   `src/app/downloads/use-downloads.ts`, `matching-settings-cards.tsx`,
   `youtube-settings.tsx`, `general-settings-cards.tsx`, `E4.6`, _benötigt
   `E3.2`, `E4.5`_).
5. **Phase 5 (`E5`) — Vollständige Test-Pyramide, UI-Tests & Coverage-Thresholds (`E5.1`–`E5.3`):**
   Fehlende 5 API-Route-Tests + Re-Export-Vertrag `/api/newznab/api` +
   `transports`/`sab-api`-Unit-Tests + `database.empty_catch` von `4` auf `0`
   inkl. PG-Suite (`E5.1`, _benötigt `E3.4`, `E4.2`_), automatisierte UI-Suite
   `unit-ui` (`happy-dom` + `@testing-library/react`, `.test.tsx`-Ausnahme in
   `vitest-isolation-partition.mjs`, `ui`-Bucket in `audit-test-quality.mjs`,
   `E5.2`, _benötigt `E1.5`, `E4.6`_), volle `src/`-V8-Coverage mit
   Non-Regression-Thresholds (`E5.3`, _benötigt `E1.1`, `E3.3`, `E4.3`, `E4.4`,
   `E5.1`, `E5.2`_).
6. **Phase 6 (`E6`) — 10/10 Dokumentation (Betrieb & Entwicklung), Drift-Guards & Vertragsabschluss (`E6.1`–`E6.5`):**
   Sofort-Reparatur aller fehlerhaften Root-/GitHub-Artefakte + `SECURITY.md` +
   `CHANGELOG.md` (`E6.1`, _benötigt `E0.1`; sofort unabhängig parallel zu
   Phasen 1–5 startbar!_), 10/10 Betriebsdokumentation unter `docs/operations/`
   (`E6.2`, _benötigt `E1.1`, `E1.3`, `E1.5`, `E3.1`, `E6.1`_),
   Kern-Entwicklungsdoku `docs/README.md` +
   `docs/development/{architecture,providers,decisions}.md` (`E6.3`, _benötigt
   `E2.4`, `E3.3`, `E3.4`, `E3.5`, `E4.3`, `E4.4`, `E4.6`, `E6.1`_),
   `docs/development/{api-reference,extending,testing-and-ci}.md` +
   `.agents/WORKFLOW.md` + atomarer Pfad- & Skill-Link-Cutover (`E6.4`,
   _benötigt `E5.3`, `E6.2`, `E6.3`_), automatisierter Docs-Drift- & Link-Guard
   `docs.guard` + getrackter Gesamtvertrags-Closeout (`E6.5`, _benötigt
   `E1.4`, `E6.4`_).

_Warum diese klare Abhängigkeitsführung bei `E6.2`–`E6.5`?_ `E6.1` beseitigt
sofort alle aktiv kaputten Root-Dateien (`docker-compose.yml`, `.env.example`,
`CONTRIBUTING.md`, `.github/*`). `E6.2`–`E6.5` dokumentieren danach exakt den
finalen, gehärteten Zielzustand (`LOG_FORMAT`, `env.ts`, zyklenfreier DAG,
`SourceModule`-/`TRANSPORT_REGISTRY`, `unit-ui`, `quality.coverage`) in **einem**
sauberen Durchgang ohne Vorab-Doku für ungebaute Verträge und ohne Wegwerf-Parser.

---

## Aktivierung (`E0`)

- [ ] **E0.1 — Vertragsaktivierung & Status-Hygiene nach Abschluss von `todo/systematic-matching-and-enrichment.md`.**

  - **Abhängigkeit:** keine (sofort startbar — `todo/systematic-matching-and-enrichment.md`
    `S1.1`–`S4.2` ist bereits vollständig abgeschlossen auf `origin/main`).
  - **Zielowner & betroffene Dateien:**
    - `todo/engineering-and-docs-excellence.md` (`Status: GEPLANT` → `Status: AKTIV`),
    - alle 6 abgeschlossenen Vorgängerverträge unter
      `todo/{architecture-overhaul,release-hardening,product-evolution,feature-expansion,operational-excellence,systematic-matching-and-enrichment}.md`
      (einheitlicher `> **Status: ABGESCHLOSSEN**`-Kopfbanner),
    - `AGENTS.md` (Verweis auf aktiven Vertrag `todo/engineering-and-docs-excellence.md`).
  - **Umsetzung:**
    1. Sauberen Arbeitsbaum auf `origin/main` gegenprüfen (`S1.1`–`S4.2` in
       `todo/systematic-matching-and-enrichment.md` sind bereits `[x]`).
    2. Alle 6 abgeschlossenen `todo/*.md`-Dateien am Kopf eindeutig mit
       `> **Status: ABGESCHLOSSEN**` markieren (ohne Checkbox-Historie zu
       verändern); diesen Vertrag auf `> **Status: AKTIV**` umschalten und in
       `AGENTS.md` als aktiven Phasenvertrag eintragen.
  - **Erhaltener Vertrag & Ausschlüsse:** Reine Status-/Vertrags-Hygiene, 0
    Runtime-Änderungen.
  - **Binäre Abnahme & Gates:**
    - Genau ein Vertrag unter `todo/` trägt `Status: AKTIV`; alle 6 Vorgänger
      tragen `Status: ABGESCHLOSSEN`.
    - `./scripts/pf lint --format-only -- AGENTS.md todo/` besteht mit 0
      Fehlern.

---

## Phase 1 (`E1`) — Korrektheit, Performance & Laufzeit-Härtung

Ziel: Alle konkret nachgewiesenen Perf-, Paritäts-, Split-Brain-, Logging-,
a11y- und UI-Korrektheitsmängel beheben und das Lint-Gate auf 0 Warnungen
scharfstellen.

- [ ] **E1.1 — Katalog-Video-URL-Indizes, SQLite/PostgreSQL-Parität & `store-sqlite.ts`-Modularisierung.**

  - **Abhängigkeit:** `E0.1` (danach sofort parallel innerhalb von Phase 1
    startbar).
  - **Zielowner & betroffene Dateien:**
    - `prisma/schema.prisma` (`CatalogueItem`),
    - neue append-only PG-Migration
      `prisma/migrations/<YYYYMMDDHHMMSS>_catalogue_video_url_indexes/migration.sql`
      - regenerierte Prisma-Clients (`./scripts/pf db:generate`),
    - `src/catalogue/types.ts`,
    - `src/catalogue/store-sqlite-schema.ts` (neu, ≤ 220 LOC: DDL, FTS5-Upgrade
      & konsolidiertes `upsertSyncState`),
    - `src/catalogue/store-sqlite.ts` (≤ 450 LOC),
    - `src/catalogue/store-pg.ts` (≤ 450 LOC),
    - `tests/integration/catalogue-runtime.test.ts`, `src/lib/db-schema.test.ts`,
    - Doku-Owner: `docs/database.md` (später in `E6.2` nach `docs/operations/database.md` übernommen).
  - **Umsetzung:**
    1. **Video-URL-Indizes auf beiden Backends:**
       - In `prisma/schema.prisma` am PG-only-Modell `CatalogueItem` die drei
         B-Tree-Indizes `@@index([urlVideoHd])`, `@@index([urlVideo])`,
         `@@index([urlVideoLow])` ergänzen, die passende append-only
         PG-Migration anlegen und `./scripts/pf db:generate` ausführen.
       - In `src/catalogue/store-sqlite-schema.ts` analog idempotente Indizes
         `items_url_video_hd_idx`, `items_url_video_idx`,
         `items_url_video_low_idx` beim Schema-Init anlegen.
    2. **Backend-identische Sanitization & deterministische Sortierung:**
       - Gemeinsamen Helper `normalizeCatalogueInputEntry(entry)` in
         `src/catalogue/types.ts` einführen (NUL-Byte-Stripping, Clamping
         negativer/nicht-finiter Werte auf `0`, Zurückweisen bogus
         Zukunfts-Timestamps `broadcastAt > 2_147_483_647` → `0`) und in
         **beiden** Stores (`store-sqlite.ts` und `store-pg.ts`) nutzen.
       - `findDownloadMetadataByVideoUrl` in **beiden** Stores deterministisch
         sortieren: Einträge mit nicht-leerem `urlSubtitle` vor leeren, dann
         `broadcastAt DESC`, dann `id ASC` (ergänzt den fehlenden Tie-Breaker in
         `src/catalogue/store-sqlite.ts:681` und ersetzt das unsortierte
         `take: 5` in `src/catalogue/store-pg.ts`).
    3. **Feldgebundene PostgreSQL-FTS-Parität ohne Index-Verlust:**
       - In `src/catalogue/store-pg.ts` bei feldgebundenen Suchklauseln
         (`fields: ["topic"]`, `["title"]`, `["channel"]`) das bestehende
         zusammengesetzte GIN-Prädikat (`CatalogueItem_fts_idx`) zwingend als
         Index-Vorfilter **beibehalten** und zusätzlich das gezielte
         Spalten-Prädikat in SQL anwenden (niemals die zusammengesetzte
         `to_tsvector`-Klausel ersetzen — sonst entsteht ein 500k-Row-SeqScan!).
    4. **`store-sqlite.ts` (752 LOC) & `store-pg.ts` (474 LOC) ≤ 450 LOC schneiden:**
       - Schema-Init, FTS5-Upgrade, `removeDbFiles` und das 4-fach duplizierte
         10-Spalten-`INSERT OR REPLACE INTO sync_state` nach
         `src/catalogue/store-sqlite-schema.ts` extrahieren; gemeinsame
         Filter-/Pagination-Helfer in `src/catalogue/types.ts` konsolidieren.
  - **Erhaltener Vertrag & Ausschlüsse:** Historische SQLite-Migrationen unter
    `prisma/legacy/sqlite/migrations/` bleiben unberührt; alle 12 gemeinsamen
    Prisma-Modelle bleiben byte-identisch in `src/lib/db-schema.test.ts`;
    `CatalogueStore`-Signaturen bleiben unverändert.
  - **Binäre Abnahme & Gates:**
    - Kausale Dual-Backend-Tests in `tests/integration/catalogue-runtime.test.ts`
      (SQLite + PostgreSQL 18) belegen: (a) `broadcastAt = 7_400_000_000` wird
      auf SQLite **und** PG als `0` gespeichert; (b) feldgebundene
      `topic`-Suche liefert auf PG auch dann Treffer, wenn >`fetchLimit`
      Einträge den Suchbegriff nur im `title` führen; (c)
      `findDownloadMetadataByVideoUrl` liefert auf beiden Backends
      deterministisch die Zeile mit `urlSubtitle` (Tie-Breaker `broadcastAt DESC, id ASC`)
      und nutzt die neuen Video-URL-Indizes.
    - `store-sqlite.ts`, `store-sqlite-schema.ts` und `store-pg.ts` liegen alle
      ≤ 450 LOC.
    - Gates: `./scripts/pf check`,
      `./scripts/pf test --tier fast --tier contract --strict`,
      `./scripts/pf test --suite database.postgresql --strict` (Dev-Host/CI).

- [ ] **E1.2 — Prozessweite Singleton-Registry, Prisma-freies `getDatabaseIdentity()` & Startup-Rollback.**

  - **Abhängigkeit:** `E0.1` (danach sofort parallel innerhalb von Phase 1
    startbar).
  - **Zielowner & betroffene Dateien:**
    - `src/lib/process-singleton.ts` (neu, ≤ 40 LOC) +
      `src/lib/process-singleton.test.ts` (neu),
    - `src/lib/database-identity.ts` (neu, ≤ 50 LOC: Prisma-freies
      `getDatabaseIdentity()` über `resolveDatabaseConfig()` + SHA-256) +
      `src/lib/database-identity.test.ts` (neu),
    - `src/lib/db.ts` (nutzt `getDatabaseIdentity()` statt lokaler Kopie),
    - bisherige Modul-Singletons: `src/lib/logger.ts` (`registeredSecrets`),
      `src/lib/settings.ts` (`settingsCache`, `inFlight`, `cacheEpoch`),
      `src/lib/cache.ts` (`extraClearHooks`, `tvdbCache`, `metadataMissCache`,
      `metadataInFlight`, `cacheEpoch`, `cachedMetadataTTL`, `metadataCacheKey`),
      `src/catalogue/store.ts` (`activeStore`),
      `src/lib/notifications.ts` (`inFlightSyncFailureKeys`),
      `src/matching/sonarr-rss.ts` (5 Modul-LRUs + `registerCacheClearHook`),
      `src/instrumentation.ts` (`bootQueueStarted` + Rollback gestarteter
      Scheduler bei Teilfehler),
    - bestehende Ad-hoc-`globalThis`-Keys konsolidiert auf
      `createProcessSingleton`: `src/metadata/arr-bridge.ts`,
      `src/inventory/sync.ts`, `src/lib/activity-log.ts`,
      `src/lib/live-events.ts`, `src/orchestration/youtube/registry-store.ts`,
      `src/matching/rulesets.ts`,
    - `DATABASE_URL`-Hash-Consumer: `src/lib/cache.ts`,
      `src/inventory/sonarr-provider.ts`, `src/orchestration/content-search.ts`,
      `src/matching/rulesets.ts`,
    - `src/instrumentation.test.ts`, `src/lib/observability.test.ts`,
      `test-matrix/domains/matching-protocol.json`.
  - **Umsetzung:**
    1. **Minimaler `Symbol.for`-Singleton-Helper (`src/lib/process-singleton.ts`):**
       - `createProcessSingleton<T>(name: string, init: () => T): T` speichert
         unter `Symbol.for(\`pingufunk.singleton.${name}.v1\`)`auf`globalThis`.
       - Alle oben gelisteten Modul-Singletons (insbesondere `registeredSecrets`
         für chunk-übergreifende Secret-Redaktion!) sowie Ad-hoc-`__pingufunk*`-
         String-Keys einheitlich auf `createProcessSingleton` umstellen.
    2. **Prisma-freie dynamische DB-Identität (`src/lib/database-identity.ts`):**
       - Exportiert `getDatabaseIdentity(): string | null`: löst die aktive
         DB-Konfiguration (inkl. `DATABASE_URL_FILE`) dynamisch über
         `resolveDatabaseConfig()` auf und gibt ausschließlich den
         Einweg-SHA-256-Hash (`provider + "\0" + url`, niemals Klartext!) zurück
         (bei unkonfigurierter/gemockter Test-Umgebung sicher `null`).
       - Warum eigenes Modul statt `export const` in `src/lib/db.ts`? Damit
         bleiben bestehende `@/lib/db`-Unit-Mocks (`radarr-provider.test.ts:23`,
         `enrichment-worker.test.ts:79`) unberührt **und** `vi.stubEnv`-Tests
         auf `DATABASE_URL` / `DATABASE_URL_FILE` funktionieren dynamisch ohne
         HMR-Abbruch oder vorzeitigen `PrismaClient`-Start!
       - `src/lib/db.ts`, `cache.ts`, `sonarr-provider.ts`, `content-search.ts`
         und `rulesets.ts` konsumieren `getDatabaseIdentity()`.
       - **Bewusste Ausnahme:** `src/lib/ip-safety.ts:124`
         (`isMediaQaContainerHarness`) prüft legitim den rohen QA-Harness-Kontext
         und bleibt explizit ausgenommen.
    3. **Cache-Reset & Startup-Rollback:**
       - `src/matching/sonarr-rss.ts` registriert seine 5 LRU-Caches über
         `registerCacheClearHook` (geleert bei `DELETE /api/cache` & Settings-Save).
       - `src/instrumentation.ts` sammelt gestartete Stop-Callbacks in einer
         Cleanup-Liste und rollt sie im `catch`-Block rückwärts aus, bevor
         `bootQueueStarted = false` gesetzt wird.
  - **Erhaltener Vertrag & Ausschlüsse:** Kein Secret-Leak in
    `getDatabaseIdentity()`; HMR-Schutz in `src/lib/db.ts` bleibt unverändert;
    alle Test-Reset-Funktionen wirken deterministisch innerhalb desselben
    Prozesses.
  - **Binäre Abnahme & Gates:**
    - Kausale Unit-Tests belegen: (a) `createProcessSingleton` liefert bei
      wiederholtem Zugriff dieselbe Instanz; (b) `registerRuntimeSecret` wirkt
      über das Prozess-Singleton konsistent; (c) `getDatabaseIdentity()` liefert
      bei gesetztem `DATABASE_URL_FILE` (und ungesetztem `process.env.DATABASE_URL`)
      denselben Einweg-Hash wie bei direkter `DATABASE_URL` und reagiert auf
      Env-Wechsel im Test ohne `PrismaClient`-Initialisierung;
      (d) `clearMetadataCaches()` leert die `sonarr-rss`-Caches;
      (e) ein künstlicher Fehler in `hydrateQueuePausedFromDb()` stoppt bereits
      gestartete Scheduler sauber (`src/instrumentation.test.ts`).
    - Gates: `./scripts/pf check`,
      `./scripts/pf test --tier fast --tier contract --strict`,
      `./scripts/pf build`.

- [ ] **E1.3 — 100 % redaktierendes Server-Logging, `LOG_LEVEL`/`LOG_FORMAT` & `no-console: "error"`.**

  - **Abhängigkeit:** `E0.1` (danach sofort parallel innerhalb von Phase 1
    startbar).
  - **Zielowner & betroffene Dateien:**
    - `src/lib/logger.ts`, `src/lib/observability.test.ts`,
    - alle 21 Server-Produktionsdateien mit rohen `console.*`-Aufrufen (143
      Aufrufe, u. a. `src/metadata/tmdb/{movies,series,search}.ts`,
      `src/metadata/tvdb.ts`,
      `src/matching/{ruleset-generator,movie-search-orchestrator,rulesets,tv-search-orchestrator}.ts`,
      `src/server/{ffmpeg,ytdlp-binary,worker/job-runner,worker/supervisor}.ts`,
      `src/sources/srf/client.ts`, `src/transports/hls-downloader.ts`,
      `src/lib/{mediathek-client,db}.ts`, `src/downloads/queue-mutations.ts`,
      `src/instrumentation.ts`, `src/app/api/{settings,proxy-test,shows}/route.ts`),
    - die 2 Client-Dateien mit `console.*` (`src/app/page.tsx`,
      `src/app/settings/page.tsx`),
    - `.oxlintrc.json` (`no-console: "error"`, `typescript/no-explicit-any: "error"`,
      `react/exhaustive-deps: "error"`),
    - Doku-Owner: `CONTRIBUTING.md`.
  - **Umsetzung:**
    1. **Logger-Konfiguration (`src/lib/logger.ts`):**
       - Optionale Env-Steuerung ergänzen: `LOG_LEVEL` (`info` | `warn` |
         `error`, Default `info`; ungültige Werte fallen sicher auf `info`) und
         `LOG_FORMAT` (`pretty` | `json`, Default `pretty` abwärtskompatibel;
         `json` emittiert einzeiliges `{ ts, level, scope, msg, ...context }`
         vollständig durch `redactText`/`redactContext` gelaufen).
       - `src/lib/logger.ts` bleibt rein Node-free (keine `node:fs`-Importe),
         solange Client-Code es noch vor `E3.5` indirekt berührt.
    2. **Alle Server- und Client-`console.*`-Aufrufe eliminieren:**
       - Alle 143 Server-`console.{log,warn,error}`-Aufrufe in den 21 Dateien
         auf `logger.{info,warn,error}` mit klarem `scope` und
         `describeError(error)` umstellen.
       - Die 2 Client-`console.*`-Aufrufe durch sauber geführtes UI-Error-State
         ersetzen.
    3. **Lint-Regeln für Code-Qualität scharfstellen (`.oxlintrc.json`):**
       - `"no-console": "error"` (Override `"off"` ausschließlich für
         `src/lib/logger.ts`, `scripts/**`, `tests/**` und `**/*.test.*`),
         `"typescript/no-explicit-any": "error"`,
         `"react/exhaustive-deps": "error"`.
  - **Erhaltener Vertrag & Ausschlüsse:** Bestehende Log-Redaktionsregeln und
    Pretty-Standardformat bleiben abwärtskompatibel; CLI-Skripte unter
    `scripts/` behalten ihr direktes Konsolen-Output.
  - **Binäre Abnahme & Gates:**
    - `src/lib/observability.test.ts` verifiziert `LOG_FORMAT=json` (valides
      JSON inkl. Redaktion von Secrets/URL-Userinfo/Telegram-/Discord-Tokens)
      und `LOG_LEVEL=warn`/`error`-Filterung.
    - `rg "\bconsole\." src/ --glob '!src/lib/logger.ts' --glob '!**/*.test.*'`
      liefert **0 Treffer**.
    - Gates: `./scripts/pf check`,
      `./scripts/pf test --tier fast --tier contract --strict`,
      `./scripts/pf build`.

- [ ] **E1.4 — Alle 40 `jsx-a11y`-Warnungen beheben & `--deny-warnings` im Lint-Gate erzwingen.**

  - **Abhängigkeit:** `E0.1` (danach sofort parallel innerhalb von Phase 1
    startbar).
  - **Zielowner & betroffene Dateien:**
    - betroffene UI-Dateien unter `src/app/**/*.tsx` und `src/components/**/*.tsx`
      (alle 18 `label-has-associated-control`- und 22 `prefer-tag-over-role`-Stellen),
    - `.oxlintrc.json`, `scripts/tooling/lint.mjs`,
      `scripts/tooling/run-oxlint-type-aware.mjs`.
  - **Umsetzung:**
    1. **Barrierefreiheit & semantisches HTML bereinigen:**
       - Alle 18 `jsx-a11y/label-has-associated-control`-Warnungen durch echte
         `htmlFor`/`id`-Verknüpfungen und sichtbare bzw. `sr-only`-Texte lösen.
       - Alle 22 `jsx-a11y/prefer-tag-over-role`-Warnungen durch semantische
         HTML-Tags (`<output>`, `<fieldset>` mit reset-Border/Padding, echte
         Überschriften) lösen — ohne visuelle Regression im Desktop-Layout.
    2. **Zero-Warning-Lint-Gate aktivieren:**
       - `.oxlintrc.json`: `jsx-a11y/label-has-associated-control` und
         `jsx-a11y/prefer-tag-over-role` von `"warn"` auf `"error"` heben.
       - `scripts/tooling/lint.mjs`: `--deny-warnings` im Oxlint-Aufruf
         erzwingen (und in `run-oxlint-type-aware.mjs` ebenfalls sicherstellen,
         dass 0 Warnungen toleriert werden).
  - **Erhaltener Vertrag & Ausschlüsse:** Keine Änderung an API-Verträgen oder
    UI-Funktionalität; Tailwind-Layout von `<fieldset>`/`<output>` optisch
    identisch zur Vorversion halten.
  - **Binäre Abnahme & Gates:**
    - `./scripts/pf lint` läuft mit `--deny-warnings` bei **0 Fehlern und
      0 Warnungen** durch.
    - Desktop-only Visual QA (`pingufunk-visual-qa`) auf den geänderten Routen
      (`/search`, `/shows`, `/logs`, `/settings`): Matched-Screenshots ohne
      Layout-Bruch, 0 Konsolen- und 0 Netzwerkfehler; Prüfreste entfernen.
    - Gates: `./scripts/pf check`,
      `./scripts/pf test --tier fast --tier contract --strict`,
      `./scripts/pf build`.

- [ ] **E1.5 — UI-Korrektheitsfixes (`/shows`, `/setup`, `/settings`), ≤ 450 LOC & HTTP-Security-Header.**

  - **Abhängigkeit:** `E0.1` (danach sofort parallel innerhalb von Phase 1
    startbar).
  - **Zielowner & betroffene Dateien:**
    - `src/hooks/use-settings-form.ts` (verschoben aus
      `src/app/settings/use-settings-form.ts`, sodass `/settings` und `/setup`
      sauber denselben Hook nutzen),
    - `src/app/shows/page.tsx` (bereits 393 LOC ≤ 450 LOC nach Auslagerung von
      `wanted-movies-table.tsx` — kein unnötiger Zusatz-Split nötig!),
    - `src/app/setup/page.tsx` (≤ 450 LOC) +
      `src/app/setup/setup-validation-step.tsx` (neu, extrahiert den
      Prüf-Schritt inkl. Live-Verbindungstest aus 517-LOC-`setup/page.tsx`),
    - `src/app/settings/page.tsx` + betroffene Settings-Karten (Import-Update
      auf `@/hooks/use-settings-form`),
    - `next.config.ts` + `src/lib/next-security-headers.test.ts` (neu, prüft
      `await nextConfig.headers()`),
    - `test-matrix/domains/matching-protocol.json` (nimmt
      `src/lib/next-security-headers.test.ts` in `protocol.unit` auf; läuft
      zudem über `unit.all`).
  - **Umsetzung:**
    1. **`src/app/shows/page.tsx` Hydration- & Race-Fix:**
       - `availabilityFilter` deterministisch mit `"all"` initialisieren (kein
         `typeof window !== "undefined"` im `useState`-Initializer!) und
         `?expiring=` sauber nach Mount in `useEffect` (oder über
         `useSearchParams` + `Suspense`) auslesen.
       - `fetchShows` und `fetchInventory` mit `AbortController`,
         Generation-Counter und Unmount-Cleanup versehen (keine
         Out-of-Order-Races bei schnellen Filterklicks; `shows/page.tsx` bleibt
         dabei ≤ 450 LOC).
    2. **`src/app/setup/page.tsx` Modernisierung (+ ≤ 450 LOC):**
       - `src/app/settings/use-settings-form.ts` nach `src/hooks/use-settings-form.ts`
         verschieben und in `setup/page.tsx` wiederverwenden statt
         Eigenbau-`localOverrides`.
       - `validateApis()` über `setup-validation-step.tsx` an das echte
         `POST /api/settings/test-connection` anbinden (entfernt den veralteten
         Kommentar, der Browser könne Provider-Auth nicht prüfen); englischen
         Reststring `"Settings"` in Zeile 491 auf `"Einstellungen"` angleichen.
       - `copyToClipboard(text)` mit sicherem Non-HTTPS-LAN-Fallback
         (hidden `<textarea>` + Fehlerfeedback) absichern (`setup/page.tsx`
         sinkt unter 380 LOC).
    3. **`src/app/settings/page.tsx` Sprachkonsistenz:**
       - `<h1>Settings</h1>` → `<h1>Einstellungen</h1>`.
    4. **HTTP-Security-Header (`next.config.ts`):**
       - `async headers()` in `next.config.ts` setzt `X-Content-Type-Options: nosniff`,
         `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer` und
         `Permissions-Policy: camera=(), microphone=(), geolocation=()` für
         `/:path*`, ohne SSE (`/api/events`), Newznab-XML oder SAB-JSON zu
         beeinträchtigen.
  - **Erhaltener Vertrag & Ausschlüsse:** Keine CSP-Regel, die das
    Dark-Mode-Init-Script in `src/app/layout.tsx` blockiert; bestehende
    `/setup`-Schritte und `/shows`-URL-Parameter (`?expiring=`) bleiben
    erhalten.
  - **Binäre Abnahme & Gates:**
    - `src/lib/next-security-headers.test.ts` prüft den Rückgabewert von
      `await nextConfig.headers()` direkt.
    - `src/app/shows/page.tsx` und `src/app/setup/page.tsx` liegen beide
      ≤ 450 LOC.
    - Desktop-only Visual QA (`pingufunk-visual-qa`) auf `/shows?expiring=7`
      (inkl. schnellem Filterwechsel), `/setup` (API-Prüfung + Copy-Button) und
      `/settings` (Überschrift `Einstellungen`) sowie Live-Header-Check gegen
      den laufenden Server (`/`, `/api/newznab?t=caps`, `/api/events`): 0
      Hydration-/Konsolen-/Netzwerkfehler; Prüfreste entfernen.
    - Gates: `./scripts/pf check`,
      `./scripts/pf test --tier fast --tier contract --strict`,
      `./scripts/pf build`.

---

## Phase 2 (`E2`) — Strikte Architektur-Grenzen, Zyklusfreiheit & Dead-Code-Hygiene

Ziel: Die 4-Säulen-Architektur als vollständig zyklenfreien, automatisiert
erzwungenen DAG über alle Schichten schließen, private Sendermodul-Leaks
einkapseln und Knip inklusive `exports`/`types` auf 0 Befunde bringen.

**Verbindliche Ziel-Schichtordnung (strikt azyklisch, von unten nach oben):**
`types` → `lib` → `{metadata, catalogue}` → `inventory` → `sources` → `matching`
→ `orchestration` → `transports` → `server` → `downloads` → `protocol` → `app`
(UI-Hilfsschichten: `contexts` → `{types, lib, contexts}`, `hooks` →
`{types, lib, contexts, hooks}`, `components` → `{types, lib, contexts, hooks, components}`;
keine davon importiert `server`/`downloads`/`protocol`/`app`).

- [ ] **E2.1 — Unteren & Runtime-DAG zyklenfrei schneiden (`types`/`lib`, `sources`/`server`, `transports`/`server`, `downloads`/`server`, `supervisor`/`job-runner`).**

  - **Abhängigkeit:** `E1.2` (Prozess-Singleton-Pattern für entkoppelte Hooks).
  - **Zielowner & betroffene Dateien (eindeutige Zielpfade, 0 unentschiedene Alternativen):**
    - `src/types/{index,provider,source-media,budget}.ts` (`budget.ts` neu, ≤ 20 LOC),
    - `src/lib/ytdlp-binary.ts` + `src/lib/ytdlp-release.json` (verschoben aus
      `src/server/`, gemeinsam aktualisiert in **`Dockerfile:89`** und
      **`scripts/youtube-arr-smoke.mjs:81`**!),
    - `src/lib/download-failure.ts` & `src/lib/bandwidth-pacer.ts` (verschoben
      aus `src/server/` — damit bleiben sowohl `src/transports/*` als auch
      `src/downloads/queue-read.ts` strikt legal ohne `downloads -> transports`!),
    - `src/transports/download-transfer.ts`, `src/transports/ffmpeg.ts`,
      `src/transports/ffmpeg-args.ts` (verschoben aus `src/server/`;
      `src/server/tool-paths.ts` und `src/server/bounded-process.ts` bleiben
      unverändert in `src/server/`, da `src/transports/*` sie nicht importiert!),
    - `src/server/subtitles.ts` (`StagedSubtitleTrack` nach
      `src/types/provider.ts` verschoben → 0 `transports -> server`-Import von
      `ffmpeg.ts`/`ffmpeg-args.ts`!),
    - `src/lib/download-paths.ts` (übernimmt server-seitiges
      `getAvailableCategories()` aus `src/downloads/categories.ts`, sodass
      `src/server/orphan-paths.ts` 0 Imports auf `downloads` benötigt **und**
      das client-importierte `src/lib/download-path-input.ts` strikt Prisma-frei
      bleibt; `src/lib/download-paths.ts` wegen des Prisma-Reads in
      `DB_PATTERNS` von `scripts/ci-detect-scope.mjs` eintragen!),
    - `src/server/orphan-paths.ts` (importiert `getAvailableCategories()` aus
      `@/lib/download-paths` statt `@/downloads/categories`),
    - `src/server/worker/{supervisor,job-runner,recovery}.ts` (bricht den
      File-Zyklus `supervisor <-> job-runner` über Recovery-Callback-Feld auf
      `runtime` in `recovery.ts`),
    - `scripts/tooling/verify-architecture-boundaries.mjs` (sperrt `types`,
      `lib`, `sources`, `transports`, `server`, `downloads` sofort und entfernt
      `ALLOWED_EXACT_PATHS` vollständig),
    - `scripts/ci-detect-scope.mjs` (`src/lib/download-paths.ts` in `DB_PATTERNS`),
    - `scripts/test/verify-ci-workflows.mjs` (Zeilen **147–149**, **164–177**,
      **268–269**: `src/transports/{ffmpeg,download-transfer}.ts` nach
      `coreOnly` verschieben — da `^src/transports/` zu `CORE_CONTAINER_PATTERNS`
      gehört —, `src/server/ytdlp-binary.ts` → `src/lib/ytdlp-binary.ts` in
      `fastRuntimeOnly`, die beiden verschobenen `fastRuntimeOnly`/`uiScope`-Einträge
      durch verbleibende Nicht-DB-`src/server/*`-Dateien wie
      `src/server/subtitles.ts` und `src/server/tool-capabilities.ts` ersetzen
      sowie `isDbPath("src/lib/download-paths.ts") === true` prüfen),
    - `scripts/test/audit-test-quality.mjs` (Zeilen 67–76: verschobene
      Unit-Tests unter `src/lib/`/`src/transports/` explizit unter
      `downloads-transports` klassifizieren),
    - `scripts/test/verify-matrix-self-check.mjs`,
      `test-matrix/domains/downloads-transports.json`.
  - **Umsetzung:**
    1. **`types <-> lib`-Zyklus vollständig brechen (`ALLOWED_TARGETS.types = { "types" }`):**
       - Alle 6 bisherigen `@/lib/*`-Imports in `src/types/` auflösen: reine
         Strukturtypen (`ContentDates`, `SourceAvailability`,
         `RenditionSelector`, `YoutubeSelection`, `YoutubeSourceIdentity`,
         `YoutubeSourceReference`, `MediathekProgrammeBinding`,
         `MediathekProgrammeMatch`, `JobSpec`-Typ) in `src/types/` definieren
         (und aus `src/lib/*` re-exportieren); für `HttpRequestBudget`
         (`src/types/provider.ts:74,204`, nominal wegen `private remaining`) ein
         strukturelles Interface `RequestBudgetLike` in `src/types/budget.ts`
         definieren, `class HttpRequestBudget implements RequestBudgetLike`
         deklarieren und `RetryOptions.requestBudget` (`src/lib/fetch-retry.ts`)
         sowie die Weiterleitungs-Aufrufer (`src/lib/mediathek-client.ts`,
         `src/orchestration/mediathek-search.ts`,
         `src/orchestration/youtube/search.ts`, `src/sources/srf/index.ts`,
         `src/sources/arte/index.ts`) auf `RequestBudgetLike` umstellen.
       - `StagedSubtitleTrack` aus `src/server/subtitles.ts` nach
         `src/types/provider.ts` verschieben (beseitigt den versteckten
         `ffmpeg.ts`/`ffmpeg-args.ts -> server/subtitles`-Import!).
    2. **`sources <-> server`-Zyklus brechen:**
       - `src/server/ytdlp-binary.ts` **und** `src/server/ytdlp-release.json`
         gemeinsam nach `src/lib/` verschieben; **`Dockerfile:89`**
         (`COPY src/lib/ytdlp-release.json /tmp/ytdlp-release.json`) und
         **`scripts/youtube-arr-smoke.mjs:81`** im selben Commit umstellen.
       - `ALLOWED_EXACT_PATHS` in `verify-architecture-boundaries.mjs`
         vollständig leeren (0 Ausnahmen!).
    3. **`transports <-> server`, `downloads <-> server` & `supervisor <-> job-runner` brechen:**
       - `download-failure.ts` + `bandwidth-pacer.ts` → `src/lib/`;
         `download-transfer.ts` + `ffmpeg.ts` + `ffmpeg-args.ts` →
         `src/transports/`. `transports` importiert damit 0 Dateien aus `server`.
       - Server-seitiges `getAvailableCategories()` nach `src/lib/download-paths.ts`
         ziehen (`src/lib/download-path-input.ts` bleibt strikt client-sicher
         und Prisma-frei!), sodass `src/server/orphan-paths.ts` 0 Dateien aus
         `downloads` importiert.
       - `supervisor.ts` registriert `scheduleQueueRecovery` als Callback auf
         `runtime` in `recovery.ts`; `job-runner.ts` ruft ihn über `recovery.ts`
         auf → 0 File-Zyklus.
    4. `verify-architecture-boundaries.mjs`, `ci-detect-scope.mjs`,
       `verify-ci-workflows.mjs`, `audit-test-quality.mjs` und
       `downloads-transports.json` im selben Commit synchronisieren.
  - **Erhaltener Vertrag & Ausschlüsse:** 0 Verhaltensänderung an Downloads,
    HLS/MP4/YouTube-Transfers, `WorkerLease`, `Dockerfile`-Build oder
    Container-Smokes.
  - **Binäre Abnahme & Gates:**
    - `node scripts/tooling/verify-architecture-boundaries.mjs` meldet 0 Verstöße
      und 0 `ALLOWED_EXACT_PATHS`-Ausnahmen; 0 Layer-Zyklen zwischen `types`,
      `lib`, `sources`, `transports`, `server`, `downloads`; 0 File-Zyklus
      `supervisor <-> job-runner`.
    - `node scripts/test/verify-ci-workflows.mjs` und
      `node scripts/test/verify-matrix-self-check.mjs` bestehen unverändert.
    - Gates: `./scripts/pf check`,
      `./scripts/pf test --tier fast --tier contract --strict`,
      `./scripts/pf build`.

- [ ] **E2.2 — Oberen Domänen-DAG (`matching`/`orchestration`/`protocol`, `availability`-SCC) auflösen & vollständigen DFS-Zyklusguard aktivieren.**

  - **Abhängigkeit:** `E1.5` (`src/hooks/use-settings-form.ts`), `E2.1` (unterer
    DAG bereits zyklenfrei).
  - **Zielowner & betroffene Dateien (eindeutige Zielpfade, 0 unentschiedene Alternativen):**
    - `src/lib/settings.ts` (nimmt server-seitiges `getConfiguredLanguagePolicy`
      aus `src/orchestration/content-search.ts` auf → entfernt
      `src/matching/explain.ts -> orchestration` **und** hält das
      client-importierte `src/lib/language-policy.ts` strikt Prisma-frei!),
    - `src/lib/stream-url.ts` (nimmt das reine 15-Zeilen-Helper `shouldSkipItem`
      aus `src/matching/mediathek-release.ts` auf → entfernt den einzigen
      `src/matching/series-rulesets.ts:8 -> mediathek-release`-Import, bevor
      `mediathek-release.ts` nach `src/protocol/newznab/` wandert!),
    - `src/matching/{pipeline,series,series-programme,series-rulesets,rulesets,ruleset-generator,explain,explain-series,explain-movie,tv-search-terms}.ts`
      (bleiben rein fachlich in `src/matching/`; `series-programme.ts` &
      `ruleset-generator.ts` erhalten `SearchFn` per Injektion statt
      `@/orchestration/content-search`-Import — eliminiert auch den dynamischen
      `await import` in `series-programme.ts`),
    - `src/orchestration/sonarr-rss.ts` & `src/orchestration/tv-search-candidates.ts`
      (verschoben aus `src/matching/` — reine Such-/Kandidaten-Orchestrierung
      mit 0 `protocol`-Imports!),
    - `src/protocol/newznab/{mediathek,mediathek-release,tv-search-orchestrator,movie-search-orchestrator,rss-sync}.ts`
      (verschoben aus `src/matching/` — alle 5 Newznab-XML-/RSS-Orchestrierer
      sitzen sauber im obersten Fachlayer `protocol` oberhalb von `matching`
      und `orchestration`, sodass **0** `orchestration -> protocol`- oder
      `matching -> protocol`-Kanten existieren!),
    - `src/orchestration/{availability,availability-context,episode-availability,movie-availability}.ts`
      (4-Datei-SCC aufgelöst: geteilte Typen `InventoryAvailabilityResponse`,
      `WantedSeriesAvailability`, `WantedMovieAvailability`,
      `EpisodeAvailability`, `SourceAvailabilityBadge` usw. wandern aus
      `availability.ts` nach `availability-context.ts`, sodass
      `availability-context.ts`, `episode-availability.ts` und
      `movie-availability.ts` allesamt 0 Imports auf `availability.ts` haben),
    - `scripts/ci-detect-scope.mjs` (`CORE_CONTAINER_PATTERNS` um
      `^src\/orchestration\/(?:sonarr-rss|tv-search-candidates)` ergänzen;
      `^src\/protocol\/` ist bereits abgedeckt!),
    - `scripts/test/verify-ci-workflows.mjs` (Zeile 170: verschobenen
      `mediathek.ts`-Pfad synchronisieren),
    - `scripts/test/verify-matrix-self-check.mjs` (Zeile 62: neuen Pfad für
      `mediathek.ts` synchronisieren + Negativ-Fixtures für alle neuen
      Layer-Grenzen und 2-Datei-Zyklus),
    - `test-matrix/domains/matching-protocol.json` &
      `scripts/test/audit-test-quality.mjs` (`src/orchestration/*availability*.test.ts`
      unter `metadata-inventory`, übriges `src/orchestration/` und
      `src/protocol/` unter `matching-protocol` zuordnen + verschobene
      Unit-Tests wie `tv-search-orchestrator.test.ts` /
      `mediathek-rss-pagination.test.ts`),
    - `scripts/tooling/verify-architecture-boundaries.mjs` (vollständige
      positive `ALLOWED_TARGETS` für alle 15 Layer inkl. `hooks -> contexts` +
      File- & Layer-DFS-Zyklusdetektor),
    - Doku-Owner: `docs/architecture.md` (später `docs/development/architecture.md`).
  - **Umsetzung:**
    1. **Alle 9 `matching -> orchestration`- und 4 `matching -> protocol`-Kanten sauber auflösen:**
       - `getConfiguredLanguagePolicy` → `src/lib/settings.ts` (niemals ins
         client-importierte `src/lib/language-policy.ts`!).
       - `shouldSkipItem` → `src/lib/stream-url.ts` (`series-rulesets.ts:8`
         liest von dort → 0 `matching -> protocol`-Zyklus nach dem Move von
         `mediathek-release.ts`!).
       - `series-programme.ts` und `ruleset-generator.ts` erhalten ihren
         Katalog-/Content-Such-Callback als Parameter (0 `orchestration`-Import).
       - `sonarr-rss.ts` und `tv-search-candidates.ts` → `src/orchestration/`.
       - `mediathek.ts`, `mediathek-release.ts`, `tv-search-orchestrator.ts`,
         `movie-search-orchestrator.ts` und `rss-sync.ts` → `src/protocol/newznab/`.
    2. **4-Datei-SCC `availability <-> availability-context <-> episode-availability <-> movie-availability` brechen:**
       - Rein unidirektional: `availability-context.ts` ← `episode-availability.ts`
         ← `movie-availability.ts` ← `availability.ts` (0 Rückimporte auf
         `availability.ts`).
    3. **Vollständigen Boundary- & DFS-Zyklusguard aktivieren (`verify-architecture-boundaries.mjs`):**
       - Positive `ALLOWED_TARGETS` für alle 15 Layer (`types`, `lib`,
         `metadata`, `catalogue`, `inventory`, `sources`, `matching`,
         `orchestration`, `transports`, `server`, `downloads`, `protocol`,
         `contexts`, `hooks` inkl. `contexts` für `use-settings-form.ts`,
         `components`).
       - Deterministischen **File-Level- und Layer-Level-DFS-Zyklusdetektor**
         einbauen (schlägt bei jedem Zyklus mit vollständigem Pfad fehl).
       - Negativ-Fixtures in `verify-matrix-self-check.mjs` für
         `matching -> protocol`, `matching -> orchestration`,
         `orchestration -> protocol`, `server -> downloads`,
         `transports -> server` und einen künstlichen 2-Datei-Zyklus ergänzen.
    4. Alle gekoppelten Skripte (`ci-detect-scope.mjs`, `verify-ci-workflows.mjs`,
       `verify-matrix-self-check.mjs`, `matching-protocol.json`,
       `audit-test-quality.mjs`) im selben Commit synchronisieren.
  - **Erhaltener Vertrag & Ausschlüsse:** `scripts/ci-detect-scope.mjs`
    klassifiziert TV-/Movie-/RSS-Suchänderungen weiterhin deterministisch als
    `core_changed: true`; alle Newznab-/Matching-Tests bestehen unverändert.
  - **Binäre Abnahme & Gates:**
    - `node scripts/tooling/verify-architecture-boundaries.mjs` meldet **0
      Layer-Verstöße, 0 Layer-Zyklen und 0 File-Zyklen** über ganz `src/`.
    - `node scripts/test/verify-matrix-self-check.mjs` und
      `node scripts/test/verify-ci-workflows.mjs` bestehen alle neuen Fixtures.
    - Gates: `./scripts/pf check`,
      `./scripts/pf test --tier fast --tier contract --strict`,
      `./scripts/pf build`.

- [ ] **E2.3 — Private `@/sources/<mod>/*`-Leaks einkapseln & `verifySourceAudio`-Entscheidungsgate.**

  - **Abhängigkeit:** `E2.2` (vollständiger Boundary-Guard liegt vor).
  - **Zielowner & betroffene Dateien:**
    - `src/sources/registry.ts`, `src/sources/arte/*`, `src/sources/srf/client.ts`,
      `src/sources/youtube/*`,
    - alle **9 externen Dateien (11 Import-Zeilen)** mit direkten
      Sendermodul-Unterordner-Importen:
      `src/app/api/search/route.ts`, `src/app/api/settings/route.ts`,
      `src/app/api/youtube/catalogue/route.ts`,
      `src/matching/series-programme.ts`,
      `src/orchestration/{sonarr-rss,tv-search-candidates,mediathek-search,youtube/registry-store}.ts`,
      `src/transports/youtube.ts`,
    - `scripts/tooling/verify-architecture-boundaries.mjs`,
      `scripts/test/verify-matrix-self-check.mjs`,
    - bei Pfad A des Entscheidungsgates: `src/sources/ard/ard-cdn-evidence.test.ts`,
      `src/sources/youtube/resolve.test.ts`,
      `tests/integration/sources-enrichment-runtime.test.ts`,
      `tests/integration/source-workers-runtime.test.ts`.
  - **Umsetzung:**
    1. **Private Sendermodul-Unterordner hinter den 5 Top-Level-Fassaden sperren:**
       - `clearSrfTokenCache` registriert sich über `registerCacheClearHook`
         (entfernt den direkten `@/sources/srf/client`-Import in
         `src/app/api/settings/route.ts`).
       - Legitime ARTE-, SRF- und YouTube-Aufrufe aus den übrigen 8 Dateien
         laufen über schmale Exporte in `src/sources/registry.ts`.
       - `verify-architecture-boundaries.mjs` verbietet außerhalb von
         `src/sources/**` Importe in die 7 privaten Unterordner
         `@/sources/(ard|zdf|arte|srf|orf|youtube|generic)(/.*)?`, während die
         **5** legitimen Top-Level-Fassaden (`@/sources/registry`,
         `@/sources/types`, `@/sources/enrichment-store`,
         `@/sources/facts-hydration`, `@/sources/enrichment-renditions`)
         ausdrücklich erlaubt bleiben.
    2. **Explizites Entscheidungsgate für `verifySourceAudio` / `verifyYoutubeAudio`:**
       - **Prüfung vor Umsetzung:** Prüfen, ob nach Abschluss von
         `todo/systematic-matching-and-enrichment.md` ein echter Produktionsaufrufer
         für `verifySourceAudio` (`src/sources/registry.ts`) oder
         `verifyYoutubeAudio` (`src/sources/youtube/audio.ts`) existiert
         (`src/server/audio-language.ts` nutzt bewusst ausschließlich das
         eingefrorene `JobSpec.audioLanguage`).
       - **Pfad A (Standard bei 0 Produktionsaufrufern):** `verifySourceAudio`
         und `verifyYoutubeAudio` sauber entfernen; die zugehörigen
         Test-Assertions in allen **4** Testdateien (`ard-cdn-evidence.test.ts`,
         `src/sources/youtube/resolve.test.ts`,
         `tests/integration/sources-enrichment-runtime.test.ts`,
         `tests/integration/source-workers-runtime.test.ts`) auf direkte
         Prüfung von `SourceFacts`, `sourceAudioEvidence` und
         `JobSpec.audioLanguage` umstellen (0 Verlust an fachlicher
         Testabdeckung!).
       - **Pfad B (nur bei ausdrücklichem Produktwunsch):** `verifySourceAudio`
         produktiv in `src/sources/canary.ts` konsumieren und dokumentieren.
  - **Erhaltener Vertrag & Ausschlüsse:** Alle bestehenden Importe auf die 5
    Top-Level-Fassaden bleiben unverändert funktionsfähig; alle Sender- und
    Sprachverträge bleiben unverändert streng.
  - **Binäre Abnahme & Gates:**
    - `verify-architecture-boundaries.mjs` schlägt in Negativ-Fixture
      (`verify-matrix-self-check.mjs`) nachweislich fehl bei
      `@/sources/arte`-Import aus `src/app/api/search/route.ts` und erlaubt
      `@/sources/enrichment-store` sowie `@/sources/enrichment-renditions`
      weiterhin mit 0 Verstößen.
    - Gates: `./scripts/pf check`,
      `./scripts/pf test --tier fast --tier contract --strict`,
      `./scripts/pf build`.

- [ ] **E2.4 — Legacy-`ContentProvider`-Interfaces entfernen & Knip `exports`/`types` (229 Findings) auf 0 bringen.**

  - **Abhängigkeit:** `E2.3` (`verifySourceAudio`-Gate geklärt).
  - **Zielowner & betroffene Dateien:**
    - `src/types/provider.ts` (~175 LOC ungenutzte Legacy-`ContentProvider`*-Interfaces entfernen),
    - `knip.json` (`"exports"` und `"types"` aus `"exclude"` entfernen),
    - betroffene Module mit überexportierten internen Helfern/Typen (aktueller
      Stand: 165 ungenutzte Exports + 64 ungenutzte Typen = 229 Findings —
      gezielt `export` entfernen statt Code blind zu löschen, sofern intern
      genutzt!).
  - **Umsetzung:**
    1. Ungenutzte historische RundfunkArr-Provider-Interfaces in
       `src/types/provider.ts` (`ContentProvider`, `ProviderContentItem`,
       `ProviderDownloadInfo`, `ProviderCapabilities`, `ProviderStatus`,
       `ProviderConfig`, `ProviderVideoUrls`, `ProviderCountry`,
       `ProviderSearchQuery`) entfernen; aktiv genutzte Transport-,
       `StagedSubtitleTrack`- & MKV-Typen behalten.
    2. Alle von `node node_modules/knip/bin/knip.js --include exports,types`
       gemeldeten ungenutzten Exports/Types systematisch bereinigen:
       - intern genutzte Funktionen/Konstanten: `export` entfernen (private
         Modul-Sichtbarkeit → klarere Schnittstellen!),
       - wirklich tote, nirgends genutzte Funktionen/Re-Exports: entfernen.
    3. In `knip.json` `"exclude"` von `["exports", "types", "enumMembers"]`
       auf `["enumMembers"]` verengen, sodass `code.dead-code` dauerhaft auch
       ungenutzte Exports und Typen blockiert.
  - **Erhaltener Vertrag & Ausschlüsse:** 0 Verhaltensänderung an
    Produktionslogik oder Tests; keine Schwächung der Knip-Konfiguration durch
    neue `ignore*`-Freifahrtscheine.
  - **Binäre Abnahme & Gates:**
    - `node node_modules/knip/bin/knip.js` (mit aktivem `exports`/`types`-Check)
      meldet **0 Findings**.
    - Gates: `./scripts/pf check`,
      `./scripts/pf test --tier fast --tier contract --strict`,
      `./scripts/pf build`.

---

## Phase 3 (`E3`) — Deklarative Erweiterbarkeit

Ziel: Env-Konfiguration, Settings, Sendermodule, Transporte und Webhook-Formate
deklarativ, client-/server-sauber und typsicher schneiden.

- [ ] **E3.1 — Node-freie zentrale Env-/Secret-Konfiguration (`src/lib/env.ts`) & `DOWNLOAD_FOLDER_PATH`-Vertrag.**

  - **Abhängigkeit:** `E1.2` (`getDatabaseIdentity`), `E1.3` (`LOG_LEVEL`/`LOG_FORMAT`).
  - **Zielowner & betroffene Dateien:**
    - `src/lib/env.ts` (neu, ≤ 220 LOC — **strikt Node-free**, kein `node:fs`-
      oder `credential-settings.ts`-Import!) + `src/lib/env.test.ts` (neu),
    - `src/lib/settings-redaction.ts` (`CREDENTIAL_ENV` als `as const`,
      exportiert `CredentialSettingKey`),
    - `src/lib/logger.ts` (liest alle 13 Secret-Namen direkt aus
      `SERVER_SECRET_ENVS` in `src/lib/env.ts` + nutzt `getLogConfig()`),
    - alle bisherigen direkten `process.env`-Aufrufer für `PINGUFUNK_PUBLIC_URL`
      (5 Dateien), `DOWNLOAD_TEMP_PATH` (4 Dateien),
      `DOWNLOAD_FOLDER_PATH_MAPPING` (5 Dateien),
      `PINGUFUNK_CATALOGUE_SQLITE_PATH`, `PINGUFUNK_FFMPEG_PATH`,
      `PINGUFUNK_FFPROBE_PATH`, `RULESETS_URL`, `SHOWS_URL`, `VITEST`,
    - `src/lib/download-paths.ts`, `src/downloads/categories.ts`,
      `scripts/download-directories.mjs` (explizit konsistenter Vertrag),
    - `test-matrix/domains/matching-protocol.json`.
  - **Umsetzung:**
    1. **Single Owner `src/lib/env.ts` (strikt browser-/client-sicher ohne `node:fs`):**
       - Deklarative Konstanten `RUNTIME_ENV_SPEC` (alle produktiven Env-Vars
         inkl. Default & Kurzbeschreibung) und `SERVER_SECRET_ENVS` (alle **13**
         Secret-Paare: 9 aus `CREDENTIAL_ENV` + `DATABASE_URL`,
         `PINGUFUNK_UI_PASSWORD`, `PINGUFUNK_WEBHOOK_URL`,
         `PINGUFUNK_WEBHOOK_TOKEN`) — direkt konsumiert von `logger.ts` und
         später von `verify-docs-contracts.mjs` (`E6.5`).
       - Einheitliche Parser-Helfer: `getPublicUrl()` (beendet 5-fache
         Duplikation), `getDownloadFolderPathEnv()`, `getDownloadTempPath()`,
         `getDownloadPathMapping()`, `getCatalogueSqlitePath()`,
         `getToolBinaryPath("ffmpeg" | "ffprobe")`, `getLogConfig()`,
         `isTestRuntime()`.
    2. **Ehrlicher 2-Stufen-Vertrag für `DOWNLOAD_FOLDER_PATH` (ohne lokales `yarn dev` zu brechen!):**
       - Explizit gesetzter DB-Setting-Wert (`download.path`) oder
         `DOWNLOAD_FOLDER_PATH`-Env hat Vorrang; als lokaler Non-Root-Fallback
         (wenn beides ungesetzt ist) bleibt `path.join(process.cwd(), "downloads")`
         in `download-paths.ts` und im eigenständigen Container-Skript
         `scripts/download-directories.mjs` konsistent erhalten, während
         Docker/UI-Defaults klar als `"/downloads"` dokumentiert und über einen
         Vertragstest (`env.test.ts`) abgesichert sind (kein Cross-Import aus
         `scripts/` nach `src/`!).
  - **Erhaltener Vertrag & Ausschlüsse:** `scripts/download-directories.mjs`
    bleibt im `runner`-Image ohne `src/` eigenständig lauffähig; lokales
    `yarn dev` ohne `/downloads`-Rechte funktioniert weiter; `*_FILE`-I/O bleibt
    vollständig in `credential-settings.ts` und `scripts/database-config.mjs`.
  - **Binäre Abnahme & Gates:**
    - `src/lib/env.test.ts` verifiziert `getPublicUrl()` (Subpath, Userinfo-
      Ablehnung, ungültige URL), `DOWNLOAD_TEMP_PATH`-/`MAPPING`-Fallback und
      dass alle 13 Secrets aus `SERVER_SECRET_ENVS` durch `redactText` erfasst
      werden.
    - Gates: `./scripts/pf check`,
      `./scripts/pf test --tier fast --tier contract --strict`,
      `./scripts/pf build`.

- [ ] **E3.2 — Typsichere Settings-API, strenger `SettingsContext`/`useSettingsForm` & gezielte Cache-Invalidierung.**

  - **Abhängigkeit:** `E1.5` (`useSettingsForm` in `src/hooks/`), `E3.1`
    (`CREDENTIAL_ENV as const` & `CredentialSettingKey`).
  - **Zielowner & betroffene Dateien:**
    - `src/lib/settings.ts`, `src/lib/settings-schema.ts`,
    - `src/lib/radarr-settings.ts` (entfernen; Consumer
      `src/inventory/radarr-provider.ts:89,154` direkt auf `configuredSetting` /
      `getNumberSetting` umstellen **und** verwaisten Eintrag in
      `test-matrix/domains/metadata-inventory.json:56` entfernen!),
    - `src/contexts/settings-context.tsx`, `src/hooks/use-settings-form.ts`,
      `src/app/setup/page.tsx`, `src/app/settings/*.tsx`,
    - `src/app/api/settings/route.ts`,
    - `tests/integration/settings-runtime.test.ts`.
  - **Umsetzung:**
    1. **Typsichere Settings-Reader (`src/lib/settings.ts`):**
       - `getSetting<K extends WritableSettingKey>(key: K)` für Produkt-Settings
         plus separates `getCredentialSetting(key: CredentialSettingKey)` für
         Secrets.
       - Typsichere Helfer `getBooleanSetting(key)`, `getNumberSetting(key)`,
         `getEnumSetting(key)` auf Basis von `configuredSetting` (beendet
         verstreutes `=== "true"` vs. `!== "false"` und failt closed bei
         korrupten DB-Werten).
       - Redundantes `src/lib/radarr-settings.ts` (`RADARR_DEFAULT_SETTINGS`,
         `validateRadarrSetting`) auflösen, `src/inventory/radarr-provider.ts`
         direkt auf `settings-schema.ts` / `settings.ts` umstellen und den
         Eintrag aus `test-matrix/domains/metadata-inventory.json:56` entfernen.
    2. **Client-Typ-Parität ohne `[key: string]: string`-Schlupfloch:**
       - `Settings` in `src/contexts/settings-context.tsx` direkt als
         `Record<WritableSettingKey, string> & Partial<Record<CredentialSettingKey, string>>`
         ableiten; `useSettingsForm` und `updateSetting`/`updateSettings` im
         selben Commit typsicher auf `WritableSettingKey` verengen.
    3. **Feingranulare Cache-Invalidierung (`src/app/api/settings/route.ts`):**
       - `invalidateSettingConsumers(changedKeys)` invalidiert nur betroffene
         Consumer (Ändern von `notifications.*` oder `download.history*`
         flusht keine Metadaten-, RSS- oder SRF-Caches mehr; `matching.*`,
         `provider.*`, `api.*`, `cache.*` invalidieren gezielt ihre Consumer).
  - **Erhaltener Vertrag & Ausschlüsse:** `withSettingsSnapshot`-Isolation,
    `GET/POST /api/settings`-Antwortformat und `X-Pingufunk-*`-Header bleiben
    100 % abwärtskompatibel.
  - **Binäre Abnahme & Gates:**
    - `tests/integration/settings-runtime.test.ts` belegt: (a) Ändern von
      `notifications.expiringDays` lässt `tvdbCache`/RSS-Snapshots intakt,
      während Ändern von `matching.minDuration` sie leert; (b) `getBooleanSetting`
      nutzt `DEFAULT_PRODUCT_SETTINGS` bei `null` und wirft
      `SettingConfigurationError` bei korruptem DB-Wert.
    - Gates: `./scripts/pf check`,
      `./scripts/pf test --tier fast --tier contract --strict`,
      `./scripts/pf build`.

- [ ] **E3.3 — Deklaratives `SourceModule`-Capability-Modell (client-sichere Metadaten & 1-Modul-Erweiterbarkeit).**

  - **Abhängigkeit:** `E2.3` (keine privaten Sendermodul-Leaks), `E3.2`
    (typsichere Settings).
  - **Zielowner & betroffene Dateien:**
    - `src/sources/types.ts` (bleibt **strikt client-sicher**! Exportiert
      `SOURCE_MODULE_DISPLAY_NAMES` & `SourceModule`-Capability-Typen),
    - `src/sources/modules.ts`, `src/sources/registry.ts`,
      `src/sources/batch-enrichment.ts`, `src/sources/facts-hydration.ts`,
      `src/sources/canary.ts`,
    - alle 7 Sendermodule `src/sources/{ard,zdf,arte,srf,orf,youtube,generic}/index.ts`
      plus `src/sources/arte/player.ts:157`,
    - `src/types/index.ts:72`, `src/orchestration/sonarr-rss.ts`,
      `src/matching/series-programme.ts`, `src/matching/sonarr-matcher.test.ts`
      (für Umstellung `arteVerifiedVideoId` → `verifiedProviderItemId`),
    - `src/orchestration/availability-context.ts` (`sourceDisplayName`),
    - `src/orchestration/mediathek-search.ts`,
    - `src/server/enrichment-worker.ts` (nutzt `enrichmentProfile.warmupLane`
      statt `isYoutubeItem`-Sonderfall),
    - `src/app/settings/enrichment-cache-card.tsx` (importiert ausschließlich
      client-sicheres `SOURCE_MODULE_DISPLAY_NAMES` aus `@/sources/types`,
      **niemals** `modules.ts`/`registry.ts`!),
    - `src/sources/sources.test.ts`, `src/sources/canary.test.ts`.
  - **Umsetzung:**
    1. **Deklarative Capabilities am `SourceModule`-Vertrag:**
       - Jedes Sendermodul deklariert selbst:
         - `displayName: string` (synchron mit client-sicherem
           `SOURCE_MODULE_DISPLAY_NAMES` in `src/sources/types.ts`, per
           Unit-Test abgesichert — ersetzt `sourceDisplayName()`-`if`-Kette in
           `availability-context.ts` und `moduleLabel` in
           `enrichment-cache-card.tsx`),
         - `enrichmentProfile: { timeoutMs: number; maxConcurrency: number; fallbackToGeneric: boolean; warmupLane: "http" | "subprocess" }`
           (ersetzt hartkodierte `mod.id === "youtube"`/`"generic"`-Zweige in
           `batch-enrichment.ts` und `isYoutubeItem` in `enrichment-worker.ts`),
         - `enabledSettingKey?: WritableSettingKey` und optional
           `providerCard?: { id: string; name: string; country: "DE" | "CH" | "AT" | "INT"; capabilities: { supportsHls: boolean; supportsDirectDownload: boolean; requiresProxy: boolean; hasOfficialApi: boolean } }`
           (ersetzt die 4 hartkodierten Blöcke + `orfSource.getStatus!()` in
           `getProvidersOverview()`, bei vollständigem Erhalt des
           `"mediathekview"`-Dacheintrags!),
         - `canaryChannels?: readonly string[]` (speist `src/sources/canary.ts`).
    2. **Sender-spezifische Lecks vollständig bereinigen:**
       - `arteVerifiedVideoId?: string` über alle Producer & Consumer
         (`src/types/index.ts:72`, `src/sources/types.ts`,
         `src/sources/arte/player.ts:157`, `src/sources/facts-hydration.ts`,
         `src/orchestration/sonarr-rss.ts`, `src/matching/series-programme.ts`,
         `src/matching/sonarr-matcher.test.ts`) durch modul-neutrales
         `verifiedProviderItemId?: { sourceModule: SourceModuleId; id: string }`
         ersetzen.
       - Tote Parameter `_quality`, `_hlsEnabled` und `_foreground` in
         `src/sources/batch-enrichment.ts` (samt Aufrufern) entfernen.
  - **Erhaltener Vertrag & Ausschlüsse:** Bestehende Enrichment-Timeouts
    (4 s HTTP / 10 s YouTube, max. 2 YouTube-Subprozesse), `/api/providers`-
    Antwortformat inkl. `mediathekview`-Dacheintrag, `SourceEnrichment`-Schema
    und Next.js Client-Bundle-Trennung bleiben 100 % gewahrt.
  - **Binäre Abnahme & Gates:**
    - Kausaler Erweiterbarkeitstest in `src/sources/sources.test.ts`: ein
      in-memory injiziertes 8. `SourceModule` steuert sein Timeout, seine
      Parallelität, sein Generic-Fallback-Verhalten und seinen `displayName`
      vollständig deklarativ; Paritätstest verifiziert
      `SOURCE_MODULE_DISPLAY_NAMES[mod.id] === mod.displayName` für alle 7
      Module.
    - `next build` (`./scripts/pf build`) bestätigt 0 Server-Module im
      Client-Bundle.
    - Gates: `./scripts/pf check`,
      `./scripts/pf test --tier fast --tier contract --strict`,
      `./scripts/pf build`.

- [ ] **E3.4 — Einheitliche `TRANSPORT_REGISTRY` (`mp4`/`hls`/`youtube`) & SSRF-sichere SRF-HLS-Entkopplung.**

  - **Abhängigkeit:** `E2.1` (`transports`/`server`-Grenze), `E3.2` (typsichere Settings).
  - **Zielowner & betroffene Dateien:**
    - `src/lib/job-spec.ts`, `src/lib/stream-url.ts`, `src/types/provider.ts`,
    - `src/transports/{dispatch,mp4,hls,youtube}.ts`,
    - `src/sources/srf/index.ts` (bereits Eigentümer von `srfUrnFromUrl` /
      `srfUrnFromReference` in `resolveStream`, Zeile 248),
    - `src/lib/settings-schema.ts` (`DOWNLOAD_WORKER_SETTINGS`),
    - `src/server/download-worker-state.ts`,
    - `src/server/worker/{supervisor,job-runner,recovery}.ts`,
    - `src/app/settings/general-settings-cards.tsx`,
    - `tests/integration/source-workers-runtime.test.ts`,
      `tests/integration/media-expectations-runtime.test.ts`.
  - **Umsetzung:**
    1. **Namensbruch `"mediathek"` vs. `"mp4"` über `TRANSPORT_REGISTRY` auflösen:**
       - Einheitliche kanonische Transport-IDs `["mp4", "hls", "youtube"]`
         durchgängig in `JobSpec`, `TRANSPORT_REGISTRY`, `DOWNLOAD_WORKER_SETTINGS`,
         `download-worker-state.ts`, `supervisor.ts`, `recovery.ts` und
         `job-runner.ts` nutzen (inkl. Test-Update für `workerLimits.mp4` in
         `source-workers-runtime.test.ts:213`).
       - `TransportDescriptor` deklariert `id`, `label`, `parallelSettingKey`,
         `adapter`, `supportsCatalogueMetadata`, `supportsProgrammeRevalidation`;
         `job-runner.ts` und `general-settings-cards.tsx` lesen deklarativ
         daraus (historische `job_spec_v1`- und `v1`–`v7`-DB-Zeilen bleiben
         100 % les- und verarbeitbar!).
    2. **Obsolete SRF-URN-Sonderlogik SSRF-sicher aus `src/transports/hls.ts` entfernen (OHNE DNS-Rebinding-Lücke!):**
       - Die überflüssige `srfUrnFromUrl`/`urn.replace(/^urn:/, "srgssr:")`-
         Umschreibung aus `src/transports/hls.ts:39-44` entfernen —
         `src/sources/srf/index.ts:248` löst bereits sowohl
         `https://www.srf.ch/play/tv/redirect/detail/<id>` als auch
         `srgssr:urn:srf:video:<id>` eigenständig in `resolveStream` auf;
         `isStreamingUrl` (`src/lib/stream-url.ts`) lässt explizit beide
         SRF-Formen (plus `*.m3u8`) zu.
       - **Zwingende 2-Phasen-SSRF-Invariante in `src/transports/hls.ts`:**
         - **Phase 1 (vor `resolveSourceStream`):** Für **jede**
           `http:`/`https:`-URL (`/^https?:/i.test(streamUrl)`, inkl.
           `https://www.srf.ch/play/tv/redirect/detail/<id>`) **zwingend**
           zuerst `await assertSafePublicDownloadTarget(streamUrl)` ausführen
           (verhindert DNS-Rebinding-/Intranet-Fetches in ARD-/ZDF-/ORF-HLS-Resolvern!).
           Nur das synthetische Nicht-HTTP-Schema `srgssr:urn:...` überspringt
           Phase 1 und darf ausschließlich über `resolveSourceStream` aufgelöst
           werden.
         - **Phase 2 (nach `resolveSourceStream`):** Fail-closed prüfen, dass
           `finalVideoUrl` (sowie `audioUrl` / `secondaryAudio.url`, falls
           gesetzt) gültige `http:`/`https:`-URLs sind und **ausnahmslos**
           `await assertSafePublicDownloadTarget(...)` bestehen (jedes
           unaufgelöste `srgssr:`/`urn:` bricht fail-closed ab!).
  - **Erhaltener Vertrag & Ausschlüsse:** Alle SRF-, ARTE-, ZDF-, ARD-HLS- und
    MP4-/YouTube-Downloads sowie historische Queue-/History-Jobs funktionieren
    nahtlos; 0 SSRF-Regression auf HTTP(S)- oder aufgelösten Stream-URLs.
  - **Binäre Abnahme & Gates:**
    - Kausale Tests in `tests/integration/source-workers-runtime.test.ts`
      (SQLite + PostgreSQL 18) belegen: (a) SRF-HLS-Download (sowohl via
      `https://www.srf.ch/play/tv/redirect/detail/<id>` als auch via
      `srgssr:urn:srf:video:<id>`) läuft über `resolveSourceStream` +
      Post-Resolution-SSRF-Check grün durch;
      (b) eine `http(s)://`-URL, die per DNS auf Loopback/Private-IP auflöst,
      wird **vor** `resolveSourceStream` abgelehnt (0 Outbound-Fetch!);
      (c) eine von `resolveSourceStream` zurückgelieferte Loopback-/Private-IP-URL
      oder eine unaufgelöste `srgssr:`-URL wird fail-closed abgelehnt;
      (d) alle 3 Lanes (`mp4`, `hls`, `youtube`) respektieren ihre
      `download.parallel.*`-Limits.
    - Desktop-only Visual QA (`pingufunk-visual-qa`) auf `/settings` Tab
      _Allgemein_ (Parallelitäts-Inputs): 0 Konsolen-/Netzwerkfehler; Prüfreste
      entfernen.
    - Gates: `./scripts/pf check`,
      `./scripts/pf test --tier fast --tier contract --strict`,
      `./scripts/pf test --suite database.postgresql --strict` (Dev-Host/CI),
      `./scripts/pf build`.

- [ ] **E3.5 — Client-sicheres `notification-format-meta.ts` & deklarative `NOTIFICATION_FORMAT_REGISTRY`.**

  - **Abhängigkeit:** `E3.2` (`settings-schema.ts`).
  - **Zielowner & betroffene Dateien:**
    - `src/lib/notification-format-meta.ts` (neu, ≤ 90 LOC — **strikt
      client-sicher**, 0 Imports auf `logger.ts`/`env.ts`!),
    - `src/lib/notification-formats.ts` (server-seitig: `NOTIFICATION_FORMAT_REGISTRY`
      mit `formatRequest`-Implementierungen),
    - `src/lib/notifications.ts`, `src/lib/settings-schema.ts`,
    - `src/app/settings/notifications-settings-card.tsx` (importiert
      ausschließlich `notification-format-meta.ts`!),
    - `src/lib/notifications.test.ts`.
  - **Umsetzung:**
    1. **Client-/Server-Trennung herstellen:**
       - `src/lib/notification-format-meta.ts` exportiert als einzige Quelle
         `NOTIFICATION_FORMATS`, `NotificationFormat`,
         `NOTIFICATION_FORMAT_META` (`label`, `hint`, `requiresTelegramChatId`,
         `requiresTokenPair`) und `isValidTelegramChatId`.
       - `src/lib/settings-schema.ts` und
         `src/app/settings/notifications-settings-card.tsx` importieren
         ausschließlich aus `notification-format-meta.ts` — entfernt damit den
         bisherigen transitiven `logger.ts`-Import im Browser-Bundle!
    2. **Deklarative Formatter-Map (`src/lib/notification-formats.ts`):**
       - Die lange `if`-Kette in `formatWebhookRequest()` durch eine
         vollständig typisierte `Record<NotificationFormat, WebhookFormatter>`-Map
         ersetzen; `src/lib/notifications.ts` prüft `requiresTelegramChatId` /
         `requiresTokenPair` aus `NOTIFICATION_FORMAT_META` statt hartkodierter
         Format-Strings.
  - **Erhaltener Vertrag & Ausschlüsse:** Alle 6 Webhook-Formate (`generic`,
    `ntfy`, `gotify`, `discord`, `telegram`, `pushover`) erzeugen byte-identische
    HTTP-Header und Payloads; SSRF-Schutz (`redirect: "error"`, 5 s Timeout)
    und Secret-Redaktion bleiben unverändert.
  - **Binäre Abnahme & Gates:**
    - `src/lib/notifications.test.ts` bestätigt alle 6 Formate inkl.
      Telegram-Chat-ID- und Pushover-Paar-Validierung.
    - Desktop-only Visual QA (`pingufunk-visual-qa`) auf `/settings` Tab
      _Allgemein_ (Webhook-Format-Dropdown + Hilfetextwechsel): 0 Konsolen-/
      Netzwerkfehler; Prüfreste entfernen.
    - Gates: `./scripts/pf check`,
      `./scripts/pf test --tier fast --tier contract --strict`,
      `./scripts/pf build`.

---

## Phase 4 (`E4`) — Querschnitts-Vereinheitlichung & Entflechtung der Kern-Monolithen

Ziel: Einheitliche Fehler-/API-Schichten im Backend und Frontend sowie
Zerlegung aller verbliebenen Orchestrator- und UI-Monolithen auf ≤ 450 LOC.

- [ ] **E4.1 — Einheitliche `PingufunkError`-Hierarchie, `isPrismaErrorCode` (7 Stellen), `boundedRead` & `sab-api.ts` ≤ 450 LOC.**

  - **Abhängigkeit:** `E1.3` (`logger.ts`), `E2.1` (`src/lib/download-failure.ts`),
    `E3.1` (`env.ts`).
  - **Zielowner & betroffene Dateien:**
    - `src/lib/errors.ts` (neu, ≤ 120 LOC: `PingufunkError`,
      `isPrismaErrorCode`, `boundedRead`) + `src/lib/errors.test.ts` (neu),
    - Domain-Fehlerklassen (`src/lib/download-paths.ts`,
      `src/lib/source-admission.ts`, `src/lib/enqueue-request.ts`,
      `src/lib/job-spec.ts`, `src/lib/download-read.ts`,
      `src/lib/credential-settings.ts`, `src/lib/settings-schema.ts`,
      `src/lib/notification-formats.ts`, `src/lib/download-failure.ts`,
      `src/server/worker-lease.ts`),
    - alle **7** bisherigen Prisma-Fehlercode-Prüfstellen:
      `src/downloads/enqueue-intent.ts:102`, `src/lib/download-failure.ts:75,77`,
      `src/server/worker-lease.ts:127`, `src/matching/ruleset-generator.ts:557`,
      `src/app/api/rulesets/route.ts:97,103,130`, `src/app/api/settings/route.ts:313`,
      `src/orchestration/youtube/registry-store.ts:234`,
    - `src/protocol/sab-request-parsers.ts` (neu, ≤ 220 LOC:
      `parseSabIdList`, `resolveInternalAddUrl`, `sabError`, Parameter-Parser),
    - `src/protocol/sab-api.ts` (geschnitten von 628 LOC auf ≤ 420 LOC),
    - `src/app/api/downloads/route.ts` (nutzt geteiltes `boundedRead` &
      `PingufunkError`),
    - `test-matrix/domains/matching-protocol.json`.
  - **Umsetzung:**
    1. **Basisklasse `PingufunkError` (`src/lib/errors.ts`):**
       - Vereinheitlicht `{ code, httpStatus, retryable?, safeMessage?, cause? }`
         über die bestehenden Domain-Fehlerklassen; konsolidiert
         `isPrismaErrorCode(error, code)` über alle 7 Fundstellen und zieht
         `boundedRead` als einzige geteilte Funktion heraus.
    2. **Klarer Statuscode-Vertrag (kein Widerspruch zu SAB-Tests!):**
       - Interne Web-UI-APIs (`/api/downloads` usw.) mappen `PingufunkError`
         einheitlich über `error.httpStatus` (`400` für ungültige Eingaben,
         `409` für Konflikte/Pfad-/Admission-Verstöße).
       - `src/protocol/sab-api.ts` behält bewusst seinen ausgelieferten
         externen SAB-HTTP-Statusvertrag (`409` auf mutierenden Operationen wie
         in `tests/integration/protocol-sab-newznab-runtime.test.ts:710-718`
         getestet, `400` auf Read-Validierungen), nutzt aber intern dieselbe
         `PingufunkError`-Klassifikation und das geteilte `boundedRead`.
    3. **`src/protocol/sab-api.ts` (628 LOC → ≤ 420 LOC) modular schneiden:**
       - `parseSabIdList`, `resolveInternalAddUrl`, `sabError` und reine
         Parameter-Normalisierung nach `src/protocol/sab-request-parsers.ts`
         extrahieren.
  - **Erhaltener Vertrag & Ausschlüsse:** Externe SAB- und Newznab-Protokolle
    bleiben 100 % abwärtskompatibel; alle bestehenden SAB-Integrationstests
    laufen ohne Abschwächung grün.
  - **Binäre Abnahme & Gates:**
    - `src/lib/errors.test.ts` verifiziert `PingufunkError`-Instanzen,
      `isPrismaErrorCode` und `boundedRead`-Timeout-Handling.
    - `src/protocol/sab-api.ts` und `src/protocol/sab-request-parsers.ts`
      liegen beide ≤ 450 LOC.
    - `tests/integration/protocol-sab-newznab-runtime.test.ts` und
      `tests/integration/download-read-runtime.test.ts` bestehen unverändert.
    - Gates: `./scripts/pf check`,
      `./scripts/pf test --tier fast --tier contract --strict`,
      `./scripts/pf build`.

- [ ] **E4.2 — `withApiHandler` für interne Web-UI-APIs, `proxy-test`-Fix & `ui-search.ts`-Extraktion.**

  - **Abhängigkeit:** `E4.1` (`PingufunkError`).
  - **Zielowner & betroffene Dateien:**
    - `src/lib/api-handler.ts` (neu, ≤ 140 LOC: `withApiHandler`) +
      `src/lib/api-handler.test.ts` (neu),
    - `src/orchestration/ui-search.ts` (neu, ≤ 260 LOC: extrahiert
      Such-/Hydration-/Coverage-Orchestrierung aus der 314-LOC-Route
      `src/app/api/search/route.ts`),
    - interne Web-UI-APIs unter `src/app/api/**/route.ts` (u. a.
      `search/route.ts` < 110 LOC, `downloads/route.ts`, `settings/route.ts`,
      `settings/test-connection/route.ts`, `proxy-test/route.ts`,
      `cache/route.ts`, `rulesets/route.ts`, `rulesets/test/route.ts`,
      `auth/login/route.ts`, `catalogue/sync/route.ts`, `inventory/sync/route.ts`,
      `system/orphans/route.ts`, `youtube/catalogue/route.ts`),
    - `test-matrix/domains/matching-protocol.json`.
  - **Umsetzung:**
    1. **Deklarativer Handler-Wrapper (`src/lib/api-handler.ts`):**
       - `withApiHandler({ csrf?, requireWrites?, querySchema?, bodySchema?, scope }, handler)`
         vereinheitlicht `checkCsrfOrigin` (`403`), `writesEnabled()` (`503`),
         Zod-Validierung (`400`), `Cache-Control: no-store`, konsistentes
         `PingufunkError`-Status-Mapping, deutschsprachige UI-Fehlermeldungen
         und redaktiertes `logger.error`.
    2. **Gezielte Route-Fixes im selben Cutover:**
       - `POST /api/proxy-test`: fälschliches `writesEnabled()` entfernen
         (reiner Read-Only-Test analog `POST /api/settings/test-connection`).
       - `src/app/api/search/route.ts` (314 LOC): Such-Orchestrierung nach
         `src/orchestration/ui-search.ts` ziehen und die doppelte
         `NextResponse` → `await result.json()` → `NextResponse`-Serialisierung
         beseitigen.
       - `src/app/api/settings/test-connection/route.ts`: auf allen
         Nicht-JSON-/Fehlerpfaden `await response.body?.cancel()` ergänzen.
       - `GET/POST /api/settings`: behält exakt sein flaches JSON +
         `X-Pingufunk-*`-Header-Format (keine Breaking-API-Änderung).
  - **Erhaltener Vertrag & Ausschlüsse:** Externe Protokoll-Routen
    (`/api/newznab*`, `/api`, `/api/download`), `/api/health` und `/api/events`
    (SSE) bleiben bewusst außerhalb von `withApiHandler`.
  - **Binäre Abnahme & Gates:**
    - `src/lib/api-handler.test.ts` verifiziert CSRF `403`, Write-Gate `503`,
      Zod-Ablehnung `400`, `PingufunkError`-Mapping und `Cache-Control: no-store`.
    - `POST /api/proxy-test` funktioniert kausal auch bei
      `PINGUFUNK_WRITES_ENABLED=0`; `src/app/api/search/route.ts` liegt ≤ 120 LOC.
    - Gates: `./scripts/pf check`,
      `./scripts/pf test --tier fast --tier contract --strict`,
      `./scripts/pf build`.

- [ ] **E4.3 — Transfer- & Worker-Monolithen modular schneiden (`src/transports/download-transfer.ts`, `job-runner.ts`, `enrichment-worker.ts`).**

  - **Abhängigkeit:** `E2.1` (`src/transports/download-transfer.ts`,
    `src/lib/bandwidth-pacer.ts`), `E4.1` (`PingufunkError`).
  - **Zielowner & betroffene Dateien:**
    - `src/lib/abort-sleep.ts` (neu, ≤ 30 LOC, ersetzt dupliziertes
      `sleepWithAbort`/`sleepAbortable`),
    - `src/transports/transfer-resume.ts` (neu, ≤ 180 LOC: Range/If-Range/ETag-
      Validierung) + `src/transports/transfer-resume.test.ts` (neu),
    - `src/transports/transfer-retry.ts` (neu, ≤ 120 LOC: Retry-Policy & Backoff),
    - `src/transports/download-transfer.ts` (644 LOC → ≤ 320 LOC) &
      `src/lib/bandwidth-pacer.ts`,
    - `src/server/worker/job-runner.ts` (≤ 360 LOC),
    - `src/server/subtitles.ts`, `src/server/secondary-audio.ts`,
      `src/lib/ip-safety.ts` (dupliziertes `isLoopbackTestHttpUrl` entfernt),
    - `src/server/enrichment-worker.ts` & `src/server/enrichment-worker.test.ts`,
    - `test-matrix/domains/downloads-transports.json`.
  - **Umsetzung:**
    1. **`src/transports/download-transfer.ts` (644 LOC → ≤ 320 LOC):**
       `downloadFile` sauber in `src/transports/transfer-resume.ts`
       (Range-/ETag-/Last-Modified-/Content-Range-Validierung),
       `src/transports/transfer-retry.ts` (transiente HTTP-/Socket-Retries mit
       `src/lib/abort-sleep.ts`) und schlanken Transfer-Orchestrator aufteilen.
    2. **`job-runner.ts` & `isLoopbackTestHttpUrl` straffen:** Die 6
       wiederholten `if (isCancelled()) { await cleanupCancelledStagingDir(...); return; }`-
       Blöcke durch einen einheitlichen `assertNotCancelled()`-Check +
       zentrales Cleanup im `catch`/`finally` ersetzen; kopiertes
       `isLoopbackTestHttpUrl()` aus `subtitles.ts` und `secondary-audio.ts`
       entfernen und direkt aus `src/lib/ip-safety.ts` nutzen.
    3. **`enrichment-worker.ts` Notification-Entkopplung:**
       `dispatchExpiringSoonNotifications()` aus dem Nebeneffekt von
       `warmWantedInventoryEnrichment()` lösen und über einen eigenen
       periodischen Intervall-Trigger im Worker-Lifecycle ausführen (Tests in
       `enrichment-worker.test.ts` entsprechend kausal anpassen).
  - **Erhaltener Vertrag & Ausschlüsse:** Range-Resume, 32-GiB-/12-h-Limits,
    Bandbreiten-Pacing, `WorkerLease`-Fencing und atomarer Abschluss bleiben
    unverändert.
  - **Binäre Abnahme & Gates:**
    - `src/transports/transfer-resume.test.ts` prüft ETag-Mismatch-Reset auf
      Byte 0 und gültiges `206 Partial Content`; `enrichment-worker.test.ts`
      bestätigt unabhängigen Ablauf-Benachrichtigungs-Trigger; alle bestehenden
      Transfer-/Worker-Tests bleiben grün.
    - Gates: `./scripts/pf check`,
      `./scripts/pf test --tier fast --tier contract --strict`,
      `./scripts/pf test --suite database.postgresql --strict` (Dev-Host/CI).

- [ ] **E4.4 — Matching- & YouTube-Store-Monolithen modular schneiden (`src/orchestration/sonarr-rss.ts`, `ruleset-generator.ts`, `youtube/registry-store.ts`).**

  - **Abhängigkeit:** `E1.2` (Singletons), `E2.2` (`src/orchestration/sonarr-rss.ts`),
    `E4.1` (`PingufunkError` & `isPrismaErrorCode`).
  - **Zielowner & betroffene Dateien:**
    - `src/orchestration/sonarr-rss.ts` (541 LOC → aufgeteilt in
      `src/orchestration/sonarr-rss-inventory.ts` +
      `src/orchestration/sonarr-rss-legacy.ts` + dünnen Einstieg
      `src/orchestration/sonarr-rss.ts`, alle ≤ 350 LOC),
    - `src/matching/ruleset-pattern-analyzer.ts` (neu, ≤ 320 LOC) +
      `src/matching/ruleset-pattern-analyzer.test.ts` (neu),
    - `src/matching/ruleset-generator.ts` (601 LOC → ≤ 320 LOC),
    - `src/orchestration/youtube/registry-refresh.ts` (neu, ≤ 260 LOC:
      periodischer Refresh-Scheduler & Channel-Sync-Ablauf),
    - `src/orchestration/youtube/registry-store.ts` (680 LOC → ≤ 420 LOC),
    - `src/matching/sonarr-matcher.test.ts`,
      `tests/integration/youtube-catalogue-runtime.test.ts`,
      `test-matrix/domains/{matching-protocol,catalogue-sources}.json`.
  - **Umsetzung:**
    1. **`src/orchestration/sonarr-rss.ts` (541 LOC → ≤ 350 LOC je Datei):**
       Inventar-Snapshot-Engine und Legacy-Live-Sonarr-Pfad trennen; teure
       `JSON.stringify(item)`-Deduplizierung über bis zu 5.000 Kandidaten durch
       einen **editions- und slot-sicheren** Kandidaten-Schlüssel ersetzen
       (umfasst alle 3 Video-URLs `url_video_hd`/`url_video`/`url_video_low`,
       `url_website` sowie `audioLanguage`/`originalVersion`/`audioDescription`/
       `signLanguage`/`clearSpeech`, sodass weder `url_video_low`-Only-Items
       noch parallele ARTE-/ARD-Fassungen fälschlich kollabieren!).
    2. **`src/matching/ruleset-generator.ts` (601 LOC → ≤ 320 LOC je Datei):**
       Reine Muster-Analyse/Scoring mit benannten Konstanten
       (`MIN_EPISODE_SAMPLES`, `MIN_MATCH_RATIO` usw.) nach
       `ruleset-pattern-analyzer.ts` extrahieren; unvalidierten Cast
       `as Ruleset["matchingStrategy"]` durch strikte Zod-Validierung ersetzen;
       Boilerplate-JSDocs bereinigen und DB-Fehler strukturiert über
       `PingufunkError`/`isPrismaErrorCode` statt pauschaler Maskierung
       behandeln.
    3. **`src/orchestration/youtube/registry-store.ts` (680 LOC → ≤ 420 LOC):**
       Hintergrund-Refresh-Scheduler und Sync-Orchestrierung nach
       `src/orchestration/youtube/registry-refresh.ts` auslagern; reine
       CRUD-/Registry-Persistenz verbleibt in `registry-store.ts`.
  - **Erhaltener Vertrag & Ausschlüsse:** TV-RSS-Budget-Isolation,
    Ruleset-Generierung und YouTube-Katalog-Verträge bleiben 100 % unverändert;
    `src/lib/languages.ts`, `src/lib/mp4-audio-language.ts`,
    `src/catalogue/filmliste-parser.ts`, `src/sources/zdf/document.ts`,
    `src/inventory/store.ts` und `src/catalogue/sync.ts` bleiben bewusst
    ungeteilt.
  - **Binäre Abnahme & Gates:**
    - `ruleset-pattern-analyzer.test.ts` belegt Ablehnung ungültiger
      `matchingStrategy`-Werte; ein gezielter RSS-Dedup-Test belegt, dass zwei
      Fassungen derselben `url_website` (Standard DE vs. AD/OV) erhalten
      bleiben, während exakte Duplikate entfernt werden.
    - Alle geänderten Dateien liegen ≤ 450 LOC.
    - Gates: `./scripts/pf check`,
      `./scripts/pf test --tier fast --tier contract --strict`,
      `./scripts/pf test --suite database.postgresql --strict` (Dev-Host/CI).

- [ ] **E4.5 — Einheitlicher typisierter Frontend-`apiClient` (`apiFetch` & `apiFetchResponse`) über alle 23 Client-Dateien.**

  - **Abhängigkeit:** `E1.5` (bereinigte UI-Dateien), `E4.2` (einheitliche
    UI-API-Fehlermeldungen).
  - **Zielowner & betroffene Dateien:**
    - `src/lib/api-client.ts` (neu, ≤ 130 LOC: `apiFetch<T>`,
      `apiFetchResponse<T>`, `ApiClientError`) + `src/lib/api-client.test.ts` (neu),
    - alle 23 UI-Dateien mit insgesamt 40 rohen `fetch("/api/...")`-Aufrufen
      (inkl. `src/contexts/settings-context.tsx`,
      `src/hooks/use-content-search.ts`,
      `src/components/{job-diagnosis,layout/sidebar,shared/connection-test-button}.tsx`,
      `src/app/{page,login/page,search/page,shows/page,downloads/page,logs/page,logs/match-debugger,rulesets/page,setup/page,settings/*}.tsx`),
    - `test-matrix/domains/ui.json` (`src/lib/api-client.ts` in
      `ui.pages-and-components.paths` ergänzen),
    - `test-matrix/domains/matching-protocol.json` (`src/lib/api-client.ts` in
      `paths` sowie `src/lib/api-client.test.ts` in `protocol.unit` aufnehmen,
      läuft zudem über `unit.all`).
  - **Umsetzung:**
    1. **Zwei schlanke Einstiege in `src/lib/api-client.ts`:**
       - `apiFetch<T>(url, options?)`: setzt `cache: "no-store"`, kombiniert
         `options.signal` mit `AbortSignal.timeout(options.timeoutMs ?? 15_000)`,
         parst JSON fehlerfest (`res.json().catch(() => null)`) und wirft bei
         `!res.ok` eine typisierte `ApiClientError({ status, message, headers })`.
       - `apiFetchResponse<T>(url, options?)`: liefert `{ data, headers, status }`
         für Consumer, die HTTP-200-Response-Header oder Export-Antworten
         auswerten (`src/contexts/settings-context.tsx` für die 5
         `X-Pingufunk-*`-Header, `config-backup-card.tsx` für Export-Antworten).
    2. Alle 40 direkten `fetch("/api/...")`-Calls in den 23 Client-Dateien auf
       `apiFetch` bzw. `apiFetchResponse` umstellen.
  - **Erhaltener Vertrag & Ausschlüsse:** `EventSource("/api/events")` in
    `src/hooks/use-live-events.ts` und der dedizierte Idempotenz-Helfer
    `src/lib/ui-enqueue.ts:84` (eigenes `X-Pingufunk-Enqueue-Key`-Protokoll)
    bleiben bewusst unverändert; kein neues npm-Paket (kein React-Query/SWR —
    KISS!).
  - **Binäre Abnahme & Gates:**
    - `src/lib/api-client.test.ts` verifiziert Timeout-Abbruch,
      `AbortSignal`-Weiterleitung, fehlerfestes Nicht-JSON-Error-Handling und
      `apiFetchResponse`-Header-Durchreichung.
    - `rg '\bfetch\(' src/app/ src/components/ src/hooks/ src/contexts/ --glob '!src/app/api/**' --glob '!**/*.test.*'`
      liefert **0 Treffer**.
    - Gates: `./scripts/pf check`,
      `./scripts/pf test --tier fast --tier contract --strict`,
      `./scripts/pf build`.

- [ ] **E4.6 — UI-Monolithen entflechten (`downloads/page.tsx`, `matching-settings-cards.tsx`, `youtube-settings.tsx`, `general-settings-cards.tsx`).**

  - **Abhängigkeit:** `E3.2` (typsichere Settings), `E4.5` (`apiClient`).
  - **Zielowner & betroffene Dateien:**
    - `src/app/downloads/use-downloads.ts` (neu, ≤ 240 LOC — bewusst direkt
      neben `downloads/page.tsx`, `queue-controls.tsx` & `history-controls.tsx`
      in `src/app/downloads/`, sodass `src/hooks/` 0 illegale Imports auf
      `downloads` oder `app` erhält!),
    - `src/app/downloads/page.tsx` (501 LOC → ≤ 300 LOC),
    - `src/app/settings/arr-integration-card.tsx` (neu, generisch für Sonarr & Radarr),
    - `src/app/settings/sync-status-card.tsx` (neu, generisch für Inventory & Catalogue),
    - `src/app/settings/matching-settings-cards.tsx` (692 LOC → ≤ 320 LOC),
    - `src/app/settings/youtube-mapping-list.tsx` (neu, ≤ 300 LOC),
    - `src/app/settings/youtube-settings.tsx` (544 LOC → ≤ 320 LOC),
    - `src/app/settings/general-settings-cards.tsx` (vollständige
      Client-Validierung für `download.path` & `download.parallel.*`).
  - **Umsetzung:**
    1. **`downloads/page.tsx` → `src/app/downloads/use-downloads.ts`:** State,
       Pagination, Filter, `AbortController`/Generation-Gate, SSE-Koordination
       (`useLiveEvents`) und Queue-/History-Mutationen in den lokalen
       Seiten-Hook auslagern (`downloads/page.tsx` bleibt reine
       Desktop-Präsentation ≤ 300 LOC; `architecture.guard` bleibt 0 Verstöße).
    2. **Settings-Karten entflechten:** Copy-Paste zwischen
       `SonarrMetadataCard`/`RadarrMetadataCard` (~95 LOC) in
       `ArrIntegrationCard` und zwischen `InventorySyncCard`/`CatalogueSyncCard`
       in `SyncStatusCard` konsolidieren; `youtube-settings.tsx` durch
       `youtube-mapping-list.tsx` teilen.
    3. **Client-Validierung in `general-settings-cards.tsx` schließen:**
       `aria-invalid` + präzises Fehlerfeedback über `normalizeSetting` aus
       `settings-schema.ts` auch für `download.path` und alle
       `download.parallel.*`-Felder ergänzen.
  - **Erhaltener Vertrag & Ausschlüsse:** Exakt gleiches Desktop-Layout, keine
    neuen Routen oder UI-Dependencies; SSE-Live-Updates und Bestätigungsdialoge
    bleiben unverändert.
  - **Binäre Abnahme & Gates:**
    - **Jede** UI-Datei unter `src/app/**/*.tsx` liegt ≤ 450 LOC (einschließlich
      `setup/page.tsx` und `shows/page.tsx` aus `E1.5`).
    - Desktop-only Visual QA (`pingufunk-visual-qa`) auf `/downloads` und
      `/settings` (Tabs _Allgemein_, _Matching_, _YouTube_): Matched-Screenshots,
      0 Konsolen- und 0 Netzwerkfehler; temporäre Prüfreste entfernen.
    - Gates: `./scripts/pf check`,
      `./scripts/pf test --tier fast --tier contract --strict`,
      `./scripts/pf build`.

---

## Phase 5 (`E5`) — Vollständige Test-Pyramide, UI-Tests & Coverage-Thresholds

Ziel: 100 % API-Route-Testabdeckung, `empty_catch = 0` im Test-Ratchet,
automatisierte UI-/Hook-Tests (`unit-ui`) und V8-Coverage über ganz `src/`.

- [ ] **E5.1 — Fehlende 5 API-Route-Tests, `/api/newznab/api`-Re-Export-Test, `transports`/`sab-api`-Unit-Tests & `database.empty_catch = 0`.**

  - **Abhängigkeit:** `E3.4` (`TRANSPORT_REGISTRY`), `E4.2` (`withApiHandler`).
  - **Zielowner & betroffene Dateien:**
    - neue kausale API-Route-Tests für die 5 ungetesteten Routen + 1 direkter
      Re-Export-Vertragstest:
      `src/app/api/proxy-test/route.test.ts`,
      `src/app/api/catalogue/sync/route.test.ts`,
      `src/app/api/inventory/sync/route.test.ts`,
      `src/app/api/shows/route.test.ts`,
      `src/app/api/downloads/[id]/diagnostics/route.test.ts`,
      `src/app/api/newznab/api/route.test.ts` (direkter Re-Export-Vertrag
      ergänzend zu den 14 Pfad-Fällen in `src/app/api/newznab/route.test.ts`),
    - schnelle Unit-Tests: `src/transports/dispatch.test.ts`,
      `src/protocol/sab-api.test.ts`,
    - die 4 PostgreSQL-Integrationstests mit `empty_catch`:
      `tests/integration/postgresql-{import,runtime,schema-catalog,write-boundary}.test.ts`
      (URL-Guard-Blöcke in Zeilen ~16–30 über explizites `catch { safe = false; }`
      bzw. geteilten Test-Helper `assertDisposablePostgresUrl` bereinigen),
    - `test-matrix/test-quality-budgets.json` (`database.empty_catch`: `4` → `0`),
    - `test-matrix/owners.json`,
      `test-matrix/domains/{catalogue-sources,matching-protocol,downloads-transports}.json`.
  - **Umsetzung:**
    1. Kausale Positiv- und Negativ-Tests für die 5 ungetesteten API-Routen
       plus direkten Re-Export-Test für `/api/newznab/api/route.ts` anlegen
       (CSRF `403`, Write-Gate `503` auf Sync-Routen vs. erlaubtem
       Read-Only-`POST /api/proxy-test`, ungültige IDs `400`, nicht gefundene
       Jobs `404`, Secret-Redaktion).
    2. `src/transports/dispatch.test.ts` (Staging-Pfad-Schutz gegen `..`,
       Symlinks, 0-Byte-Dateien, Transport-Routing) und
       `src/protocol/sab-api.test.ts` (`resolveInternalAddUrl` SSRF/Subpath/
       Userinfo-Ablehnung, `parseSabIdList` Limits/Deduplizierung) anlegen.
    3. Die 4 `empty_catch`-URL-Guards in den `postgresql-*.test.ts`-Dateien
       explizit machen und `database.empty_catch` im Ratchet auf **`0`** senken
       (alle 20 Ratchet-Zähler auf `0`!).
    4. Veraltete `ARD/Arte/SRF/YouTube`-Texte in `test-matrix/owners.json` &
       `catalogue-sources.json` auf alle 7 Sendermodule aktualisieren und alle
       neuen Unit-Specs in die passenden `domains/*.json` eintragen
       (`src/protocol/` ist bereits seit `E2.2` in `audit-test-quality.mjs`
       klassifiziert).
  - **Erhaltener Vertrag & Ausschlüsse:** 0 Live-Netzwerkzugriffe auf Arr oder
    Sender; alle bestehenden Budgets in `runtime-budgets.json` einhalten.
  - **Binäre Abnahme & Gates:**
    - Alle **32** `src/app/api/**/route.ts`-Routen besitzen mindestens einen
      kausalen automatisierten Test.
    - `node scripts/test/audit-test-quality.mjs` besteht mit `0` über alle
      Domänen (`test-quality-budgets.json` überall `0`).
    - Gates: `./scripts/pf check`,
      `./scripts/pf test --tier fast --tier contract --strict`,
      `./scripts/pf test --suite database.postgresql --strict` (Dev-Host/CI —
      zwingend wegen der 4 geänderten `postgresql-*.test.ts`-Dateien!).

- [ ] **E5.2 — Automatisierte UI-Komponenten- & Hook-Test-Suite (`unit-ui`).**

  - **Abhängigkeit:** `E1.5` (Hydration-/Abort-Fixes), `E4.6` (`useDownloads` &
    entflochtene UI).
  - **Zielowner & betroffene Dateien:**
    - `package.json` & `yarn.lock` (ausschließlich `devDependencies`:
      `happy-dom`, `@testing-library/react`, `@testing-library/user-event` —
      **Peer-Kompatibilität mit `react@19.3.1`, `vite@8.4.4`, `vitest@5.1.2`
      sowie `./scripts/pf audit` nach `pingufunk-dependency-review` prüfen!**),
    - `scripts/test/vitest-isolation-partition.mjs` (`.test.tsx` von
      `unit-isolated` ausnehmen bzw. expliziten Extension-Filter ergänzen,
      damit `.test.tsx` niemals im `environment: "node"`-Projekt landet!),
    - `vitest.config.mts` (Projekt `unit-ui`: `environment: "happy-dom"`,
      `isolate: true`, `include: ["src/**/*.test.tsx"]`),
    - `scripts/test/audit-test-quality.mjs` & `test-matrix/test-quality-budgets.json`
      (eigene Domäne `"ui"` für `src/app/**/*.test.tsx`,
      `src/components/**/*.test.tsx`, `src/hooks/**/*.test.{ts,tsx}`,
      `src/contexts/**/*.test.{ts,tsx}` — sonst landen UI-Tests fälschlich in
      `"database"`!),
    - `test-matrix/domains/ui.json` (neue Suite `ui.unit`: `tier: "fast"`,
      `tier_default: false`, `replacement_notes` enthält `"--tier"`,
      `blocking_mode: "blocking"`, Kommando strikt
      `node scripts/test/run-vitest.mjs -- --run --project unit-ui` **ohne**
      positionale `.test.ts`-Argumente — sonst filtert Vitest 5 alle `.test.tsx`-
      Dateien heraus!; `src/lib/api-client.test.ts` und
      `src/lib/next-security-headers.test.ts` bleiben sauber in
      `protocol.unit`/`unit.all`; plus `"ui.unit"` in
      `ui.pages-and-components.select_suites`),
    - `test-matrix/domains/quality.json` (`unit.all` führt
      `--project unit-shared --project unit-isolated --project unit-ui` aus,
      subsumiert `"ui.unit"` in `subsumes_suites` — verhindert Doppelausführung
      in `--tier fast`!; `quality.test-files` um `"src/**/*.test.tsx"`
      erweitern),
    - `test-matrix/runtime-budgets.json` (Budget für `ui.unit` + ggf.
      angepasste Baseline für `unit.all`),
    - 5 kausale UI-/Hook-Testsuiten:
      `src/contexts/settings-context.test.tsx`,
      `src/app/downloads/use-downloads.test.tsx`,
      `src/app/shows/page.test.tsx`,
      `src/app/settings/enrichment-cache-card.test.tsx`,
      `src/app/rulesets/ruleset-editor-dialog.test.tsx`.
  - **Umsetzung:**
    1. **Saubere Vitest-5-/Test-Matrix-Verdrahtung:**
       - `happy-dom`, `@testing-library/react`, `@testing-library/user-event`
         nach `pingufunk-dependency-review` hinzufügen, `yarn install --immutable`
         und `./scripts/pf audit` (`--severity low`) prüfen.
       - `vitest-isolation-partition.mjs` so parametrieren, dass
         `unitIsolatedFiles` ausschließlich `*.test.ts` (niemals `*.test.tsx`)
         enthält; Projekt `unit-ui` in `vitest.config.mts` konfigurieren.
       - `ui.unit`, `unit.all` (`subsumes_suites`), `quality.test-files`,
         `ui.pages-and-components`, `runtime-budgets.json`,
         `audit-test-quality.mjs` und `test-quality-budgets.json` konsistent
         verdrahten (`verify-matrix-self-check.mjs` muss 0 Verstöße melden!).
    2. **5 hochwirksame kausale UI-Testsuiten:**
       - `settings-context.test.tsx`: Schreibreihenfolge (`SettingsResponseOrder`),
         Header-Auswertung (`X-Pingufunk-*`), kein Fetch auf `/login`,
         Fehler-Propagation bei fehlgeschlagenem Save.
       - `src/app/downloads/use-downloads.test.tsx`: Abort alter Requests bei
         Filter-/Seitenwechsel, SSE-Refresh, Fehlerisolation bei Mutationsfehler.
       - `shows/page.test.tsx`: deterministischer Initial-Render ohne
         SSR-Hydration-Divergenz bei `?expiring=7`, Out-of-Order-Response
         verworfen, `match_blocked`-Badge für Serien und Filme sichtbar.
       - `enrichment-cache-card.test.tsx`: Bestätigungsdialog vor
         `DELETE /api/cache?scope=enrichment`, Anzeige von `deletedCount` und
         `HTTP 503`-Wartungsmodus.
       - `ruleset-editor-dialog.test.tsx`: Draft-Vorbelegung aus
         `ruleset-draft.ts`, Fehlerfeedback bei ungültiger/ReDoS-Regex, 0
         Auto-Save beim Öffnen.
  - **Erhaltener Vertrag & Ausschlüsse:** 0 neue Produktions-`dependencies`,
    Docker-`runner`-Image bleibt unverändert; kein Playwright-Download in CI;
    `--tier fast` führt `unit-ui` genau **einmal** (über `unit.all`) aus.
  - **Binäre Abnahme & Gates:**
    - `./scripts/pf audit` besteht mit 0 Befunden (`--severity low`).
    - `./scripts/pf test --suite ui.unit --strict` und
      `node scripts/test/verify-matrix-self-check.mjs` bestehen ohne
      Hydration-/React-`act()`-Warnungen.
    - Gates: `./scripts/pf check`,
      `./scripts/pf test --tier fast --tier contract --strict`,
      `./scripts/pf build`.

- [ ] **E5.3 — Vollständige `src/`-V8-Coverage & Non-Regression-Thresholds.**

  - **Abhängigkeit:** `E1.1`, `E3.3`, `E4.3`, `E4.4`, `E5.1`, `E5.2` (alle
    refaktorierten `src/`-Dateien sowie API-/Unit-/UI-Tests liegen vor).
  - **Zielowner & betroffene Dateien:**
    - `vitest.config.mts` (`test.coverage`),
    - `package.json` (`test:coverage` inkl. `--project unit-ui`),
    - `test-matrix/domains/quality.json` (neue Suite `quality.coverage`,
      `tier: "integration"`, `tier_default: false`, `replacement_notes` enthält
      `"--tier"` gemäß `scripts/test/matrix-engine.mjs:86`),
    - `test-matrix/runtime-budgets.json` (Baseline für `quality.coverage`).
  - **Umsetzung:**
    1. `coverage.include` in `vitest.config.mts` von `["src/lib/**"]` auf
       `["src/**/*.{ts,tsx}"]` erweitern; ausschließlich Nicht-Logik-Dateien
       exkludieren (`**/*.test.{ts,tsx}`, `src/components/ui/**`, `src/types/**`,
       `src/app/layout.tsx`).
    2. `yarn test:coverage` um `--project unit-ui` erweitern, reale
       Gesamt-Baseline über Unit + UI + SQLite-Integration messen und
       konservative, nicht-flaky Non-Regression-Thresholds (`lines`,
       `statements`, `functions`, `branches` ca. 2–3 Prozentpunkte unter
       gemessener Baseline) in `vitest.config.mts` (`coverage.thresholds`)
       verankern.
    3. Suite `quality.coverage` in `test-matrix/domains/quality.json` und
       `test-matrix/runtime-budgets.json` registrieren.
  - **Erhaltener Vertrag & Ausschlüsse:** `--tier fast` bleibt ohne
    V8-Overhead schnell; keine Alibi-Tests nur zur Prozent-Kosmetik.
  - **Binäre Abnahme & Gates:**
    - `./scripts/pf test --suite quality.coverage --strict` besteht über alle
      `src/`-Säulen reproduzierbar; eine temporäre Gegenprobe mit überhöhtem
      Threshold schlägt nachweislich fehl (danach zurückgesetzt).
    - Gates: `./scripts/pf check`,
      `./scripts/pf test --tier fast --tier contract --strict`.

---

## Phase 6 (`E6`) — 10/10 Dokumentation (Betrieb & Entwicklung), Drift-Guards & Vertragsabschluss

Ziel: Dokumentation und Betriebsartefakte auf dasselbe 9–10/10-Niveau wie den
Code heben — sauber getrennt nach Zielgruppe (Betrieb vs. Entwicklung vs.
AI-Governance), 100 % code-synchron und durch automatisierte Drift-Guards
dauerhaft abgesichert.

- [ ] **E6.1 — Sofort-Reparatur aller fehlerhaften Root-/GitHub-Artefakte, `SECURITY.md` & `CHANGELOG.md`.**

  - **Abhängigkeit:** `E0.1` (**jederzeit unabhängig parallel zu Phasen 1–5
    startbar!** Dokumentiert nur bereits ausgelieferte Verträge).
  - **Zielowner & betroffene Dateien:**
    - `docker-compose.yml`, `docker-compose.postgresql.yml`,
      `docker-compose.dev.yml` (neu),
    - `.env.example`,
    - `CONTRIBUTING.md`,
    - `.github/PULL_REQUEST_TEMPLATE.md`,
      `.github/ISSUE_TEMPLATE/{bug_report,new_show}.md`,
      `.github/schemas/{rulesets,shows}.schema.json`,
      `scripts/validate-data.ts` (Synchronisation mit `shows.schema.json` und
      `src/metadata/shows-catalogue.ts`!),
    - `README.md`, `README.de.md`,
    - `SECURITY.md` (neu), `CHANGELOG.md` (neu),
    - `scripts/pf.mjs` (`USAGE`), `scripts/ci-detect-scope.mjs`
      (`CHANGELOG.md` in `NON_RUNTIME_PATTERNS`),
      `scripts/test/verify-ci-workflows.mjs`,
    - `artwork/README.md`, `docs/screenshots/pingufunk-settings.jpg` (entfernen).
  - **Umsetzung:**
    1. **Docker Compose produktionsreif trennen:**
       - `docker-compose.yml` als saubere Produktionsvorlage auf
         `ghcr.io/superions/pingufunk:main` (mit Hinweis auf Digest-/SHA-Pinning),
         **ohne** das tote `TVDB_API_KEY`, mit konsistentem `PUID=1000` /
         `PGID=1000`, `DOWNLOAD_FOLDER_PATH_MAPPING` und sauberem
         `services.pingufunk`-Contract (volle Kompatibilität mit dem Overlay
         `docker-compose.postgresql.yml` inkl. `DATABASE_URL: !reset null`!).
       - Lokalen Checkout-Build (`build: .`) + Test-Arr-Stack (`sonarr`, `radarr`,
         `prowlarr`) nach `docker-compose.dev.yml` auslagern.
       - `docker-compose.postgresql.yml` um knappe Kommentare zu `migrator` und
         `PINGUFUNK_WRITES_ENABLED=0` → `1` ergänzen.
    2. **`.env.example` vervollständigen:**
       - Alle produktiven Env-Vars (`PINGUFUNK_AUTO_MIGRATE`,
         `DOWNLOAD_TEMP_PATH`, `DOWNLOAD_FOLDER_PATH_MAPPING`,
         `PINGUFUNK_WRITES_ENABLED`, `DATABASE_PROVIDER`,
         `PINGUFUNK_CATALOGUE_SQLITE_PATH`, `PINGUFUNK_FFMPEG_PATH`,
         `PINGUFUNK_FFPROBE_PATH`, `RULESETS_URL`, `SHOWS_URL`, `TZ`,
         `PUID`/`PGID`, `PORT`) und alle **13 `*_FILE`-Secret-Paare** (inkl.
         `PINGUFUNK_API_KEY_FILE`, `PINGUFUNK_UI_PASSWORD_FILE`,
         `PINGUFUNK_WEBHOOK_URL_FILE`, `PINGUFUNK_WEBHOOK_TOKEN_FILE`)
         kategorisiert dokumentieren — inkl. Fail-Closed-Hinweis (niemals Env +
         `*_FILE` gleichzeitig, non-symlink) und Subpath-Warnung bei
         `PINGUFUNK_PUBLIC_URL`.
    3. **`CONTRIBUTING.md`, `.github/` & `scripts/pf.mjs` korrigieren:**
       - Ungültige `MatchingStrategy`-Werte (`DateBased`, `TitleMatch`) durch
         die 5 echten Werte (`ByAbsoluteEpisodeNumber`,
         `SeasonAndEpisodeNumber`, `ItemTitleIncludes`, `ItemTitleExact`,
         `ItemTitleEqualsAirdate`) ersetzen.
       - `.github/PULL_REQUEST_TEMPLATE.md` von `npm run ...` auf
         `./scripts/pf check`, `./scripts/pf test --tier fast --tier contract --strict`,
         `./scripts/pf build` umstellen; `bug_report.md` auf `Node 26` heben.
       - `CONTRIBUTING.md`: `ES2025`, `PINGUFUNK_FFMPEG_PATH`-Pflicht (kein
         `$PATH`-Scan!), `src/lib/logger.ts` statt `console.log`, vollständige
         `./scripts/pf`-Tabelle und echte Repository-URL; in `scripts/pf.mjs`
         `USAGE` die `check`-Beschreibung explizit um `architecture` &
         `dead-code` (`knip`) ergänzen sowie das bereits vorhandene Top-Level-
         Kommando `precommit` dokumentieren.
       - `.github/schemas/{rulesets,shows}.schema.json` (Pingufunk-`$id`) und
         `scripts/validate-data.ts` gemeinsam an `src/metadata/shows-catalogue.ts`
         angleichen (`germanName: string`, `episodeNumber >= 1` — vorher gegen
         reales `data/shows.json` prüfen!).
    4. **`README.md` / `README.de.md`, `SECURITY.md`, `CHANGELOG.md` & Aufräumen:**
       - `README.md` & `README.de.md` voll synchronisieren (`ghcr.io`-Quickstart,
         ZDF-MP4-Dual-Audio, ORF-Badge, `/rulesets`, `/setup`, Orphans,
         Retention, Canary, `PINGUFUNK_AUTO_MIGRATE`, `SHOWS_URL`-Hinweis,
         konsistente `(DE)`-Marker in `README.md`).
       - `SECURITY.md` und `CHANGELOG.md` anlegen; `CHANGELOG.md` in
         `scripts/ci-detect-scope.mjs` (`NON_RUNTIME_PATTERNS`) ergänzen und in
         `scripts/test/verify-ci-workflows.mjs` testen.
       - Veralteten `P18.1`-Vermerk in `artwork/README.md` bereinigen;
         verwaistes `docs/screenshots/pingufunk-settings.jpg` entfernen.
  - **Erhaltener Vertrag & Ausschlüsse:** Kein Vorgriff auf ungebaute Features
    aus `E1`–`E5` (`LOG_FORMAT` o. ä. erst in `E6.2`); `docker-compose.postgresql.yml`-
    Overlay bleibt intakt.
  - **Binäre Abnahme & Gates:**
    - `rg "TVDB_API_KEY|DateBased|TitleMatch|npm run " docker-compose*.yml CONTRIBUTING.md .github/`
      liefert **0 Treffer**.
    - Auf Dev-Host/CI: `docker compose -f docker-compose.yml -f docker-compose.postgresql.yml config`
      validiert sauber (lokal auf macOS kein Docker ausführen!).
    - `./scripts/pf validate` und `node scripts/test/verify-ci-workflows.mjs`
      bestehen (inkl. `isNonRuntimePath("CHANGELOG.md") === true`).
    - Gates: `./scripts/pf check`,
      `./scripts/pf test --suite ci.workflows --strict`.

- [ ] **E6.2 — 10/10 Betriebsdokumentation (`docs/operations/`).**

  - **Abhängigkeit:** `E1.1` (Katalog-Indizes & Store-Parität), `E1.3`
    (`LOG_LEVEL`/`LOG_FORMAT`), `E1.5` (HTTP-Security-Header), `E3.1`
    (`env.ts` & `DOWNLOAD_FOLDER_PATH`-Vertrag), `E6.1`.
  - **Zielowner & betroffene Dateien:**
    - `docs/operations/deployment.md` (neu),
    - `docs/operations/configuration.md` (neu),
    - `docs/operations/reverse-proxy.md` (neu),
    - `docs/operations/database.md` (neu, übernimmt & erweitert `docs/database.md`),
    - `docs/operations/troubleshooting.md` (neu).
  - **Umsetzung:**
    1. **`docs/operations/deployment.md`:** Produktions-Setup mit
       `ghcr.io/superions/pingufunk` (Digest-/SHA-Pinning vs. `:main`) für
       SQLite und PostgreSQL 18, Vergleich One-Shot-`migrator` vs. Opt-in
       `PINGUFUNK_AUTO_MIGRATE=1`, PG-Write-Gate (`0` → `1`), `PUID`/`PGID` &
       nicht-destruktives Volume-Ownership, Bare-Metal-/systemd-Betrieb
       (`scripts/application-entrypoint.mjs` setzt `PINGUFUNK_BOOT_QUEUE` &
       `NEXT_MANUAL_SIG_HANDLE` und prüft DB-Schema; separat dokumentiert:
       `PINGUFUNK_FFMPEG_PATH` / `PINGUFUNK_FFPROBE_PATH` und `yt-dlp`-Pfad),
       sowie Egress-Hinweis zu `SHOWS_URL` (stündlicher Default-GitHub-Abruf)
       vs. `RULESETS_URL` (Opt-in).
    2. **`docs/operations/configuration.md`:** Vollständige Referenz-Tabellen
       für (a) alle produktiven Env-Vars aus `src/lib/env.ts` (inkl.
       `LOG_LEVEL`, `LOG_FORMAT`, `PINGUFUNK_AUTO_MIGRATE`, 2-Stufen-
       `DOWNLOAD_FOLDER_PATH`-Vertrag), (b) alle **13** Server-Secret-Paare
       (Fail-Closed-Regeln, DB-Override vs. Env-only), und (c) alle **45**
       `SETTING_DEFINITIONS` aus `src/lib/settings-schema.ts` mit Default,
       Bereich, Einheit und Sizing-/Tuning-Empfehlungen.
    3. **`docs/operations/reverse-proxy.md`:** Praxisfertige Konfigurationen
       für **Traefik**, **Caddy** und **Nginx**; `PINGUFUNK_PUBLIC_URL`-
       Subpath-Grenze (`next.config.ts` ohne `basePath` → eigene Subdomain für
       Web-UI); Forwarding-Header; Forward-Auth-Ausnahmen (`/api/newznab*`,
       `/api`, `/api/download`, `/api/health`); SSE `/api/events`-Vorgaben
       (`X-Accel-Buffering: no`, kein Proxy-Gzip, 20-s-Heartbeat, Read-Timeout
       > 60 s, 32-Client-Cap); dokumentierte HTTP-Security-Header aus `E1.5`.
    4. **`docs/operations/database.md`:** Gleichwertige SQLite- & PG-18-Referenz
       (inkl. Video-URL-Indizes aus `E1.1`), PG-URL-Validierungsregeln aus
       `scripts/database-config.mjs` (`connection_limit` 1..20, Timeouts,
       `pgbouncer=true` & `sslmode=verify-ca`/`verify-full` abgelehnt,
       `?schema=`), **ausführbares** Schritt-für-Schritt-Cutover-Runbook mit
       den echten CLI-Kommandos (`scripts/postgresql-snapshot.mjs`,
       `scripts/sqlite-baseline.mjs`, `scripts/postgresql-preflight.mjs`,
       `scripts/postgresql-migration-cli.mjs prepare|import|verify|sequences`),
       WAL-sicheres Backup/Restore (`catalogue.sqlite` aussparen; Config-Export
       - Offline-Secret-Backup) sowie Upgrade- & Rollback-Runbook.
    5. **`docs/operations/troubleshooting.md`:** Monitoring
       (`/api/health?mode=live|ready`, `/api/system`, `/api/diagnostics`,
       `LOG_FORMAT=json`/`LOG_LEVEL`, Webhook-Alarme, ehrlicher Hinweis auf
       fehlendes `/metrics`) plus **9 konkrete Fehler-Playbooks** (Arr-Import/
       Mapping/PUID, Geoblock 403/Proxy-Test, Disk-Space-Guard & Orphans,
       SQLite-Busy/Legacy-Ledger, vergifteter Enrichment-Cache, fehlende
       Matches → Match-Debugger/Ruleset, `yt-dlp`/`ffmpeg`, PG im Lesemodus,
       `Database configuration unavailable`).
  - **Erhaltener Vertrag & Ausschlüsse:** Klar strukturiertes Deutsch, keine
    200-Wort-Sätze, keine internen TODO-IDs, keine privaten Homelab-Hosts oder
    echten Zugangsdaten; alte `docs/database.md` wird erst im atomaren Cutover
    `E6.4` entfernt.
  - **Binäre Abnahme & Gates:**
    - Jedes genannte DB-CLI-Kommando hat einen echten `process.argv`-Einstieg
      im Repo; alle 45 `SETTING_DEFINITIONS` und alle 13 Secret-Paare sind
      vollständig dokumentiert.
    - Gates: `./scripts/pf lint --format-only -- docs/operations` (expliziter
      Pfad, da Prettier-Default `docs/` nicht einschließt!),
      `./scripts/pf test --suite ci.workflows --strict`.

- [ ] **E6.3 — Kern-Entwicklungsdokumentation (`docs/README.md`, `architecture.md`, `providers.md`, `decisions.md`).**

  - **Abhängigkeit:** `E2.4` (zyklenfreier DAG), `E3.3` (`SourceModule`-Capabilities),
    `E3.4` (`TRANSPORT_REGISTRY`), `E3.5` (`NOTIFICATION_FORMAT_REGISTRY`),
    `E4.3` & `E4.4` & `E4.6` (entflochtene Module), `E6.1`.
  - **Zielowner & betroffene Dateien:**
    - `docs/README.md` (neu: zentraler Navigations-Hub für Betrieb & Entwicklung),
    - `docs/development/architecture.md` (neu),
    - `docs/development/providers.md` (neu),
    - `docs/development/decisions.md` (neu: 7 kompakte ADRs).
  - **Umsetzung:**
    1. **`docs/README.md`:** Klarer Einstieg mit getrennten Einstiegspfaden für
       _Betrieb (`docs/operations/`)_ und _Entwicklung (`docs/development/`)_.
    2. **`docs/development/architecture.md`:** Komplette Neufassung weg vom
       Changelog-Fließtext hin zur scanbaren Referenz mit **4 Mermaid-Diagrammen**
       (vollständiger zyklenfreier 4-Säulen-DAG passend zu
       `verify-architecture-boundaries.mjs`, Newznab-Search→Match→Enrichment,
       SAB→`WorkerLease`→Transport→Atomic-Completion, Hintergrund-Sync-Loops)
       und einem kompakten **Domänen-Glossar & Invarianten-Katalog** (`JobSpec`,
       `WorkerLease`, `WriteGate`, `EnqueueIntent`, `SourceEnrichment`,
       `urlIdentityHash`, `HttpRequestBudget`, `DecisionDiagnostics`,
       Fail-Closed-Sprachpolitik, Film-Sequel-/Plausibilitäts- &
       Bestandsparität `match_blocked`, Server-/Client-Bundle-Grenze).
    3. **`docs/development/providers.md`:** Klare Übersicht der 7 Sendermodule
       inkl. deklarativem `SourceModule`-Capability-Modell, ARD-Live-Fallback
       & expliziter `unavailable`-Semantik, `SourceEnrichment` (inkl.
       `resolvedUrl`-Alias-Hydration & `enrichment-renditions.ts`-Dedup),
       Arr-API-v3-Vertrag und `./scripts/pf canary-sources`.
    4. **`docs/development/decisions.md`:** 7 kompakte ADRs (_Kontext /
       Entscheidung / Konsequenzen_): Single-Replica + `WorkerLease`,
       gleichwertiges Dual-Backend SQLite/PG via Prisma 7, separates
       `catalogue.sqlite` + FTS5 vs. PG GIN, Verzicht auf Post-Download-
       `ffprobe`-Gate, 4-Säulen-KISS & `src/services/`-Auflösung,
       Fail-Closed-Sprachpolitik ohne Titel-Blacklists, eigene `ffmpeg`-APK +
       `SHOWS_URL`/`RULESETS_URL`-Politik.
  - **Erhaltener Vertrag & Ausschlüsse:** Kein Informationsverlust gegenüber den
    alten Dateien `docs/{architecture,providers}.md`; alte Dateien werden erst
    im atomaren Cutover `E6.4` entfernt.
  - **Binäre Abnahme & Gates:**
    - Alle 4 Mermaid-Diagramme nutzen ausschließlich unterstützte Syntax
      (`flowchart`/`sequenceDiagram`), keine internen TODO-IDs.
    - Gate: `./scripts/pf lint --format-only -- docs/README.md docs/development`.

- [ ] **E6.4 — API-/Extension-/CI-Entwicklungsdoku, AI-Governance-Trennung & atomarer Pfad-/Skill-Cutover.**

  - **Abhängigkeit:** `E5.3` (`unit-ui` & `quality.coverage`), `E6.2`, `E6.3`.
  - **Zielowner & betroffene Dateien:**
    - `docs/development/api-reference.md` (neu: alle **32** `/api/**`-Endpunkte
      - Auth-/CSRF-/Write-Gate-Matrix),
    - `docs/development/extending.md` (neu: 5 Schritt-für-Schritt-Rezepte),
    - `docs/development/testing-and-ci.md` (neu, übernimmt & erweitert
      `docs/ci-release.md`),
    - `.agents/WORKFLOW.md` (neu, übernimmt `docs/agent-workflow.md` sauber aus
      der Mensch-Doku heraus),
    - **Alte Dateien atomar entfernen (0 Schatten-Dubletten!):**
      `docs/architecture.md`, `docs/database.md`, `docs/providers.md`,
      `docs/ci-release.md`, `docs/agent-workflow.md`,
    - **Alle Referenzen im selben Commit umstellen:**
      `README.md`, `README.de.md`, `CONTRIBUTING.md`, `AGENTS.md`,
      alle 8 `.agents/skills/*/SKILL.md` (insbesondere
      `pingufunk-postgresql-migration/SKILL.md`: veraltete Links auf
      `docs/database.md` und `todo/architecture-overhaul.md` korrigieren!),
      `scripts/test/verify-ci-workflows.mjs` (`docs/ci-release.md` →
      `docs/development/testing-and-ci.md`),
      `scripts/test/verify-matrix-self-check.mjs` (`docs/architecture.md`,
      `docs/database.md` → `docs/development/architecture.md`,
      `docs/operations/database.md`).
  - **Umsetzung:**
    1. **`docs/development/api-reference.md`:** Vollständige Referenz aller
       **32** `src/app/api/**/route.ts`-Routen (Methoden, Zweck, Custom-Headers
       wie `X-Pingufunk-*`, Fehler-Vertrag) samt expliziter
       **Auth- / CSRF- / Write-Gate-Matrix** (abgeglichen mit `src/proxy.ts`,
       `api-key-auth.ts`, `csrf-guard.ts`, `withApiHandler`).
    2. **`docs/development/extending.md`:** 5 praxisnahe Schritt-für-Schritt-
       Rezepte passend zum Zielzustand nach `E3`/`E5`: (1) neues Sendermodul
       (1 Ordner + 1 Eintrag in `modules.ts`), (2) Dual-Backend-DB-Migration
       (beide Schemas, append-only SQL, `db:generate`, `db-schema.test.ts`,
       SQLite + PG), (3) neues Setting (`settings-schema.ts` → automatisch
       typsicher + Backup), (4) neuer Download-Transport (`TRANSPORT_REGISTRY`),
       (5) neue Test-Suite in `test-matrix/` (inkl. `unit-ui`/`runtime-budgets.json`).
    3. **`docs/development/testing-and-ci.md`:** Alle 5 Vitest-5-Projekte
       (`unit-shared`, `unit-isolated`, `unit-ui`, `integration-sqlite`,
       `integration-postgresql`), `vitest-isolation-partition.mjs`,
       `test-matrix/`, `test-quality-budgets.json` (alle Zähler `0`),
       `quality.coverage`, `ci-detect-scope.mjs`, Forgejo CI,
       GitHub-Fast-Forward-Export, GHCR-Release, extended Container-Smokes
       (`scripts/run-integration-suites.sh`) und Gruppenübersicht der
       `scripts/*.mjs`-Dateien (inkl. Hinweis auf `PROTECTED_RUNTIME_SCRIPTS`).
    4. **AI-Governance trennen & atomaren Cutover abschließen:**
       `docs/agent-workflow.md` → `.agents/WORKFLOW.md` verschieben, alle 5
       alten `docs/*.md`-Dateien entfernen und sämtliche Querverweise im
       gesamten Repository (inkl. aller 8 Skills und der beiden Testskripte) im
       selben Commit umstellen.
  - **Erhaltener Vertrag & Ausschlüsse:** `scripts/ci-detect-scope.mjs`
    klassifiziert `^docs/` und `^\.agents/` weiterhin als `runtime_changed=false`.
  - **Binäre Abnahme & Gates:**
    - `rg --hidden --glob '!.git/**' --glob '!todo/*' "docs/(architecture|database|providers|ci-release|agent-workflow)\.md" .`
      liefert **0 Treffer** (erfasst auch `.agents/`, `.github/`, `.forgejo/`!).
    - `node scripts/test/verify-ci-workflows.mjs` und
      `node scripts/test/verify-matrix-self-check.mjs` bestehen mit den neuen
      Pfaden.
    - Gates: `./scripts/pf lint --format-only -- docs/ README.md README.de.md CONTRIBUTING.md AGENTS.md .agents/`,
      `./scripts/pf test --suite ci.workflows --suite matrix.self-check --strict`.

- [ ] **E6.5 — Automatisierte Docs-Drift- & Link-Guards (`docs.guard`) & Gesamtvertrags-Closeout.**

  - **Abhängigkeit:** `E1.4` (`--deny-warnings` aktiv), `E6.4` (und damit
    transitiv alle 28 vorangehenden Pakete `E0.1`–`E6.4`).
  - **Zielowner & betroffene Dateien:**
    - `scripts/tooling/verify-docs-contracts.mjs` (neu, ≤ 220 LOC),
    - `scripts/tooling/tooling-self-test.test.mjs` (Positiv- & Negativ-Fixtures
      mit `mkdtemp`),
    - `scripts/pf.mjs` (Schritt `docs` in `pf check` + `USAGE`),
    - `test-matrix/domains/quality.json` (Suite `docs.guard`, `tier: "fast"`,
      `light-parallel`, `blocking`, `default_gate: true`, plus `path_rule`
      `quality.docs` für `docs/**`, `README*.md`, `CONTRIBUTING.md`,
      `SECURITY.md`, `.env.example`, `docker-compose*.yml`),
    - `test-matrix/runtime-budgets.json` (Baseline für `docs.guard`),
    - `scripts/test/verify-matrix-self-check.mjs` (Abschnitt 2
      Doc-Only-Boundary explizit schärfen: `todo/*.md` → `0` Suites;
      `docs/**`, `README*.md`, `CONTRIBUTING.md` → **ausschließlich**
      `["docs.guard"]`, 0 Produkt-/Code-/Build-Suites!),
    - `todo/engineering-and-docs-excellence.md` (wechselt am Abschluss auf
      `> **Status: ABGESCHLOSSEN**`),
    - `AGENTS.md` & `.agents/WORKFLOW.md` (finaler Abgleich auf geschlossenen
      Vertrag und neue Doku-Pfade).
  - **Umsetzung:**
    1. **4 schnelle, deterministische Offline-Checks (`scripts/tooling/verify-docs-contracts.mjs`):**
       - **Settings-Abdeckung:** Alle 45 Keys aus `SETTING_DEFINITIONS`
         (`src/lib/settings-schema.ts`) erscheinen in
         `docs/operations/configuration.md`.
       - **Env-/Secret- & Compose-Hygiene:** Alle Einträge aus
         `RUNTIME_ENV_SPEC` und alle 13 `SERVER_SECRET_ENVS` aus `src/lib/env.ts`
         erscheinen in `docs/operations/configuration.md` und `.env.example`;
         jede Env-Variable in `docker-compose*.yml` entspricht einer realen
         Runtime-/Compose-Variable (verhindert Phantom-Variablen wie
         `TVDB_API_KEY` dauerhaft!).
       - **API-Route-Vollständigkeit:** Jede `src/app/api/**/route.ts`-Datei
         ist als Pfad in `docs/development/api-reference.md` gelistet.
       - **Relative Markdown-Links & Enum-Hygiene:** Alle relativen
         Markdown-Links in `README*.md`, `CONTRIBUTING.md`, `SECURITY.md`,
         `AGENTS.md`, `.agents/**/*.md` und `docs/**/*.md` lösen auf
         existierende Dateien im Repo auf; `CONTRIBUTING.md` und
         `.github/ISSUE_TEMPLATE/new_show.md` enthalten keine ungültigen
         `MatchingStrategy`-Werte (`DateBased`, `TitleMatch`).
    2. **Integration in `./scripts/pf check`, `test-matrix/` & `verify-matrix-self-check.mjs`:**
       - `docs.guard` in `quality.json`, `runtime-budgets.json` und
         `scripts/pf.mjs` verdrahten; `verify-matrix-self-check.mjs` Abschnitt 2
         so aktualisieren, dass reine Doku-Änderungen ausschließlich
         `docs.guard` (< 5 s) und 0 Produkt-Suites selektieren, während
         `todo/*.md` weiterhin 0 Suites selektiert.
    3. **Getrackter Gesamtvertrags-Closeout:**
       - Sicherstellen, dass alle 28 vorangehenden Pakete (`E0.1`–`E6.4`) `[x]`
         sind, keine temporären Prüfartefakte im Repo verbleiben, `AGENTS.md`
         und `.agents/WORKFLOW.md` konsistent sind und dieser Vertrag auf
         `> **Status: ABGESCHLOSSEN**` umgestellt wird.
  - **Erhaltener Vertrag & Ausschlüsse:** 100 % offline (keine externen
    HTTP-Link-Checks, 0 CI-Flakiness); Laufzeit < 5 s; historisch
    abgeschlossene `todo/*.md` werden nicht blockiert; ein etwaiger
    Homelab-Produktionsrollout bleibt weiterhin separat freigabepflichtig.
  - **Binäre Abnahme & Gates:**
    - `scripts/tooling/tooling-self-test.test.mjs` belegt mit isolierten
      `mkdtemp`-Fixtures, dass `verify-docs-contracts.mjs` gezielt fehlschlägt
      bei (a) undokumentiertem Setting, (b) toter Env-Var in
      `docker-compose.yml`, (c) fehlender API-Route in `api-reference.md` und
      (d) totem relativem Markdown-Link — und auf dem realen Repo mit
      **0 Verstößen** besteht.
    - Vollständige finale Gesamt-Gates grün:
      - `./scripts/pf check` (inkl. `architecture.guard`, `code.dead-code` mit
        `exports`/`types`, `docs.guard`, `--deny-warnings`),
      - `./scripts/pf test --tier fast --tier contract --strict` (inkl.
        `ui.unit` und `audit-test-quality` überall `0`),
      - `./scripts/pf test --suite database.postgresql --strict` (Dev-Host/CI),
      - `./scripts/pf test --suite quality.coverage --strict`,
      - `./scripts/pf build`,
      - Commit & Push auf `origin/main` (sauberer Arbeitsbaum).

# Pingufunk: Betriebsreife, Architektur-Schärfung & Resilienz (Phasen-TODOs)

> **Status: ABGESCHLOSSEN**

Gültig gegen den jeweils aktuellen Stand von `origin/main` (bewusst ohne
festgeschriebene Commit-SHAs).

Dieses Dokument ist der **aktive ausführbare Phasenvertrag** für Pingufunk nach
dem vollständigen Abschluss von Architektur-Umbau
(`todo/architecture-overhaul.md`), Release-Hardening
(`todo/release-hardening.md`), erstem Produktausbau
(`todo/product-evolution.md`) und Funktionsausbau (`todo/feature-expansion.md`,
alle 17 Pakete `F1.1`–`F4.5` abgeschlossen).

---

## Gemeinsame Leitlinien, Nutzerentscheidungen und Abnahmepolitik

- **Bestätigte Zielsetzung (2026-12-14):**
  - **Architektur schärfen statt verwässern:** Bestehende 4-Säulen-Grenzen
    (`scripts/tooling/verify-architecture-boundaries.mjs`) werden aktiv enger
    gezogen (Upward-Leaks und Schicht-Zyklen auflösen, überwachsene Hotspots
    modular schneiden), bevor neue Betriebs- und Diagnosefunktionen einziehen.
  - **KISS & strikte Verantwortlichkeitsgrenzen:** Pingufunk bleibt ein
    fokussierter **Such-, Anreicherungs- und Download-Dienst**. Sonarr, Radarr
    und Prowlarr behalten die alleinige _Source of Truth_ für Besitz,
    Qualitätsprofile, Minimum-Availability, Filterung und Import.
  - **Bewusste Ausschlüsse:**
    - **Keine** eigene Arr-Verwaltung (keine eigenen Qualitätsprofile, keine
      Minimum-Availability-Umgehungen).
    - **Keine** Multi-Replica-Queue-Komplexität für den In-Process-Worker.
    - **Keine** privaten/DRM- oder obfuskierten API-Secret-Scraper (z. B. RTL+,
      Joyn) und **keine** `@/lib/mediathek-client`-Importe unter
      `src/sources/**` (erhält `F1.4`).
    - **Keine** neuen Hauptseiten in der Web-UI und kein zweiter paralleler
      Diagnose-Ringpuffer: bestehende Seiten (`/logs`, `/settings`, `/rulesets`)
      und bestehende Owner (`src/lib/activity-log.ts`, `/api/cache`) werden
      gezielt geschärft.
- **Architektur-, Größen- & Null-Leichen-Regel:**
  - `scripts/tooling/verify-architecture-boundaries.mjs` (`architecture.guard`)
    und Knip 6 (`code.dead-code`) müssen bei jedem Paket 0 Verstöße melden;
    `src/services/` bleibt dauerhaft aufgelöst.
  - Keine geänderte oder neue Produktionsdatei wächst über ~450 LOC ohne
    zwingenden Datentabellen-Grund; vor funktionalen Erweiterungen an
    überwachsenen Hotspots (`src/sources/zdf/index.ts`,
    `src/app/api/newznab/route.ts`) wird zuerst verlustfrei modularisiert
    (`O1.3`).
  - Jede nicht-triviale Änderung pflegt präzise englische Inline-Verträge
    gemäß `pingufunk-inline-doc` (Einheiten, Sortier-/Budgetinvarianten,
    Fail-Closed-Regeln, Abbruch- und Cache-Semantik).
- **Dual-Backend-Parität & Migrations-Disziplin (SQLite & PostgreSQL 18 gleichwertig):**
  - Alle 4 Phasen kommen **ohne neue Prisma-Schema-Migration** aus; bestehende
    Tabellen (`SourceEnrichment`, `GeneratedRuleset`, `Download`, `Config`) und
    Erweiterungspunkte (`SourceEnrichment.extraJson`, `ActivityEvent`,
    `/api/cache`) werden direkt genutzt.
  - Jede Persistenz-, Protokoll-, Store-, Source- und Worker-Änderung wird
    kausal auf disposable SQLite **und** disposable PostgreSQL 18 verifiziert
    (inkl. Negativfällen und `PINGUFUNK_WRITES_ENABLED=0`; niemals
    Live-Netzwerkzugriffe auf Sender oder Arr-Instanzen in Standard-Tests —
    ausschließlich sanitisierte synthetische Fixtures).
- **Secret-, Auth-, CSRF-, SSRF- & Schreibschutz-Invarianten:**
  - Alle Secrets bleiben strikt serverseitig (`*_FILE`/Env) und werden im Logger
    (`src/lib/logger.ts`) sowie im Aktivitäts-Ringpuffer (`redactText`)
    automatisch redaktiert; keine Medien-URLs mit Tokens, keine API-Keys und
    keine rohen Exceptions in Ringpuffer, Diagnose-Ausgaben oder UI-URLs.
  - Alle mutierenden Web-UI-APIs (`POST`/`PUT`/`PATCH`/`DELETE`, insbesondere
    erweiterte `DELETE /api/cache`-Modi) liegen hinter `src/proxy.ts`
    (optionale UI-Auth), erzwingen `checkCsrfOrigin(request)` und bei
    DB-Schreibzugriffen `writesEnabled()` (`HTTP 503` im Wartungsmodus).
  - Externe Metadaten-Abrufe behalten strikte HTTPS-Host-Grenzen, Byte-Caps
    (`readBoundedProviderJson`/`readBoundedProviderText`), `AbortSignal`-Timeouts
    und `redirect: "error"` bzw. ausschließlich allowlist-geprüftes
    `redirect: "manual"`.
- **Arbeitsbranch, Verifikations- & Freigaberegeln:**
  - Direkt auf `main` arbeiten (Nutzerentscheidung 2026-12-05); jedes
    abgeschlossene, grün verifizierte Paket als kleinen englischen
    Conventional Commit direkt auf `origin/main` pushen.
  - Verbindliche Gates je Paket: `./scripts/pf check`,
    `./scripts/pf test --tier fast --tier contract --strict`, bei
    DB-/Store-/Worker-Paketen zusätzlich
    `./scripts/pf test --suite database.postgresql --strict` (auf dem
    Dev-Host bzw. in Forgejo CI; lokal auf dem Mac gelten strikt keine
    Container), `./scripts/pf build` sowie bei UI-Änderungen Desktop-only Visual
    QA (`pingufunk-visual-qa`: Maus für Klicks/Navigation, Tastatur nur für
    Texteingaben, Matched-Screenshots vor/nach, 0 Konsolen- und 0 Netzwerkfehler;
    keine Mobil-/Gerätechecks). Temporäre Prüfreste/Artefakte vor Abschluss
    entfernen.
  - Lebende Doku (`docs/architecture.md`, `docs/providers.md`,
    `docs/ci-release.md`, `AGENTS.md`) und `test-matrix/domains/*.json` im
    selben Cutover pflegen.
  - **Explizite Freigabegrenze:** Plan- und Implementierungsfreigabe ersetzen
    **niemals** eine Produktions-Rollout-, Live-Grab-, Live-Cache-Reset-,
    GitHub-Sync- oder CI-Cron-Aktivierungsfreigabe im Homelab.
- **Umsetzungsregel:** Start beim ersten offenen Punkt auf dem gewählten
  Abhängigkeitspfad. Ein Punkt wird erst `[x]`, wenn Producer, Consumer,
  kausale Tests, `test-matrix/` und Doku gemeinsam aktualisiert, ohne offene
  Review-Findings geprüft und alle Gates grün verifiziert sind.

### Phasen-Übersicht und Abhängigkeiten

1. **Phase 1 — Architektur-Schärfung & CI-Vertragsdichte (`O1.1`–`O1.3`):**
   Schicht-Zyklen & Upward-Leaks auflösen und `architecture.guard` nachschärfen
   (`O1.1`), CI-`db_changed`-Scope-Lücke für alle Prisma-Stores &
   Dual-Backend-Tests schließen (`O1.2`), überwachsene Hotspots `zdf/index.ts`
   und `api/newznab/route.ts` verlustfrei modularisieren (`O1.3`). _Alle 3
   Pakete sofort und unabhängig parallel startbar; bilden die saubere Basis
   für Phasen 2–4._
2. **Phase 2 — Live-Betriebsstabilität: Warmup-Worker, YouTube & ARD (`O2.1`–`O2.3`):**
   Hintergrund-Enrichment-Worker-Chunking & Quellen-Firewall-Profil gegen
   Deadline-Abrisse schärfen (`O2.1`, _benötigt `O1.1`_), YouTube-Vordergrundsuche
   von synchronen `yt-dlp`-Massenspawns entkoppeln & an Hintergrund-Warmup
   anbinden (`O2.2`, _benötigt `O2.1`_), ARD-`audioLanguage: null`-Lücke
   fail-closed über `stableUrlIdentity` + gezieltes MP4-Probing schließen
   (`O2.3`, _sofort unabhängig startbar_).
3. **Phase 3 — Trefferquote & Medien-Parität für Radarr/Sonarr (`O3.1`–`O3.3`):**
   Film-Matching für ÖR-Sendereihen- & `topic`-Präfixe streng fail-closed
   erweitern (`O3.1`), ZDF/3sat Progressive-MP4 Dual-Audio auf ARD-`F4.4`-Parität
   bringen (`O3.2`, _benötigt `O1.3`_), realistische MB-/Restgrößen-Fortschritte
   für HLS-Downloads aus `yt-dlp` auswerten (`O3.3`). _`O3.1` und `O3.3` sind
   sofort unabhängig startbar._
4. **Phase 4 — Transparenz, Self-Service-Cache-Hygiene & Sender-Canary (`O4.1`–`O4.4`):**
   Kompaktes Newznab-Such-/Ablehnungsprotokoll im bestehenden Live-Ringpuffer
   auf `/logs` (`O4.1`, _benötigt `O1.3`_), Enrichment-Health-Übersicht &
   selektiver Sender-Cache-Reset in `/settings` Tab _Cache_ (`O4.2`, _benötigt
   `O1.2`_), 1-Klick-Brücke „Match-Diagnose → Ruleset-Entwurf“ (`/logs` →
   `/rulesets`, `O4.3`, _sofort unabhängig startbar_), manueller/optionaler
   Sender-Contract-Canary `./scripts/pf canary-sources` (`O4.4`, _sofort
   unabhängig startbar; wöchentlicher CI-Cron nur nach expliziter Freigabe_).

---

## Phase 1 — Architektur-Schärfung & CI-Vertragsdichte

Ziel: Die vier dokumentierten Import-Aufwärtslecks bzw. Schicht-Zyklen
(`types -> sources`, `catalogue/sources -> server/owned-process`,
`orchestration <-> server`, `downloads <-> protocol`) dauerhaft schließen,
die CI-`db_changed`-Erkennung für alle Prisma-Stores abdichten und die zwei
überwachsenen Kern-Hotspots (`src/sources/zdf/index.ts` mit 563 LOC,
`src/app/api/newznab/route.ts` mit 615 LOC) vor funktionalen Änderungen
sauber entkoppeln.

- [x] **O1.1 — Schicht-Zyklen auflösen & `verify-architecture-boundaries.mjs` nachschärfen.**

  - **Voraussetzung:** keine (sofort startbar).
  - **Owner:** `src/lib/owned-process.ts` (verschoben aus
    `src/server/owned-process.ts`), `src/types/source-media.ts` (neu),
    `src/types/index.ts`, `src/sources/types.ts`,
    `src/lib/demand-enrichment-hook.ts` (neu),
    `src/server/enrichment-worker.ts`, `src/orchestration/mediathek-search.ts`,
    `src/downloads/download.ts`, `src/protocol/sab-api.ts`,
    `src/app/api/downloads/route.ts`, `src/catalogue/filmliste-parser.ts`,
    `src/sources/youtube/metadata.ts`, `src/transports/hls-downloader.ts`,
    `src/server/ffmpeg.ts`, `scripts/tooling/verify-architecture-boundaries.mjs`,
    `scripts/test/verify-matrix-self-check.mjs`, `vitest.config.mts`,
    `docs/architecture.md`.
  - **Umsetzung:**
    1. **Reine Prozessgruppen-Infrastruktur nach `src/lib/` verschieben:**
       - `src/server/owned-process.ts` (importiert ausschließlich
         `node:child_process`) nach `src/lib/owned-process.ts` verschieben und
         alle 4 Aufrufer (`src/catalogue/filmliste-parser.ts`,
         `src/sources/youtube/metadata.ts`, `src/transports/hls-downloader.ts`,
         `src/server/ffmpeg.ts`) direkt umstellen. Obsoletes
         `src/server/owned-process.ts` ohne Re-Export-Shim entfernen.
       - `catalogue` aus `ALLOWED_EXACT_PATHS` in
         `scripts/tooling/verify-architecture-boundaries.mjs` entfernen und
         `sources` dort auf den einzig begründeten Eintrag `server/ytdlp-binary`
         verengen (`catalogue` besitzt damit 0 `server`-Ausnahmen).
    2. **Aufwärts-Import `types -> sources` eliminieren:**
       - Reine Quellen-Datenverträge (`SourceAudioEvidence`,
         `SourceSubtitleFormat`, `SourceSubtitleTrack`, `SourceAudioKind`,
         `SourceAudioTrack`) aus `src/sources/types.ts` nach
         `src/types/source-media.ts` ziehen, in `src/types/index.ts` direkt
         importieren und in `src/sources/types.ts` re-exportieren.
    3. **Zyklus `orchestration <-> server` über Hook-Registry brechen:**
       - Minimale Hook-Registry `src/lib/demand-enrichment-hook.ts` (~25 LOC,
         analog `registerCacheClearHook` in `src/lib/cache.ts`:
         `registerDemandEnrichmentHandler`, `triggerDemandEnrichment`,
         `clearDemandEnrichmentHandler` für Tests) anlegen.
       - `src/server/enrichment-worker.ts` registriert `enqueueDemandEnrichment`
         in `startEnrichmentWorker()` und deregistriert in
         `stopEnrichmentWorker()`; `src/orchestration/mediathek-search.ts` ruft
         `triggerDemandEnrichment(items.slice(0, 32))` statt
         `@/server/enrichment-worker` auf (im Test-/Read-Only-Betrieb ohne
         gestarteten Worker sicherer No-Op, identisch zu `writesEnabled()=false`).
    4. **Zyklus `downloads <-> protocol` über obsoleten Re-Export brechen:**
       - Obsoleten 1-Zeilen-Re-Export
         `export { parseNzbContent } from "@/protocol/nzb-release"` aus
         `src/downloads/download.ts` entfernen und alle 5 Aufrufer
         (`src/protocol/sab-api.ts`, `src/app/api/downloads/route.ts`,
         `src/sources/ard/ard-cdn-evidence.test.ts`,
         `src/sources/arte/arte-consumer.test.ts`,
         `src/app/api/newznab/route.test.ts`) direkt auf `@/protocol/nzb-release`
         umstellen.
    5. **Vollständige positive `ALLOWED_TARGETS` & Coverage-Bereinigung:**
       - `ALLOWED_TARGETS` in `scripts/tooling/verify-architecture-boundaries.mjs`
         um vollständige gerichtete Regeln erweitern:
         - `types`: `{ "lib", "types" }` (nie `sources` oder höhere Säulen)
         - `orchestration`: `{ "lib", "types", "metadata", "inventory", "catalogue", "sources", "matching", "orchestration" }` (nie `server`, `protocol`, `downloads`, `app`)
         - `downloads`: `{ "lib", "types", "inventory", "matching", "orchestration", "server", "downloads" }` (nie `protocol`, `app`)
       - In `vitest.config.mts` die aufgelöste Altlast `"src/services/**"` aus
         `coverage.include` entfernen und den verschärften Grenzvertrag in
         `docs/architecture.md` dokumentieren.
  - **Abnahme:**
    - `node scripts/tooling/verify-architecture-boundaries.mjs` meldet 0 Verstöße
      über alle Produktionsdateien und schlägt in Negativ-Fixtures (in
      `scripts/test/verify-matrix-self-check.mjs` mit `mkdtemp`) nachweislich
      fehl für `types -> sources`, `catalogue -> server`,
      `orchestration -> server` und `downloads -> protocol`.
    - `src/server/owned-process.ts` existiert nicht mehr; 0 Knip-6-Findings.
    - Gates: `./scripts/pf check`,
      `./scripts/pf test --tier fast --tier contract --strict`,
      `./scripts/pf build`.

- [x] **O1.2 — CI-`db_changed`-Scope für alle Prisma-Stores & Dual-Backend-Tests abdichten.**

  - **Voraussetzung:** keine (parallel zu `O1.1` startbar).
  - **Owner:** `scripts/ci-detect-scope.mjs`,
    `scripts/test/verify-ci-workflows.mjs`, `docs/ci-release.md`.
  - **Umsetzung:**
    1. In `scripts/ci-detect-scope.mjs` (`DB_PATTERNS`) alle realen
       Prisma-Persistenz-Owner und alle Dual-Backend-Integrationstests explizit
       abdecken:
       - `src/sources/enrichment-store.ts`
       - `src/inventory/{store,sync}.ts`
       - `src/metadata/{series,movies,arr-bridge,category}.ts`
       - `src/downloads/{queue-read,queue-mutations,history,categories,enqueue-intent,job-diagnostics}.ts`
       - `src/orchestration/youtube/registry-store.ts`
       - `src/server/history-retention.ts`
       - `src/app/api/cache/route.ts`
       - `tests/integration/(?!sqlite-runtime\.test\.ts$).*-runtime\.test\.ts$`
         (deckt alle 14 Dual-Backend-Integrationstests inklusive
         `sources-enrichment-runtime.test.ts` und
         `source-workers-runtime.test.ts` ab, ohne den rein SQLite-spezifischen
         `sqlite-runtime.test.ts` einzubeziehen)
    2. Bestehende Trennung strikt erhalten: reine UI-Komponenten,
       Matching-Regeln, reine Source-Parser (`src/sources/arte/index.ts`,
       `src/sources/zdf/document.ts`), `src/server/ffmpeg.ts` und
       `src/server/download-transfer.ts` bleiben ohne `db_changed=true` im
       schnellen CI-Pfad; `docs/`/`todo/` bleiben `runtime_changed=false`.
    3. `scripts/test/verify-ci-workflows.mjs` um positive (`isDbPath === true`
       für `src/sources/enrichment-store.ts`, `src/inventory/store.ts`,
       `src/metadata/movies.ts`, `src/downloads/history.ts`,
       `src/orchestration/youtube/registry-store.ts`,
       `tests/integration/sources-enrichment-runtime.test.ts`) und negative
       (`isDbPath === false` für `tests/integration/sqlite-runtime.test.ts`,
       `src/sources/zdf/document.ts`, `src/app/settings/page.tsx`) Assertions
       ergänzen; `docs/ci-release.md` synchron halten.
  - **Abnahme:**
    - `node scripts/test/verify-ci-workflows.mjs` besteht alle neuen Positiv- und
      Negativ-Verträge; ein Diff nur auf `src/sources/enrichment-store.ts`
      liefert deterministisch `dbChanged: true`.
    - Gates: `./scripts/pf check`,
      `./scripts/pf test --suite ci.workflows --strict`,
      `./scripts/pf test --tier fast --tier contract --strict`.

- [x] **O1.3 — Überwachsene Hotspots vor Weiterbau modular schneiden (`zdf/renditions.ts` & `protocol/newznab/request-params.ts`).**

  - **Voraussetzung:** keine (parallel zu `O1.1`/`O1.2` startbar).
  - **Owner:** `src/sources/zdf/index.ts`, `src/sources/zdf/renditions.ts` (neu),
    `src/app/api/newznab/route.ts`, `src/protocol/newznab/request-params.ts`
    (neu), `src/protocol/newznab/index.ts`.
  - **Umsetzung:**
    1. **ZDF-Rendition-Owner aus `src/sources/zdf/index.ts` (563 LOC) extrahieren:**
       - `matchRenditionByUrl`, `pickBestDocumentRendition`,
         `buildEffectiveZdfAvailability`, `buildZdfAudioEvidence`,
         `mergeSubtitleTracks`, `subtitleLanguageCodes`,
         `fallbackCatalogueSubtitle` und den MP4-Probe-Abgleich sauber nach
         `src/sources/zdf/renditions.ts` auslagern.
       - `src/sources/zdf/index.ts` bleibt der dünne `SourceModule`-Orchestrator
         (< 320 LOC) mit unveränderten Exporten und identischem Verhalten.
    2. **Newznab-Request-Parsing aus `src/app/api/newznab/route.ts` (615 LOC) extrahieren:**
       - Reine Parameter-Parser und Antwort-Helfer
         (`normalizeEpisodeParameter`, `normalizeSeasonParameter`,
         `parseOptionalPositiveInt`, `parseOptionalImdbId`,
         `parseTvSearchContext`, `parsePaginationParameter`, `extractRssTotal`,
         `summarizeSearchTarget`) nach `src/protocol/newznab/request-params.ts`
         auslagern und über `src/protocol/newznab/index.ts` re-exportieren.
       - `src/app/api/newznab/route.ts` sinkt unter ~420 LOC und verantwortet
         rein HTTP-Auth, Dispatch, Diagnostik und XML-Antworten.
    3. Reines Struktur-Refactoring ohne Verhaltensänderung (0 geänderte
       Außenverträge, 0 neue Abhängigkeiten).
  - **Abnahme:**
    - `src/sources/zdf/index.ts`, `src/sources/zdf/renditions.ts`,
      `src/app/api/newznab/route.ts` und `src/protocol/newznab/request-params.ts`
      liegen alle unter 450 LOC; 0 Knip-6-Findings, 0 Architektur-Verstöße.
    - Alle bestehenden ZDF- und Newznab-Tests (`src/sources/zdf/zdf.test.ts`,
      `src/app/api/newznab/route.test.ts`,
      `tests/integration/protocol-sab-newznab-runtime.test.ts`) bestehen ohne
      Abschwächung.
    - Gates: `./scripts/pf check`,
      `./scripts/pf test --tier fast --tier contract --strict`,
      `./scripts/pf build`.

---

## Phase 2 — Live-Betriebsstabilität: Warmup-Worker, YouTube & ARD

Ziel: Alle drei im Homelab-Livebetrieb am 13.12.2026 beobachteten
Stabilitäts- und Vollständigkeitslücken ursächlich beheben (ZDF-Warmup-
Deadline-Abrisse im Enrichment-Worker, YouTube-`yt-dlp`-Timeout-Kaskaden bei
Live-Suchen, 105 ARD-Einträge mit `audioLanguage: null`).

- [x] **O2.1 — Hintergrund-Enrichment-Worker Chunking & Quellen-Firewall-Profil schärfen.**

  - **Voraussetzung:** `O1.1` (Hook-Registrierung in
    `startEnrichmentWorker`/`stopEnrichmentWorker`).
  - **Owner:** `src/sources/batch-enrichment.ts`,
    `src/server/enrichment-worker.ts`, `src/sources/sources.test.ts`,
    `src/server/enrichment-worker.test.ts` (neu),
    `test-matrix/domains/catalogue-sources.json`.
  - **Umsetzung:**
    1. **KISS-Chunking ohne Aufweichung von `HttpRequestBudget` (`src/server/enrichment-worker.ts`):**
       - `warmWantedInventoryEnrichment`: `chunkSize` von `20` auf `6` und
         `concurrency` von `4` auf `3` senken (max. 2 Wellen à 4 s = 8 s
         innerhalb des bestehenden 15-s-`HttpRequestBudget(24, 15_000)` — kein
         ZDF-/ARD-Item startet mehr mit < 1 s Restbudget!).
       - `drainDemandQueue`: analog in 6er-Chunks (statt 32 Items in einem
         einzigen 15-s-Budget) abarbeiten, mit `AbortSignal`-Prüfung zwischen
         den Chunks.
       - YouTube-Items (`item.sourceProviderId === "youtube" || Boolean(item.sourceRef)`)
         in `drainDemandQueue` und `warmWantedInventoryEnrichment` in getrennte
         Sub-Chunks (`chunkSize: 2`, `concurrency: 2`, `timeoutMs: 10_000` mit
         eigenem `HttpRequestBudget(8, 15_000)`) aufteilen, sodass langsame
         `yt-dlp`-Prozesse keine Mediathek-HTTP-Items im selben Chunk ausbremsen.
    2. **Quellen-bewusstes Timeout-/Parallelitätsprofil (`src/sources/batch-enrichment.ts`):**
       - In `enrichSourceAudio`: für Subprozess-Enrichment (`mod.id === "youtube"`)
         ein standardmäßiges Einzel-Timeout von `10_000 ms` (weiterhin strikt
         gedeckelt durch `parentBudget.deadlineAt`) und eine Subprozess-Semaphor-
         Grenze von max. `2` gleichzeitigen `youtube`-Workern vorsehen, während
         alle HTTP-Sendermodule ihr schnelles `4_000 ms`-Profil behalten.
       - Läuft `createIsolatedItemBudget` bereits gegen ein erschöpftes
         Eltern-Budget (`null`), bleibt das Item neutral **ohne**
         `markNegativeCooldown(hash)` auszulösen (Budget-Ende ist kein
         Quellendefekt).
    3. `src/server/enrichment-worker.test.ts` in
       `test-matrix/domains/catalogue-sources.json` (`sources.unit`) eintragen.
  - **Abnahme:**
    - Kausale Unit-Tests (`src/sources/sources.test.ts`,
      `src/server/enrichment-worker.test.ts`) belegen: (a) 15 simulierte
      2-s-Mediathek-Kandidaten im Warmup laufen über 6er-Chunks vollständig
      ohne künstliche `EnrichmentTimeoutError` durch; (b) `batch-enrichment.ts`
      begrenzt parallele YouTube-Enrichments auf max. 2 und respektiert
      `parentBudget.deadlineAt`; (c) abgelaufenes Eltern-Budget setzt keinen
      Negativ-Cooldown; (d) `AbortSignal` beendet laufende Chunks sauber.
    - Gates: `./scripts/pf check`,
      `./scripts/pf test --tier fast --tier contract --strict`.

- [x] **O2.2 — YouTube-Vordergrundsuche von synchronen `yt-dlp`-Massenspawns entkoppeln & an Warmup anbinden.**

  - **Voraussetzung:** `O2.1` (getrenntes YouTube-Chunking & 10-s-/2-Worker-
    Subprozess-Profil im Enrichment-Worker und `batch-enrichment.ts`).
  - **Owner:** `src/orchestration/youtube/search.ts`,
    `src/server/enrichment-worker.ts`, `src/sources/youtube/resolve.test.ts`,
    `tests/integration/youtube-catalogue-runtime.test.ts`, `docs/providers.md`.
  - **Umsetzung:**
    1. **Gedeckeltes Vordergrund-Enrichment (`src/orchestration/youtube/search.ts`):**
       - Statt `enrichSourceAudio(items.slice(0, 1000), budget)` synchron auf
         bis zu 1.000 uncached Videos auszuführen: zuerst alle gebundenen
         Kandidaten per `getStoredEnrichments` (über `item.url_website`) gegen
         den warmen DB-Cache trennen (0 `yt-dlp`-Spawns für gecachte Videos).
       - Für noch uncached Videos im Vordergrund höchstens `8` (begrenzt auf
         das benötigte `offset + size`-Fenster und verbleibendes Budget)
         synchron über `enrichSourceAudio` anreichern; restliche uncached
         gebundene YouTube-Kandidaten nicht-blockierend über
         `triggerDemandEnrichment` (`src/lib/demand-enrichment-hook.ts`) an
         den Hintergrund-Worker übergeben. Werden uncached Kandidaten in den
         Hintergrund zurückgestellt (`deferredCount > 0`), meldet
         `coverage.candidateWindowLimited` ehrlich `true` (niemals
         vollständige Abdeckung behaupten, wenn Treffer noch ausstehen).
       - **Fail-Closed-Vertrag strikt erhalten:** Niemals ein uncached
         YouTube-Item ohne verifizierte `selection` und `sourceAudioEvidence`
         als gültiges Release ausliefern (ungelöste YouTube-Kandidaten werden
         nicht fälschlich als deutsch oder ohne Beleg zurückgegeben); ein
         Timeout einzelner YouTube-Videos darf keine Mediathek-Suche mit
         `HTTP 503` abbrechen.
    2. **YouTube-Wanted-Warmup (`src/server/enrichment-worker.ts`):**
       - In `warmWantedInventoryEnrichment`: bei aktivem
         `provider.youtube.enabled === "true"` und aktuellem YouTube-Index
         (`readYoutubeCatalogueIndex` + `boundYoutubeItems`) fehlende
         überwachte Serien/Filme aus `ArrInventory` zusätzlich gegen gebundene
         YouTube-Mappings auflösen und bis zu `12` uncached Videos je
         Warmup-Lauf über den getrennten YouTube-Sub-Chunk aus `O2.1` vorwärmen.
  - **Abnahme:**
    - Kausale Dual-Backend-Integrationstests (SQLite + PostgreSQL 18 in
      `tests/integration/youtube-catalogue-runtime.test.ts`, mit gemocktem
      Resolver) belegen: (a) eine YouTube-Suche mit 25 uncached gebundenen
      Videos ruft im Vordergrund höchstens `8` Resolver auf und übergibt die
      übrigen an den Demand-Hook; (b) bereits in `SourceEnrichment` gecachte
      YouTube-Videos erzeugen 0 Resolver-Aufrufe; (c) unaufgelöste Videos
      erhalten kein fabriziertes `audioLanguage`/`sourceAudioEvidence`;
      (d) `warmWantedInventoryEnrichment` wärmt fehlende gebundene
      YouTube-Episoden im Hintergrund vor (und no-opt bei
      `PINGUFUNK_WRITES_ENABLED=0` oder deaktiviertem YouTube).
    - Gates: `./scripts/pf check`,
      `./scripts/pf test --tier fast --tier contract --strict`,
      `./scripts/pf test --suite database.postgresql --strict`.

- [x] **O2.3 — ARD `audioLanguage: null`-Lücke fail-closed schließen (`ard/media.ts`, `ard/index.ts`).**

  - **Voraussetzung:** keine (sofort unabhängig startbar).
  - **Owner:** `src/sources/ard/media.ts`, `src/sources/ard/index.ts`,
    `src/sources/ard/ard-cdn-evidence.test.ts`,
    `tests/integration/sources-enrichment-runtime.test.ts`, `docs/providers.md`.
  - **Umsetzung:**
    1. **Query-Token-resistentes URL-Matching (`src/sources/ard/media.ts`, `src/sources/ard/index.ts`):**
       - Gemeinsame Hilfsfunktion `matchArdMediaEntries(media, url)`: sucht
         zuerst exaktes `entry.url === url`, fällt bei Miss auf
         `stableUrlIdentity(entry.url) === stableUrlIdentity(url)` zurück
         (weiterhin streng fail-closed bei widersprüchlichen Editionen oder
         Maßen; unbekannte Selektoren wie `&audio=other` bleiben durch
         `stableUrlIdentity` getrennt!). In `ardEdition`, `ardDimensions` und
         den Slot-Checks in `ard/index.ts` einheitlich nutzen.
    2. **Gezielte Klassifikation fehlender vs. widersprüchlicher ARD-Audiospuren:**
       - `ardEdition` bleibt strikt fail-closed bei gemischten Sprachen,
         `sign-language` oder blockierten Streams.
       - Meldet ARD Page-Gateway für eine gematchte progressive MP4-URL
         hingegen `audios: []` oder ausschließlich `und`/`unknown` (kein
         Konflikt, sondern fehlende API-Deklaration) **und** `isProbeableMp4(url)`
         trifft zu (z. B. `ctv-videos.daserste.de`, ohne die strikte
         Host-Allowlist in `src/lib/mp4-audio-language.ts` zu lockern!), fällt
         `ardSource.enrich` / `ardSource.enrichRenditions` gezielt auf
         `probeMp4MediaFacts` zurück, um verifizierte `audioLanguage` (und ggf.
         fehlende Maße) direkt aus den MP4-Headern zu lesen.
       - **Schutz bestehender Verträge:** `buildArdAudioEvidence` bleibt
         ausschließlich an eine eindeutige ARD-Page-Gateway-Deklaration
         (`edition?.audioLanguage === "de"`) gekoppelt; alle negativen
         `verifySourceAudio`- und `isProbeableMp4`-Assertions in
         `ard-cdn-evidence.test.ts` bleiben unverändert streng.
  - **Abnahme:**
    - Kausale Unit-Tests in `src/sources/ard/ard-cdn-evidence.test.ts` belegen:
      (a) ARD-URL mit rotiertem `?token=...` matcht eindeutig gegen Page-Gateway
      (`audioLanguage: "de"`, `1920x1080`), während `&audio=other` weiterhin
      abgewiesen wird; (b) ARD-Item mit `audios: []` auf `ctv-videos.daserste.de`
      erhält via MP4-Fallback `audioLanguage: "de"` + Maße, während gemischte
      `deu`+`fra`-Audios fail-closed `null` bleiben; (c) bestehende
      `verifySourceAudio`- und `isProbeableMp4(rbb-progressive.ard-mcdn.de) === false`-
      Tests bleiben unverändert grün.
    - Gates: `./scripts/pf check`,
      `./scripts/pf test --tier fast --tier contract --strict`,
      `./scripts/pf test --suite database.postgresql --strict`.

---

## Phase 3 — Trefferquote & Medien-Parität für Radarr/Sonarr

Ziel: Reale Mediathek-Film-Treffer in Radarr verbessern ohne unsichere
Titel-Raterei, ZDF/3sat progressive MP4s auf ARD-Dual-Audio-Parität heben und
HLS-Downloads mit echten MB-Fortschritten ausstatten.

- [x] **O3.1 — Film-Matching: ÖR-Sendereihen- & `topic`-Präfixe streng fail-closed unterstützen.**

  - **Voraussetzung:** keine (sofort unabhängig startbar).
  - **Owner:** `src/matching/title-normalize.ts`, `src/matching/movies.ts`,
    `src/matching/explain.ts`, `src/matching/movie-matcher.test.ts`,
    `docs/architecture.md`.
  - **Umsetzung:**
    1. **Explizite ÖR-Filmreihen-Präfixe (`src/matching/title-normalize.ts`):**
       - In `movieSourceTitle` explizit dokumentierte ÖR-Sendereihen-Präfixe
         am Titelanfang strippen, sofern sie von `:`, `-`, `–` oder `—` gefolgt
         werden und ein nicht-leerer Filmtitel verbleibt (`SommerKino im Ersten`,
         `FilmMittwoch im Ersten`, `FilmDienstag im Ersten`,
         `Fernsehfilm der Woche`, `Montagskino`, `Kino im Zweiten`,
         `arte-Kino`, `3sat-Film`, `Spielfilm`).
    2. **Einziger geteilter Titel-Matcher für Live-Suche & Match-Debugger (`src/matching/title-normalize.ts`):**
       - Neue reine Funktion `resolveMovieTitleMatch(itemTitle, itemTopic, normalizedNames)`
         als Single Owner für **sowohl** `src/matching/movies.ts` **als auch**
         `src/matching/explain.ts` (entfernt die duplizierte
         `knownTitles.includes(...)`-Prüfung in `explain.ts:591-615`, sodass
         Live-Matcher und Match-Debugger garantiert identisch begründen!):
         - Prüft zuerst exakten Titel-Match nach `movieSourceTitle` +
           `normalizeMovieTitle`.
         - Beginnt der bereinigte Titel exakt mit `${item.topic}` + Trenner
           (`:`, `-`, `–`, `—`) (z. B. `topic: "James Bond 007"`,
           `title: "James Bond 007 - Sag niemals nie"`), zählt der abgetrennte
           Resttitel genau dann als `exact`, wenn:
           - er mindestens 2 Zeichen lang ist, nicht rein numerisch ist und
             kein generischer Episoden-/Teilmarker (`Teil \d+`, `Folge \d+`)
             ist, **und**
           - der normalisierte Resttitel exakt in `normalizedNames` (TMDB-Titel,
             deutscher Titel oder TMDB-Alias) enthalten ist.
         - Für `identityVerified` gelten weiterhin ausnahmslos alle strengen
           Belege in `src/matching/movies.ts`: `exact === true`,
           `duration.expectedVerified === true`, gültiges `year !== null` und
           kein Jahreskonflikt.
  - **Abnahme:**
    - Kausale Unit-Tests in `src/matching/movie-matcher.test.ts` (plus
      `explainMovie`-Prüfung) belegen: (a) `"SommerKino im Ersten: Green Border (2023)"`
      und `"James Bond 007 - Sag niemals nie"` (`topic: "James Bond 007"`,
      Laufzeit 134 Min vs. TMDB 134 Min, 1983) erhalten `identityVerified: true`;
      (b) gleiches Präfix mit falscher Laufzeit, anderem Jahr (Remake) oder
      nicht-exaktem Resttitel bleibt strikt `identityVerified: false`, und
      `explainMovie` meldet exakt Laufzeit-/Jahreskonflikt statt falscher
      Titel-Ablehnung; (c) `"James Bond 007 - Teil 1"` wird niemals als exakter
      Filmtitel akzeptiert.
    - Gates: `./scripts/pf check`,
      `./scripts/pf test --tier fast --tier contract --strict`.

- [x] **O3.2 — ZDF/3sat Progressive-MP4 Dual-Audio (`Deutsch + Originalton`) auf ARD-`F4.4`-Parität.**

  - **Voraussetzung:** `O1.3` (`src/sources/zdf/renditions.ts` extrahiert).
  - **Owner:** `src/sources/zdf/renditions.ts`, `src/sources/zdf/index.ts`,
    `src/sources/zdf/ptmd.ts`, `src/sources/zdf/zdf.test.ts`,
    `tests/integration/source-workers-runtime.test.ts`, `docs/providers.md`,
    `docs/architecture.md`.
  - **Umsetzung:**
    1. **Kleinste progressive Standard-OV-MP4 deterministisch wählen (`src/sources/zdf/renditions.ts`):**
       - Neue Funktion `extractZdfOriginalAudioTrack(renditions: ZdfMediaRendition[]): SourceAudioTrack | null`:
         filtert alle `protocol === "mp4"`-Renditions mit
         `audioKind === "original"`, `!audioDescription`, `!signLanguage`,
         `!clearSpeech` und `!isGermanLanguageCode(audioLanguage)` und sortiert
         deterministisch nach kleinster Datenmenge:
         1. explizite `bandwidthBps` (aufsteigend),
         2. Bitrate-Token aus dem ZDF-Dateinamen (`_(\d+)k_`, z. B. `808` <
            `1628` < `3328` < `6628`),
         3. `width * height` (falls vorhanden),
         4. `url.localeCompare` als stabiler Tie-Breaker.
       - Liefert die kleinste OV-MP4 als `SourceAudioTrack` (`kind: "original"`,
         ISO-639-2-`language`, `url`, `label: "Originalton (<Sprache>)"`).
       - In `src/sources/zdf/index.ts` (`enrich` & `enrichRenditions`):
         analog `mergeArdAudioTracks` diese OV-MP4 **ausschließlich** an
         verifizierte deutsche Standard-Slots (`audioLanguage === "de"`,
         `!originalVersion`, `!audioDescription`, `!signLanguage`) anhängen —
         niemals an OV- oder AD-Slots! (Damit zieht `ptmd.ts` nicht mehr die
         1080p-OV-Datei in `audioTracks` für progressive Downloads.)
    2. **Bestehenden Single-Pass-Muxer unverändert wiederverwenden:**
       - `src/server/secondary-audio.ts` (`stageSecondaryMp4Audio` +
         `convertMp4ToMkvWithOptionalDualAudio`) konsumiert
         `SourceEnrichment.extraJson.audioTracks` bereits quellenunabhängig —
         kein zweiter Dual-Audio-Codepfad; volle Respektierung von
         `download.includeOriginalAudio` (Default `false`), `paceDownloadBytes`
         und Fallback auf einspuriges DE-MKV bei OV-404/Mux-Fehler.
  - **Abnahme:**
    - Kausale Unit-Tests in `src/sources/zdf/zdf.test.ts` belegen: (a) aus
      mehreren OV-MP4-Qualitäten (`_6628k_`, `_3328k_`, `_808k_`) sowie AD
      (`_a5a6_`) wählt `zdfSource` deterministisch `_808k_` (niemals AD/KS/DGS)
      und hängt sie ausschließlich an deutsche Standard-Slots; (b) deutsche
      Eigenproduktionen ohne fremdsprachige OV-Spur erzeugen keinen OV-Track.
    - Dual-Backend-Integrationstest in
      `tests/integration/source-workers-runtime.test.ts` (SQLite + PostgreSQL 18)
      belegt das vollständige Single-Pass-Dual-Audio-MKV (`deu` default +
      `fra`/`eng` non-default) für eine ZDF-MP4 bei
      `download.includeOriginalAudio=true` sowie Überspringen bei `false`.
    - Gates: `./scripts/pf check`,
      `./scripts/pf test --tier fast --tier contract --strict`,
      `./scripts/pf test --suite database.postgresql --strict`.

- [x] **O3.3 — Realistische MB- & Restgrößen-Fortschritte für HLS-Downloads (`hls-downloader.ts`).**

  - **Voraussetzung:** keine (sofort unabhängig startbar).
  - **Owner:** `src/transports/hls-downloader.ts`, `src/server/ytdlp.test.ts`,
    `docs/architecture.md`.
  - **Umsetzung:**
    1. `parseYtdlpProgressLine` in `src/transports/hls-downloader.ts` extrahiert
       zusätzlich zur Prozentzahl, Geschwindigkeit und ETA die optionale
       Größenangabe aus `of ~  1.45GiB` / `of 500.00MiB` (`B`/`KiB`/`MiB`/`GiB`/
       `KB`/`MB`/`GB`; bei `N/A`/`Unknown` ehrlich `0`).
    2. `YtdlpDownloadOptions.onProgress` bleibt abwärtskompatibel über einen
       optionalen 4. Parameter
       `bytes?: { downloadedBytes: number; totalBytes: number }`.
    3. `downloadHlsStream` leitet daraus monotone, realistische Byte-Werte an
       `onProgress(percent, downloadedBytes, totalBytes, speed)` weiter:
       - Video-Phase (0–85 %): `videoDownloadedBytes` / `videoTotalBytes`.
       - Audio-Phase (85–95 %): kumulierte Summe aus finaler (bzw. zuletzt
         geschätzter) Video-Größe + Audio-Bytes, sodass `mb`/`mbleft` in
         SABnzbd (`Radarr`/`Sonarr`) und `/downloads` realistisch herunterzählen
         statt `0 MB`.
       - Bei `of N/A` / `of Unknown` bleiben `downloadedBytes = 0, totalBytes = 0`
         (keine erfundenen Schätzwerte).
  - **Abnahme:**
    - Kausale Unit-Tests in `src/server/ytdlp.test.ts` belegen: (a) HLS-Zeilen
      mit `of ~  1.45GiB` und `of ~  80.00MiB` liefern realistische, monoton
      steigende `downloadedBytes`/`totalBytes` über Video- und Audio-Phase;
      (b) Zeilen mit `of N/A` oder `of Unknown` liefern ehrlich `0, 0` ohne
      `NaN`/Absturz; (c) bestehende 3-Parameter-`onProgress`-Aufrufer bleiben
      unverändert kompatibel.
    - Gates: `./scripts/pf check`,
      `./scripts/pf test --tier fast --tier contract --strict`.

---

## Phase 4 — Transparenz, Self-Service-Cache-Hygiene & Sender-Canary

Ziel: Im Problemfall in Sekunden direkt in der Web-UI sehen, was Sonarr/Radarr
angefragt haben und was ausgeliefert wurde, unvollständige Enrichment-Caches
pro Sender gezielt neu anstoßen, fehlende Serien-Matches mit einem Klick als
Ruleset-Entwurf übernehmen und Sender-Layout-Brüche frühzeitig über einen
optionalen Canary erkennen.

- [x] **O4.1 — Kompaktes Newznab-Such- & Ablehnungsprotokoll im bestehenden Live-Ringpuffer (`/logs`).**

  - **Voraussetzung:** `O1.3` (`src/protocol/newznab/request-params.ts`
    extrahiert, sodass `src/app/api/newznab/route.ts` schlank bleibt).
  - **Owner:** `src/lib/decision-diagnostics-runtime.ts`,
    `src/lib/activity-log.ts`, `src/lib/live-events.ts`,
    `src/protocol/newznab/request-params.ts`, `src/app/api/newznab/route.ts`,
    `src/app/logs/page.tsx`, `src/lib/observability.test.ts`,
    `src/app/api/newznab/route.test.ts`, `docs/architecture.md`.
  - **Umsetzung:**
    1. **Request-lokaler Diagnose-Snapshot (`src/lib/decision-diagnostics-runtime.ts`):**
       - Schlanke Hilfsfunktion `snapshotCurrentDecisions(): DecisionEvent[]`
         ergänzen, die die im aktiven `AsyncLocalStorage`-Kontext bisher
         gesammelten kategorialen `DecisionEvent`-Zähler lesend zurückgibt,
         sodass `handleIndexerRequest` sie noch vor Abschluss von
         `withDecisionDiagnostics` für `recordActivity` auswerten kann.
    2. **Bestehenden Ringpuffer schärfen statt zweiten Puffer zu bauen:**
       - `ActivityEvent` (`src/lib/activity-log.ts`) und `LiveActivityEvent`
         (`src/lib/live-events.ts`) um zwei optionale, strikt über `redactText`
         und Längenlimits sanitisierte Felder erweitern:
         - `detail?: string` (max. 240 Zeichen, kompakte Pipeline-Bilanz aus
           `snapshotCurrentDecisions()`, z. B. Katalog-Kandidaten,
           `language_unknown`, `rendition_unverified`, `rights_expired`,
           `identity_verified`).
         - `releaseSample?: string[]` (max. 3 ausgelieferte Release-Titel je
           max. 160 Zeichen, strikt ohne URLs, Query-Strings oder API-Keys).
    3. **Null-Overhead-Befüllung & UI-Darstellung (`request-params.ts`, `newznab/route.ts`, `logs/page.tsx`):**
       - Helfer in `src/protocol/newznab/request-params.ts` extrahiert bis zu 3
         `<title>`-Werte aus dem bereits serialisierten RSS-XML (0 Zusatzabfragen)
         und formatiert `detail` aus `snapshotCurrentDecisions()`.
       - Alle Such-/RSS-`recordActivity`-Aufrufe in `src/app/api/newznab/route.ts`
         übergeben `detail` und `releaseSample`.
       - `src/app/logs/page.tsx` zeigt im bestehenden Tab _Live-Aktivität_
         `detail` und die bis zu 3 `releaseSample`-Badges kompakt an (inkl.
         Echtzeit-Update über bestehendes SSE `useLiveEvents`).
  - **Abnahme:**
    - Kausale Unit-Tests (`src/lib/observability.test.ts`,
      `src/app/api/newznab/route.test.ts`) belegen: (a) eine Newznab-Suche
      schreibt `detail` + `releaseSample` (max. 3 Titel) in den Ringpuffer und
      emittiert sie über SSE; (b) Secrets/API-Keys/URLs werden zuverlässig
      redaktiert bzw. nie übernommen; (c) bestehende `recordActivity`-Aufrufer
      ohne `detail`/`releaseSample` funktionieren unverändert weiter.
    - Desktop-only Visual QA (`pingufunk-visual-qa`) auf `/logs` (Tab
      _Live-Aktivität_, Filter _Suche/RSS_): Matched-Screenshots, 0 Konsolen-
      und 0 Netzwerkfehler.
    - Gates: `./scripts/pf check`,
      `./scripts/pf test --tier fast --tier contract --strict`,
      `./scripts/pf build`.

- [x] **O4.2 — Enrichment-Health-Übersicht & selektiver Sender-Cache-Reset (`/settings` Tab _Cache_, `/api/cache`).**

  - **Voraussetzung:** `O1.2` (`src/sources/enrichment-store.ts` und
    `src/app/api/cache/route.ts` liegen im CI-`db_changed`-Scope).
  - **Owner:** `src/sources/enrichment-store.ts`, `src/app/api/cache/route.ts`,
    `src/app/settings/enrichment-cache-card.tsx` (neu, < 220 LOC),
    `src/app/settings/page.tsx`,
    `tests/integration/sources-enrichment-runtime.test.ts`,
    `tests/integration/settings-runtime.test.ts`,
    `test-matrix/domains/catalogue-sources.json`, `docs/architecture.md`.
  - **Umsetzung:**
    1. **Single Owner in `src/sources/enrichment-store.ts`:**
       - `getEnrichmentHealthSummary()`: aggregiert über `prisma.sourceEnrichment`
         (mit `expiresAt > now`, SQLite- & PostgreSQL-18-kompatibel) pro
         `SourceModuleId` (`ard`, `zdf`, `arte`, `srf`, `orf`, `youtube`,
         `generic`) die ehrlichen Zähler:
         - `total`: aktive (nicht abgelaufene) Zeilen
         - `okComplete`: `status === "ok"` mit verifizierter `audioLanguage`
           **und** `width`/`height`
         - `okIncomplete`: `status === "ok"` mit fehlender `audioLanguage` oder
           fehlender Auflösung (macht auch ältere unvollständige/vergiftete
           Zeilen transparent!)
         - `unavailable`: `status === "unavailable"`
       - `clearStoredEnrichments(sourceModule?: SourceModuleId): Promise<{ deletedCount: number }>`:
         strikt hinter `writesEnabled()`, löscht alle oder genau die Zeilen des
         gewählten `sourceModule` aus `SourceEnrichment` und leert
         `clearEnrichmentMemoryState()`.
    2. **Abwärtskompatible Erweiterung von `/api/cache` (`src/app/api/cache/route.ts`):**
       - `GET /api/cache`: liefert weiterhin `tvdbSeries`, `tvdbEpisodes` und
         ergänzt `enrichmentHealth` aus `getEnrichmentHealthSummary()` (keine
         direkten `SourceEnrichment`-Queries in der Route).
       - `DELETE /api/cache`:
         - Ohne Query-Parameter (bisheriges Verhalten): leert unverändert nur
           die In-Memory-Caches (`clearAllRuntimeCaches()`), bleibt im
           Read-Only-Modus funktionsfähig und lässt historische DB-Zeilen
           unangetastet.
         - Mit `?scope=enrichment` (optional `&sourceModule=<SourceModuleId>`):
           prüft `checkCsrfOrigin(request)`, validiert `sourceModule` streng
           gegen `SOURCE_MODULE_IDS` (`HTTP 400` bei unbekanntem Modul), prüft
           `writesEnabled()` (`HTTP 503` im Wartungsmodus), ruft
           `clearStoredEnrichments(sourceModule)` auf und antwortet mit
           `{ success: true, scope: "enrichment", sourceModule: sourceModule ?? "all", deletedCount }`.
       - `src/app/api/cache/**` in `test-matrix/domains/catalogue-sources.json`
         (`catalogue-sources.paths`) verankern.
    3. **Modulare UI-Karte im bestehenden Tab _Cache_ (`src/app/settings/enrichment-cache-card.tsx`, `src/app/settings/page.tsx`):**
       - Lädt `GET /api/cache` beim Öffnen des Tabs _Cache_ (analog
         `fetchSystemInfo` beim Tab _System_), zeigt eine kompakte Tabelle pro
         Sender (Vollständig / Unvollständig / Nicht verfügbar) und bietet pro
         Sender (sowie für alle) einen Button _„Cache leeren“_ mit
         `AlertDialog`-Bestätigung und klarer Rückmeldung (`deletedCount` bzw.
         Wartungsmodus-Hinweis).
  - **Abnahme:**
    - Dual-Backend-Integrationstests (SQLite + PostgreSQL 18 in
      `tests/integration/sources-enrichment-runtime.test.ts` und
      `tests/integration/settings-runtime.test.ts`) belegen:
      (a) `getEnrichmentHealthSummary()` zählt `okComplete`, `okIncomplete` und
      `unavailable` pro Sender korrekt; (b) `DELETE /api/cache?scope=enrichment&sourceModule=zdf`
      löscht ausschließlich ZDF-Zeilen, lässt ARD/ARTE unberührt, blockiert
      Cross-Site-CSRF (`403`), weist ungültige `sourceModule` ab (`400`) und
      liefert bei `PINGUFUNK_WRITES_ENABLED=0` sauber `503` ohne Löschung;
      (c) `DELETE /api/cache` ohne Parameter bewahrt weiterhin alle DB-Zeilen
      und bleibt bei `PINGUFUNK_WRITES_ENABLED=0` nutzbar.
    - Desktop-only Visual QA (`pingufunk-visual-qa`) auf `/settings` Tab _Cache_
      (inkl. Klick-Flow auf Bestätigungsdialog im Test-Server mit Wegwerf-DB):
      Matched-Screenshots, 0 Konsolen- und 0 Netzwerkfehler.
    - Gates: `./scripts/pf check`,
      `./scripts/pf test --tier fast --tier contract --strict`,
      `./scripts/pf test --suite database.postgresql --strict`,
      `./scripts/pf build`.

- [x] **O4.3 — 1-Klick-Brücke „Match-Diagnose → Ruleset-Entwurf“ (`/logs?tab=match` → `/rulesets`).**

  - **Voraussetzung:** keine (sofort unabhängig startbar).
  - **Owner:** `src/lib/ruleset-draft.ts` (neu, ~50 LOC reine
    URL-Serialisierung/-Validierung für Client & Unit-Tests),
    `src/lib/ruleset-draft.test.ts` (neu), `src/app/logs/match-debugger.tsx`,
    `src/app/rulesets/page.tsx`, `src/app/rulesets/ruleset-editor-dialog.tsx`,
    `test-matrix/domains/matching-protocol.json`, `docs/architecture.md`.
  - **Umsetzung:**
    1. **Reiner Draft-Contract (`src/lib/ruleset-draft.ts`):**
       - `buildRulesetDraftHref({ tvdbId, topic, showName, channel })` und
         `parseRulesetDraftParams(searchParams)`: strikte Validierung
         (positive Ganzzahl `tvdbId`, `topic`/`showName` max. 200 Zeichen,
         optionales `channel` max. 64 Zeichen → vorausgefüllter
         `channel`-`ExactMatch`-Filter im JSON), keine Secrets, keine
         RegEx-Injektion. `src/lib/ruleset-draft.ts` und
         `src/lib/ruleset-draft.test.ts` in
         `test-matrix/domains/matching-protocol.json` eintragen.
    2. **Rein lesender Entwurfs-Link in `src/app/logs/match-debugger.tsx`:**
       - Bei `result.query.kind === "series"` und einem abgelehnten Kandidaten
         (`candidate.verdict === "rejected"` mit
         `candidate.rejectionStage === "matching"` und nicht-leerem
         `candidate.topic`) einen Link-Button _„Ruleset-Entwurf erstellen“_
         anzeigen, der auf `buildRulesetDraftHref(...)` verweist (0 DB-Writes).
    3. **Sichere Entwurfs-Vorbelegung in `/rulesets` (`src/app/rulesets/page.tsx`, `src/app/rulesets/ruleset-editor-dialog.tsx`):**
       - `RulesetsPage` liest `?draft=1` beim Mount clientseitig über
         `window.location.search` aus (Next-16-static-build-sicher, analog
         `src/app/logs/page.tsx`) und öffnet `RulesetEditorDialog` im
         **Erstell-Modus** über einen neuen optionalen `draft`-Prop (streng
         getrennt von `initial: RulesetRecord | null`, sodass Dialog-Titel
         _„Neues Ruleset erstellen“_ und `POST /api/rulesets` ohne `id`
         eindeutig bleiben). Niemals automatisches Speichern — der Nutzer
         prüft erst per _„Gegen Katalog testen“_ und speichert bewusst selbst.
  - **Abnahme:**
    - Kausale Unit-Tests (`src/lib/ruleset-draft.test.ts`) belegen saubere
      Roundtrip-Serialisierung, optionalen Kanal-Filter sowie sicheres
      Ablehnen ungültiger/negativer `tvdbId` oder übergroßer Strings.
    - Desktop-only Visual QA (`pingufunk-visual-qa`): Maus-Klick von
      `/logs?tab=match` auf _„Ruleset-Entwurf erstellen“_ öffnet `/rulesets`
      mit vorausgefülltem Erstell-Dialog (Titel _„Neues Ruleset erstellen“_,
      korrekte Felder, 0 ungefragte `POST /api/rulesets`-Writes vor Klick auf
      _Speichern_); Matched-Screenshots, 0 Konsolen- und 0 Netzwerkfehler.
    - Gates: `./scripts/pf check`,
      `./scripts/pf test --tier fast --tier contract --strict`,
      `./scripts/pf build`.

- [x] **O4.4 — Manueller Sender-Contract-Canary (`./scripts/pf canary-sources`) & optionale CI-Dispatch-Option.**

  - **Voraussetzung:** keine (sofort unabhängig startbar; profitiert von `O1.3`
    und `O2.3`).
  - **Owner:** `src/sources/canary.ts` (neu, < 250 LOC),
    `src/sources/canary.test.ts` (neu), `scripts/tooling/canary-sources.mjs`
    (neu, ~80 LOC Node-26-CLI-Wrapper, nutzt den bestehenden
    `tests/fixtures/node-ts-alias-hook.mjs` via `--import` statt einen zweiten
    `@/*`-Loader zu duplizieren), `scripts/pf.mjs`,
    `test-matrix/domains/catalogue-sources.json`,
    `.forgejo/workflows/integration.yml`, `scripts/test/verify-ci-workflows.mjs`,
    `docs/ci-release.md`, `docs/providers.md`.
  - **Umsetzung:**
    1. **Reiner Canary-Evaluator in Säule 3 (`src/sources/canary.ts`) — strikt ohne `mediathek-client`:**
       - Akzeptiert per Dependency Injection
         `samples: Partial<Record<CanaryBroadcaster, ApiResultItem>>`
         (`ard`, `zdf`, `3sat`, `arte`, `srf`, `orf`) — **0 Importe** von
         `@/lib/mediathek-client` unter `src/sources/**` (erhält `F1.4`!) und
         **0 DB-Writes** (`PINGUFUNK_WRITES_ENABLED=0`).
       - Führt für jeden übergebenen Sender das echte Sendermodul (`ardSource`,
         `zdfSource`, `arteSource`, `srfSource`, `orfSource`) mit streng
         begrenztem `HttpRequestBudget` aus und klassifiziert deterministisch:
         - `pass`: verifizierte `audioLanguage` + verifizierte `width × height`
         - `degraded`: teilweise Fakten (z. B. Sprache verifiziert, aber Maße
           oder Ablaufdatum fehlen)
         - `fail`: 0 verifizierte Sprach-/Bildfakten oder Parser-/Netzwerkfehler
       - Strikte Secret-Freiheit: gibt niemals Tokens, Header oder private URLs
         aus (nur Sender, Status, extrahierte Fakten und Dauer in ms).
    2. **CLI-Wrapper & Stichproben-Ermittlung außerhalb von `src/sources/` (`scripts/tooling/canary-sources.mjs`, `scripts/pf.mjs`):**
       - `./scripts/pf canary-sources [--source ard|zdf|3sat|arte|srf|orf] [--fixture <pfad.json>] [--strict] [--json]`
       - Ohne `--fixture` ermittelt ausschließlich das manuelle CLI je 1
         aktuellen öffentlichen Eintrag (>= 30 Min) pro gewähltem Sender über
         öffentliche Mediathek-Metadaten (keine fest einkodierten ablaufenden
         Video-URLs!); mit `--fixture` arbeitet es 100 % offline gegen lokale
         JSON-Fixtures.
       - Läuft **niemals** in `./scripts/pf check`, `--tier fast`,
         `--tier contract` oder `ci.yml`. Exit-Code `0` bei lauter `pass`
         (bzw. ohne `--strict` auch `degraded`), `1` bei `fail` (und mit
         `--strict` auch bei `degraded`).
    3. **Optionale manuelle Dispatch-Stufe in `.forgejo/workflows/integration.yml`:**
       - Neue `workflow_dispatch`-Choice-Option `canary` neben
         `all`/`arr`/`media`/`database`: der bestehende `container`-Job erhält
         `if: inputs.suite != 'canary'`, und ein separater leichtgewichtiger
         `canary`-Job (`if: inputs.suite == 'canary'`) führt ohne Docker-Build
         oder Arr-Fixture-Images ausschließlich `./scripts/pf canary-sources`
         aus (blockiert niemals `ci.yml` oder Releases).
       - **Explizites Entscheidungsgate:** Ein automatischer wöchentlicher
         `schedule`-Cron in Forgejo CI wird **nicht** stillschweigend
         aktiviert, sondern erst nach ausdrücklicher Freigabe durch den Nutzer
         ergänzt.
  - **Abnahme:**
    - Kausale Unit-Tests (`src/sources/canary.test.ts`, in
      `test-matrix/domains/catalogue-sources.json` unter `sources.unit`
      eingetragen) prüfen mit 100 % synthetischen HTTP-Fixtures (0 Live-Netzwerk!)
      alle drei Zustände (`pass`, `degraded`, `fail`), Exit-Code-/Strict-Logik,
      Timeout-Isolation pro Sender und Secret-Freiheit.
    - 0 `@/lib/mediathek-client`-Importe unter `src/sources/**`;
      `node scripts/test/verify-ci-workflows.mjs` prüft die aktualisierte
      `integration.yml`; 0 Knip-6-Findings, 0 Architektur-Verstöße.
    - Gates: `./scripts/pf check`,
      `./scripts/pf test --tier fast --tier contract --strict`.

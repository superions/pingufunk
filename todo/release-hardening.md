# Pingufunk: Release-Hardening, Rest-Fixes & Abschluss-Gates (Phasen-TODOs)

> **Status: ABGESCHLOSSEN**

Gültig gegen den jeweils aktuellen Stand von `origin/main` (bewusst ohne
festgeschriebene Basis-Commit-SHAs).

Dieses Dokument sammelt alle nach Abschluss von Architektur-Umbau (`A0.2`–`A5.8`)
und Plattform-Modernisierung (`M1.1`–`M5.1`) noch offenen Code-, Protokoll-, UI-,
Test-Matrix-, Doku-, CI- und Repository-Hygiene-Punkte als eigenen,
codeverankerten Ausführungsplan. Nach erfolgreichem Abschluss von Phase 1–4 sind
auch die verbleibenden Code-/CI-/Hygiene-Checkboxen (`A0.1`, `A0.4`, `A5.4`) in
[`todo/architecture-overhaul.md`](architecture-overhaul.md) abhakbar; der
eigentliche Homelab-Betriebs-Rollout (`A6.1`) bleibt streng hinter einem
separaten Operations-Freigabegate.

---

## Gemeinsame Leitlinien, Sicherheitsregeln und Abnahmepolitik

- **Arbeitsbranch & Push-Regel:** Direkt auf `main` (Nutzerentscheidung
  2026-12-05). Fertige, verifizierte Commits direkt auf `origin/main` pushen und
  auf `dev-01` (`/home/roekvar/dev/pingufunk`) nachziehen.
- **KISS & keine versteckten Filter/Konfigurationen:** Sonarr, Radarr und
  Prowlarr bleiben Filter- und Import-Owner. Serverseitige Secrets
  (`PINGUFUNK_API_KEY_FILE` / `PINGUFUNK_API_KEY`) werden niemals im Browser
  eingegeben oder im Klartext ausgeliefert; `/settings` zeigt für Secrets
  ausschließlich schreibgeschützte Status-Karten analog TVDB/TMDB/SRG-SSR.
- **Dual-Backend-Parität (SQLite & PostgreSQL 18 gleichwertig):** Keine neue
  Schema-Migration ohne zwingenden Grund. Alle geänderten Protokoll-, Queue- und
  Settings-Pfade müssen gegen disposable SQLite **und** disposable PostgreSQL 18
  verifiziert werden.
- **Secret- & Fehlerschutz:** Keine Credentials in Logs, Activity-Ringpuffer,
  Diagnosen, RSS-Snapshot-Cache-Keys, Fehlermeldungen oder fremden URLs.
  Fehlkonfigurierte Secrets (`CredentialConfigurationError`) schlagen immer
  fail-closed fehl.
- **Verifikation & Pingufunk-Gates (`./scripts/pf`, `test-matrix/`, `yarn`):**
  - Gezielte Matrix-Auswahl: `./scripts/pf test --changed --strict` bzw.
    `./scripts/pf test --suite protocol.unit --suite protocol.sqlite --strict`
    (identisch zu `bash scripts/test/run.sh ...`)
  - Vollständige lokale Qualitätsgates: `./scripts/pf check` (`preflight`,
    `guard`, Oxlint, `oxlint-tsgolint`, Prettier, TypeScript 7 `tsgo`,
    `validate`), `./scripts/pf test --tier fast --tier contract --strict`
    (umfasst u. a. `matrix.self-check`, `unit.all`, `sqlite.all`),
    `./scripts/pf test --suite database.postgresql --strict` und
    `./scripts/pf build`
  - UI-Änderungen zusätzlich Desktop-only per `pingufunk-visual-qa` (Maus für
    Navigation/Klicks, Tastatur nur für Texteingaben, Konsole fehlerfrei; keine
    Mobil-/Gerätechecks).
- **Explizite Freigabegrenzen:** Remote-Branch-Löschungen auf `github`,
  `workflow_dispatch` von `.forgejo/workflows/integration.yml` sowie jeder
  Homelab-Rollout (`A6.1`) erfordern eine eigene ausdrückliche Nutzerfreigabe.
- **Umsetzungsregel:** Beginn beim ersten offenen Punkt der gewählten Phase;
  Abhängigkeiten vor jedem Punkt prüfen. Ein Punkt wird erst `[x]`, wenn
  Producer, Consumer, Tests und Doku gemeinsam aktualisiert, kritisch gereviewt
  und ohne offene Findings grün verifiziert sind.

### Phasen-Übersicht und Abhängigkeiten

1. **Phase 1 — Protokoll-, SAB- & Test-Matrix-Hardening (`R1.1`–`R1.3`):**
   `apikey`-Durchreichung in `<enclosure url>` (snapshot- & origin-sicher),
   `t=details`-Größe, Newznab-XML-Bereinigung, SAB-Queue-Gesamtsummen +
   persistentes globales Pause (inkl. Read-Only-Modus), vollständige
   `test-matrix/`-Einbindung und HLS-Default-Quality-Beweis. _Sofort startbar;
   `R1.1`, `R1.2`, `R1.3` sind unabhängig parallelisierbar._
2. **Phase 2 — Settings-UI, READMEs & TODO-/Doku-Konsistenz (`R2.1`–`R2.2`):**
   `/settings`-Statuskarte für `PINGUFUNK_API_KEY` + validiertes Eingabefeld für
   `download.categories` (Desktop-UI-QA), Aktualisierung von `README.md`/
   `README.de.md`, Bereinigung der TODO-/Doku-Widersprüche. _Benötigt `R1.1`
   (für `R2.1`) bzw. `R1.1` + `R1.3` + `R2.1` (für `R2.2`)._
3. **Phase 3 — CI-, Mirror- & Integrations-Abschluss (`R3.1`–`R3.2`):**
   Grüner `ci.yml`-Durchlauf auf `main` inkl. `export-public-source` (`github/main`
   = `origin/main`) + `publish-ghcr` (schließt `A0.1`), danach autorisierter
   Lauf von `.forgejo/workflows/integration.yml` (schließt `A5.4`). _Benötigt
   Phase 1 + Phase 2._
4. **Phase 4 — Mac-Checkout- & GitHub-Branch-Hygiene (`R4.1`):**
   Lokalen Mac-Checkout auf `origin/main` bringen, verwaiste Worktrees und
   gemergte lokale Branches entfernen, nach Freigabe historische `github`-Branches
   bereinigen (schließt `A0.4`). _Unabhängig startbar._
5. **Phase 5 — Homelab-Rollout (`R5.1` → Verweis auf `A6.1`):**
   Separates Betriebs-Freigabegate; erst nach Phase 3.

---

## Phase 1 — Protokoll-, SAB- & Test-Matrix-Hardening

Ziel: Die bei der kritischen Code-Prüfung auf `origin/main`
gefundenen echten Protokoll-, Queue- und Test-Matrix-Lücken sauber schließen,
bevor das finale `main`-Release auf GitHub und GHCR publiziert wird.

- [x] **R1.1 — Snapshot- & origin-sichere `apikey`-Durchreichung in `<enclosure url>`, `t=details`-Größe/Kategorien & Newznab-XML-Bereinigung.**

  - **Voraussetzung:** keine (sofort startbar).
  - **Owner:** `src/lib/api-key-auth.ts`, `src/lib/indexer-url.ts`,
    `src/lib/newznab-taxonomy.ts`, `src/services/nzb-release.ts`,
    `src/services/newznab-xml.ts`, `src/app/api/newznab/route.ts`,
    `src/services/sab-api.ts`, `src/app/api/newznab/route.test.ts`,
    `src/lib/newznab-taxonomy.test.ts`,
    `src/services/mediathek-rss-pagination.test.ts`,
    `tests/integration/protocol-sab-newznab-runtime.test.ts`,
    `docs/architecture.md`.
  - **Ursprüngliche Befunde:**
    - Ist `PINGUFUNK_API_KEY` konfiguriert, prüft `t=get` in
      `src/app/api/newznab/route.ts:220` zwingend `verifyApiKey(request)`,
      `createFakeNzbDownloadUrl` (`src/services/nzb-release.ts:271-274`) hängt
      aber keinen `apikey` an `<enclosure url>`. Sonarr/Radarr/Prowlarr
      scheitern beim Grab mit
      `<error code="100" description="Incorrect user credentials"/>`.
    - `createLazyEnclosure` (`src/services/newznab-xml.ts:119-128`) cacht die
      URL direkt am `NewznabItem`, das 60 s in `rssPageSnapshots` liegt — ein
      naives Einbacken von `apikey` in `cachedUrl` würde Keys im RAM-Snapshot
      einfrieren oder falsch ausliefern.
    - `buildDetailsRss` (`src/services/newznab-xml.ts:315-348`) liefert hart
      `createLazyEnclosure(release, 0)` ohne `size`-Attribut (Zeile 337) und
      stempelt pauschal HD-Kategorie-IDs (`2000/2040/2080` bzw. `5000/5040/5010`,
      Zeile 318), selbst wenn `release.category` auf `SD`, `UHD` oder reine
      Oberkategorien lautet.
    - `buildCommonAttributes` (`src/services/newznab-xml.ts:173-177`) stempelt
      pauschal `video="h264"` und `audio="aac"` auch auf YouTube-VP9/AV1/Opus-
      oder unbekannte Streams.
    - `getValidationRss` (`src/services/newznab-xml.ts:350-389`) enthält noch
      einen toten `movieOnly`-Zweig und nutzt die externe Platzhalter-URL
      `https://example.invalid/pingufunk-validation.nzb`.
  - **Umsetzung:**
    1. **Auth-Ergebnis & Request-lokaler `apikey`-Kontext (`src/lib/api-key-auth.ts`, `src/lib/indexer-url.ts`, `src/app/api/newznab/route.ts`):**
       - `ApiKeyCheckResult` in `src/lib/api-key-auth.ts` im Erfolgsfall um
         `configured: boolean` und `queryApiKey?: string` erweitern (nur gesetzt,
         wenn ein API-Key konfiguriert ist **und** der Aufrufer sich via
         Query-Parameter `?apikey=...` authentifiziert hat; bei offenem Betrieb
         oder reinem `X-Api-Key`-Header bleibt `queryApiKey` `undefined`).
       - `src/lib/indexer-url.ts` um Request-lokalen `AsyncLocalStorage`-Kontext
         `withIndexerApiKey(apiKey, operation)` und `appendIndexerApiKey(url)`
         erweitern.
       - **Sicherheits-Invariante in `appendIndexerApiKey(url)`:** Den Key
         **ausschließlich** anhängen, wenn (a) `queryApiKey` im aktuellen
         Request-Kontext gesetzt ist und (b) `url` eine eigene Pingufunk-NZB-Route
         adressiert — bei gesetztem `getIndexerBaseUrl()` (`base = new URL(...)`,
         inkl. optionalem Subpath aus `PINGUFUNK_PUBLIC_URL`): `target.origin === base.origin`,
         `target.pathname.startsWith(base.pathname)` und der relative Pfad-Suffix
         (ohne abschließenden `/`) ist `api/newznab`, `api/newznab/api` oder
         `api/newznab/fake_nzb_download`; bei ungesetztem `getIndexerBaseUrl()`
         (direkter Unit-Aufruf) ausschließlich relative Pfade beginnend mit
         `/api/newznab` (`/api/newznab`, `/api/newznab/api`,
         `/api/newznab/fake_nzb_download`). Fremde URLs (insbesondere
         `https://example.invalid/pingufunk-validation.nzb` aus
         `getValidationRss`) dürfen **niemals** einen `apikey` erhalten!
       - In `src/app/api/newznab/route.ts:handleGet` unmittelbar nach
         erfolgreichem `verifyApiKey(request)` sowohl `t=details` (Zeile 242)
         als auch `handleSearch` (Zeile 283) in
         `withIndexerApiKey(auth.queryApiKey, ...)` ausführen. Den Key niemals
         in `rssPageSnapshots`-Keys, Logs, Diagnostics oder Fehlermeldungen
         ablegen.
    2. **Snapshot-sichere Serialisierung (`src/services/newznab-xml.ts`):**
       - `createLazyEnclosure` cacht ausschließlich die apikey-freie Basis-URL
         (`/api/newznab?t=get&id=<token>`). Erst in `serializeRss()` beim Bau
         des `<enclosure url="...">`-Attributs wird
         `appendIndexerApiKey(item.enclosure.url)` angewendet, sodass
         wiederverwendete `rssPageSnapshots`-Einträge pro Request korrekt (mit
         bzw. ohne Query-`apikey`) serialisiert werden.
    3. **Reale Größe & korrekte Kategorien in `t=details` (`src/lib/newznab-taxonomy.ts`, `src/services/nzb-release.ts`, `src/services/newznab-xml.ts`):**
       - `NzbRelease` um optionales `sizeBytes?: number` (positiver Safe-Integer)
         erweitern, in `encodeReleaseToken` als kurzes Feld `sz` codieren und in
         `decodeReleaseToken` strikt validieren (nur positive Safe-Integers
         übernehmen, ungültige Werte verwerfen).
       - Alle 3 Producer-Aufrufe von `createLazyEnclosure` in
         `src/services/newznab-xml.ts` (Zeilen 461, 596, 746) geben `sizeBytes`
         (sofern `> 0`) im `NzbRelease` mit.
       - In `src/lib/newznab-taxonomy.ts` eine kleine Hilfsfunktion
         `categoryIdsFromLabel(category: string): string[]` ergänzen, die
         Kategorie-Labels aus `resolveMediaCategories` (`Movies > SD/HD/UHD`,
         `TV > SD/HD/UHD`, `Movies`, `TV`) sauber auf ihre zugehörigen
         Newznab-IDs abbildet (`2030`/`2040`/`2045` bzw. `5030`/`5040`/`5045`
         plus Parent- und WEB-DL-ID; bei reinem `Movies`/`TV` ohne
         Auflösungs-Suffix nur Parent-ID) und sonstige Standard-Labels gegen
         `NEWZNAB_CATEGORIES` auflöst (z. B. `TV > Documentary` → `5000, 5080`,
         `Movies > Foreign` → `2000, 2010`; unbekannte Labels fallen sicher auf
         die Oberkategorie `["2000"]` bzw. `["5000"]` zurück, ohne fälschlich HD
         aufzudrücken).
       - `buildDetailsRss` (`src/services/newznab-xml.ts:315-348`) nutzt
         `categoryIdsFromLabel(category)`, übergibt `release.sizeBytes ?? 0` an
         `createLazyEnclosure(release, sizeBytes)` und emittiert bei
         `sizeBytes > 0` `<newznab:attr name="size">`. Legacy-Tokens ohne `sz`
         bleiben vollständig kompatibel (`length="0"`).
    4. **Faktenbasierte Codec-Attribute & toter Zweig (`src/services/newznab-xml.ts`, `src/app/api/newznab/route.ts`):**
       - In `buildCommonAttributes` (Zeilen 173–177): `video="h264"` und
         `audio="aac"` nur für Mediathek-/HLS-Quellen (nicht bei YouTube-Items,
         erkennbar über `item.sourceProviderId === "youtube" || item.sourceRef !== undefined`
         gemäß `src/types/index.ts:79-85`) und nur bei belegter Auflösung
         setzen; YouTube-Items erhalten `resolution` ohne falsche
         `h264`/`aac`-Behauptung.
       - In `getValidationRss` (Zeilen 350–389): überholten `movieOnly`-Zweig
         entfernen (bleibt klarer TV-Validation-Pfad `pingufunk-validation-tv`
         für `offset === 0` bei leerem TV-/Mixed-RSS); zusätzlich in
         `src/app/api/newznab/route.ts:546` absichern, dass `t=tvsearch` mit
         reiner Movie-Kategorie (`categoryIds.length > 0 && !scope.hasTv`)
         ehrliches leeres XML statt eines Validation-Items liefert
         (`cat=3000`/`7000` und `t=movie` bleiben ebenfalls ehrlich leer).
    5. **SAB-`addurl`-Kompatibilität & Redaktion (`src/services/sab-api.ts`):**
       - Absichern, dass `resolveInternalAddUrl` (`src/services/sab-api.ts:69-114`)
         eine eigene Pingufunk-Enclosure-URL
         `/api/newznab?t=get&id=<token>&apikey=...` sauber dekodiert (fremde
         Query-Parameter wie `apikey` ignoriert) und `rawUrl` niemals in
         Fehlermeldungen, Logs oder `recordActivity` ausgibt.
  - **Abnahme:** Kausale Tests auf disposable SQLite + PostgreSQL 18 belegen:
    (a) Bei gesetztem `PINGUFUNK_API_KEY` enthält `<enclosure url>` aus
    `tvsearch`, `movie`, `rss` (inkl. `offset > 0`-Snapshot-Hit und
    Subpath-`PINGUFUNK_PUBLIC_URL`, z. B. `https://media.example.invalid/pingufunk`)
    und `t=details` exakt `&apikey=...`, sodass ein direkter Folge-`GET` auf
    `<enclosure url>` `HTTP 200 application/x-nzb` liefert — ohne Secret-Leak
    in Logs oder Activity-Ringpuffer; (b) `getValidationRss` (`example.invalid`)
    und fremde URLs erhalten **niemals** `&apikey=`; (c) bei Authentifizierung
    ausschließlich via `X-Api-Key`-Header oder ohne konfigurierten API-Key
    bleibt `<enclosure url>` frei von `&apikey=`; (d) ein `rssPageSnapshots`-Hit
    nach Wechsel zwischen Query-`apikey` und `X-Api-Key` liefert pro Request die
    passende URL; (e) `t=details&id=<token>` liefert `enclosure.length > 0`,
    `<newznab:attr name="size">` und die zum Kategorie-Label passenden
    Newznab-Kategorie-IDs (inkl. `SD` → `2030`/`5030` und `UHD` → `2045`/`5045`),
    während Legacy-Tokens ohne `sz` stabil
    funktionieren; (f) YouTube-Releases senden kein falsches
    `video="h264"`/`audio="aac"`, `getValidationRss` hat keinen `movieOnly`-Zweig
    mehr und `t=tvsearch&cat=2000` liefert ehrliches leeres XML; (g) `mode=addurl`
    verarbeitet eine Enclosure-URL mit `&apikey=...` fehlerfrei und leakt bei
    ungültiger URL keinen `apikey`. Gates:
    `./scripts/pf test --suite protocol.unit --suite protocol.sqlite --strict`
    und `./scripts/pf test --suite database.postgresql --strict` grün.

- [x] **R1.2 — Vollständige SAB-Queue-Header-Summen bei `limit > 0` & persistentes globales `mode=pause`/`mode=resume` (inkl. Read-Only-Modus).**

  - **Voraussetzung:** keine (sofort parallel zu `R1.1` startbar).
  - **Owner:** `src/services/download.ts`, `src/server/download-worker-state.ts`,
    `src/server/download-manager.ts`, `src/instrumentation.ts`,
    `tests/integration/download-read-runtime.test.ts`,
    `tests/integration/protocol-sab-newznab-runtime.test.ts`,
    `docs/architecture.md`.
  - **Ursprüngliche Befunde:**
    - `getQueue(options)` (`src/services/download.ts:384-458`) summiert `mb`,
      `mbleft`, `speed`, `kbpersec` und `hasActiveTransfer` ausschließlich über
      die zurückgelieferte Seite `downloads`. Bei `mode=queue&limit=10` (oder
      `start > 0` / Kategorie- oder Statusfilter) sind die Top-Level-Summen und
      der `status` (`Idle` statt `Downloading`, wenn der laufende Job außerhalb
      der Seite liegt) unvollständig.
    - Globales `mode=pause` / `mode=resume` (`setQueuePaused` in
      `src/server/download-worker-state.ts:97-99`) liegt ausschließlich im
      Prozess-RAM und geht bei Container-Neustart verloren.
  - **Umsetzung:**
    1. **Vollständige Queue-Aggregation im selben Read-Snapshot (`src/services/download.ts`):**
       - Im ungefilterten Fall (`limit === 0 && start === 0` ohne
         Kategorie-/ID-/Such-/Statusfilter, inkl. `getFullStatus()`) genügt
         weiterhin ein einziger `prisma.download.findMany` für Zeilen und Summen.
       - Im paginierten oder gefilterten Fall innerhalb derselben
         `Serializable`-Transaktion in `readDownloads("queue", options)` einen
         leichtgewichtigen Read über alle aktiven Queue-Zeilen
         (`where: { status: { in: ACTIVE_QUEUE_STATUSES } }`,
         `select: { status: true, totalSize: true, downloadedBytes: true, speed: true }`)
         ausführen, damit zeilenweises Clamping
         (`Math.max(0, totalSize - downloadedBytes)`), reine
         `status === "downloading"`-Speed-Summe und `hasActiveTransfer`
         (`downloading` | `converting`) exakt über die gesamte Queue berechnet
         werden.
    2. **Persistenter globaler Pause-Zustand ohne Schema-Migration (`Config["internal.queue.paused"]`):**
       - Konstante `QUEUE_PAUSED_CONFIG_KEY = "internal.queue.paused"` (durch
         `isHiddenSettingKey` in `src/app/api/settings/route.ts:28` bereits vor
         `/api/settings` verborgen; kein Schema-Change und keine
         Prisma-Migration nötig).
       - `pauseQueueItems(null)` und `resumeQueueItems(null)` persistieren
         `"true"` / `"false"` via `prisma.config.upsert` (unter
         `assertWritesEnabled()`) und aktualisieren `setQueuePaused(...)`
         synchron.
       - **Read-Only- & Boot-Race-Sicherheit:**
         - `readDownloads("queue", options)` bzw. `getQueue()` liest
           `Config["internal.queue.paused"]` direkt rein lesend im selben
           Read-Snapshot (`tx.config.findUnique` bzw. parallel im ungefilterten
           Read; 0 DB-Writes!), sodass `getQueue()` und `getFullStatus()` auch
           unter `PINGUFUNK_WRITES_ENABLED=0` oder `PINGUFUNK_BOOT_QUEUE=0`
           (wenn kein Worker startet!) nach einem Neustart sofort ehrlich
           `paused: true` melden (fehlender Key = `false`).
         - Neue Hilfsfunktion `hydrateQueuePausedFromDb()` in
           `src/server/download-manager.ts` (gesichert gegen wiederholte
           unnötige Reads via `queuePausedHydrated: boolean` in
           `DownloadWorkerState`, zurückgesetzt bei frischem State; auch
           `setQueuePaused(...)` setzt `queuePausedHydrated = true`), aufgerufen
           beim Worker-Boot in `src/instrumentation.ts` **und** am Anfang von
           `startDownloadProcessing()` (vor dem `runtime.queuePaused`-Check in
           Zeile 146) sowie vor dem Auto-Start in `resumeQueueItems(ids)`
           (`src/services/download.ts:658`). Damit startet weder ein Worker-Boot
           noch ein `addToQueue` noch ein Einzel-`resume` nach Neustart einen
           `queued`-Job, solange die Queue global pausiert ist.
  - **Abnahme:** Kausale Tests auf disposable SQLite + PostgreSQL 18 belegen:
    (a) bei 5 aktiven Queue-Jobs (1 `downloading` mit bekannter `speed` und
    `totalSize`, 4 `queued`) liefert `mode=queue&start=2&limit=2` exakt 2
    `slots`, aber Top-Level `mb`, `mbleft`, `speed`, `kbpersec` und
    `status: "Downloading"` über alle 5 Jobs (identisch zu `mode=fullstatus`);
    (b) nach `mode=pause` und simuliertem Prozess-Neustart (`vi.resetModules()`
    und frischer `DownloadWorkerState`) melden `mode=queue` und `mode=fullstatus`
    sowohl mit aktivem Worker als auch unter `PINGUFUNK_WRITES_ENABLED=0` /
    ohne Worker-Boot `paused: true`, und weder `startDownloadProcessing()` noch
    ein Einzel-`resume` startet einen `queued`-Job, bis globales `mode=resume`
    aufgerufen wird; (c) `internal.queue.paused` erscheint nicht in
    `GET /api/settings`; (d) bei `PINGUFUNK_WRITES_ENABLED=0` bleiben Reads
    fehlerfrei und `mode=pause`/`mode=resume` liefern `503`. Gates:
    `./scripts/pf test --suite protocol.sqlite --suite workers.sqlite --strict`
    und `./scripts/pf test --suite database.postgresql --strict` grün.

- [x] **R1.3 — `test-matrix/`-Abdeckung über alle Säulen schließen & HLS-Standard-Quality-Definition real beweisen.**

  - **Voraussetzung:** keine (sofort parallel zu `R1.1`/`R1.2` startbar).
  - **Owner:** `test-matrix/domains/matching-protocol.json`,
    `test-matrix/domains/catalogue-sources.json`,
    `test-matrix/domains/metadata-inventory.json`,
    `test-matrix/runtime-budgets.json` (nur falls gemessene Baselines von
    `unit.all` / `sqlite.all` angepasst werden müssen),
    `scripts/test/verify-matrix-self-check.mjs`,
    `scripts/arr-test-provider.mjs`, `scripts/arr-test-instances.mjs`,
    `scripts/tv-delivery-arr-smoke.mjs`, `scripts/programme-arr-smoke.mjs`,
    `scripts/youtube-arr-smoke.mjs`,
    `tests/integration/protocol-sab-newznab-runtime.test.ts`.
  - **Ursprüngliche Befunde:**
    - `test-matrix/domains/matching-protocol.json` lässt die 3 neuen Tests aus
      `A5.5`–`A5.8` (`src/lib/newznab-taxonomy.test.ts`,
      `src/services/mediathek-rss-pagination.test.ts`,
      `tests/integration/protocol-sab-newznab-runtime.test.ts`) sowie zentrale
      Protokoll-, Matching-, Ruleset- und Download-Module in
      `matching-protocol.paths` aus.
    - Auch `test-matrix/domains/catalogue-sources.json` (Säule 3: fehlende
      Routen/Guards `src/app/api/catalogue/**`, `src/app/api/youtube/**`,
      `src/lib/source-admission.ts`) und
      `test-matrix/domains/metadata-inventory.json` (Säule 1/2: fehlende
      Inventory-/Metadata-Owner `src/app/api/inventory/**`,
      `src/app/api/shows/**`, `src/services/sonarr-metadata.ts`,
      `src/services/arr-import-diagnostics.ts`, `src/lib/arr-base-url.ts`,
      `src/lib/sonarr-settings.ts`, `src/lib/radarr-settings.ts`,
      `src/lib/tvdb-auth.ts`) weisen `--changed`-Lücken auf.
    - Alle 3 Arr-Delivery-Smoke-Skripte setzen in Sonarr `minSize: 0` (weil die
      synthetische 60-s-Schwarzbild-MP4-Testdatei nur ~400 KB groß ist), und in
      `scripts/arr-test-provider.mjs` (für `rendition-quality-arr-smoke.sh`, das
      ohne `minSize: 0` gegen unverändertes Sonarr & Radarr läuft) behalten
      HLS-Mock-Zeilen noch ihre Quell-`size` statt `size = 0`. Damit fehlt ein
      echter End-to-End-Vertragsnachweis, dass Pingufunks HLS-Größenschätzung
      (`estimateReleaseSizeBytes`) bei `size = 0` gegen Sonarrs und Radarrs
      **unveränderte** Default-Quality-Definitions akzeptiert wird.
  - **Umsetzung:**
    1. **`test-matrix/domains/*.json` & Self-Check vervollständigen:**
       - `test-matrix/domains/matching-protocol.json`:
         - `protocol.unit`: um `src/lib/newznab-taxonomy.test.ts` und
           `src/services/mediathek-rss-pagination.test.ts` ergänzen.
         - `protocol.sqlite`: um
           `tests/integration/protocol-sab-newznab-runtime.test.ts` ergänzen.
         - `matching-protocol.paths`: um `src/lib/newznab-taxonomy.ts`,
           `src/lib/languages.ts`, `src/lib/api-key-auth.ts`,
           `src/lib/indexer-url.ts`, `src/lib/download-path-input.ts`,
           `src/lib/download-paths.ts`, `src/lib/download-read.ts`,
           `src/lib/credential-settings.ts`, `src/lib/language-policy.ts`,
           `src/lib/rendition-selector.ts`, `src/lib/serial-enqueue.ts`,
           `src/lib/verified-duration.ts`, `src/services/release-title.ts`,
           `src/services/mediathek*`, `src/services/category.ts`,
           `src/services/content-search.ts`, `src/services/enqueue-intent.ts`,
           `src/services/language-editions.ts`, `src/services/movie-search-*`,
           `src/services/tv-search-*`, `src/services/rendition-quality.ts`,
           `src/services/ruleset*`, `src/services/source-enqueue.ts`,
           `src/services/ui-nzb.ts`, `src/app/api/route.ts` und
           `src/app/api/rulesets/**` ergänzen.
       - `test-matrix/domains/catalogue-sources.json` (`catalogue-sources.paths`):
         um `src/app/api/catalogue/**`, `src/app/api/youtube/**` und
         `src/lib/source-admission.ts` ergänzen.
       - `test-matrix/domains/metadata-inventory.json` (`metadata-inventory.sources`):
         um `src/app/api/inventory/**`, `src/app/api/shows/**`,
         `src/services/sonarr-metadata.ts`,
         `src/services/arr-import-diagnostics.ts`, `src/lib/arr-base-url.ts`,
         `src/lib/sonarr-settings.ts`, `src/lib/radarr-settings.ts` und
         `src/lib/tvdb-auth.ts` ergänzen.
       - In `scripts/test/verify-matrix-self-check.mjs` Pfad-Routing-Assertions
         für alle 3 erweiterten Domänen ergänzen (`src/lib/api-key-auth.ts`,
         `src/lib/newznab-taxonomy.ts`, `src/services/mediathek.ts`,
         `src/app/api/route.ts`, `src/app/api/youtube/catalogue/route.ts`,
         `src/lib/source-admission.ts`, `src/app/api/inventory/route.ts`).
       - Prüfen, ob `unit.all` und `sqlite.all` innerhalb ihrer bestehenden
         Budgets in `test-matrix/runtime-budgets.json` bleiben (nur bei Bedarf
         gemessen nachjustieren).
    2. **HLS-Standard-Quality-Definition-Vertrag gegen reales Sonarr & Radarr beweisen:**
       - In `scripts/tv-delivery-arr-smoke.mjs`,
         `scripts/programme-arr-smoke.mjs` und `scripts/youtube-arr-smoke.mjs`
         (dem Sonarr-/Radarr-Smoke-Test für Pingufunks eigenes YouTube-Modul)
         per knappem Englisch-Kommentar direkt über dem `minSize: 0`-Update
         dokumentieren, dass dies ausschließlich der ~400-KB-60-s-Schwarzbild-MP4-
         Testdatei geschuldet ist (nicht `0`-Byte-HLS-Releases).
       - In `scripts/arr-test-provider.mjs` für die HLS-Varianten
         `renditionQuality === "720p"` und `"ard-1080p"` (600 s Laufzeit)
         explizit `row.size = 0` setzen (exakt wie reale ARD/ARTE-HLS-Zeilen in
         der Filmliste), und in `scripts/arr-test-instances.mjs:movieSearch`
         sowohl im Sonarr-Block (`1022–1038`) als auch im Radarr-Block
         (`1131–1158`) für `["720p", "ard-1080p"]` bei `!manifest.runtimeConflict`
         prüfen, dass reales unverändertes Sonarr & Radarr (ohne `minSize: 0`)
         `release.size > 0` empfangen und `release.rejections` keine
         Größen-Ablehnung (`/size|too small|too large|minimum|maximum/i`)
         enthält.
       - Zusätzlich in `tests/integration/protocol-sab-newznab-runtime.test.ts`
         (SQLite + PostgreSQL 18) einen Vertrags-Test für eine 10-min- und
         45-min-HLS-Episode mit `size = 0` über `/api/newznab` ergänzen, der
         `<enclosure length>` und `<newznab:attr name="size">` gegen die realen
         Sonarr-/Radarr-Standard-Bandbreitengrenzen für `WEBDL-1080p`,
         `WEBDL-720p` und `WEBDL-480p` absichert.
  - **Abnahme:** (a) `node scripts/test/verify-matrix-self-check.mjs` grün und
    belegt, dass Änderungen an `src/lib/api-key-auth.ts`,
    `src/lib/newznab-taxonomy.ts`, `src/services/mediathek.ts` und
    `src/app/api/route.ts` automatisch `protocol.unit` + `protocol.sqlite`,
    Änderungen an `src/app/api/youtube/catalogue/route.ts` und
    `src/lib/source-admission.ts` automatisch `sources.unit` +
    `catalogue.sqlite` sowie Änderungen an `src/app/api/inventory/route.ts`
    automatisch `metadata.unit` + `inventory.sqlite` selektieren;
    (b) `./scripts/pf test --suite protocol.unit --suite protocol.sqlite --strict`
    und `./scripts/pf test --tier fast --tier contract --strict` führen alle 3
    neuen Testdateien grün aus; (c) `./scripts/pf test --suite database.postgresql --strict`
    grün inkl. HLS-Size-Vertragstest; (d) `rendition-quality-arr-smoke.sh` (in
    `R3.2`) bestätigt `row.size = 0`-HLS-Releases real gegen unverändertes
    Sonarr & Radarr.

---

## Phase 2 — Settings-UI, READMEs & TODO-/Doku-Konsistenz

Ziel: Die neuen Protokoll-Optionen aus `A5.6`/`A5.8` ehrlich in `/settings` und
beiden READMEs sichtbar machen und den TODO-/Doku-Widerspruch bereinigen.

- [x] **R2.1 — `/settings`-UI um schreibgeschützte `PINGUFUNK_API_KEY`-Statuskarte & validiertes `download.categories`-Eingabefeld erweitern.**

  - **Voraussetzung:** `R1.1`.
  - **Owner:** `src/app/api/settings/route.ts`,
    `src/contexts/settings-context.tsx`, `src/app/settings/page.tsx`,
    `src/app/settings/api-keys-card.tsx`,
    `src/app/settings/general-settings-cards.tsx`,
    `tests/integration/settings-runtime.test.ts`, `docs/architecture.md`.
  - **Umsetzung:**
    1. **Serverseitiger Status-Header & Kontext (`src/app/api/settings/route.ts`, `src/contexts/settings-context.tsx`, `src/app/settings/page.tsx`):**
       - In `src/app/api/settings/route.ts` den bereits berechneten
         `credentialPresence("api.pingufunk.key")`-Status
         (`"present" | "missing" | "invalid"`) über den Response-Header
         `X-Pingufunk-Api-Key-Status` sowohl beim Bulk-`GET /api/settings` als
         auch beim Einzel-`GET /api/settings?key=api.pingufunk.key` ausliefern
         (analog `X-Pingufunk-Arr-Credentials`, niemals das Secret selbst!).
       - In `src/contexts/settings-context.tsx`:
         - `interface Settings` um `"download.categories": string;` ergänzen.
         - `SettingsContextType` um
           `pingufunkApiKeyStatus: "present" | "missing" | "invalid" | "unknown"`
           ergänzen und aus `X-Pingufunk-Api-Key-Status` parsen.
       - In `src/app/settings/page.tsx`: `pingufunkApiKeyStatus` aus
         `useSettings()` an `<ApiKeysCards settings={settings} pingufunkApiKeyStatus={pingufunkApiKeyStatus} />`
         durchreichen.
    2. **Schreibgeschützte API-Key-Statuskarte (`src/app/settings/api-keys-card.tsx`):**
       - Analog zu TVDB/TMDB/SRG-SSR (strikt serverseitiges Secret-Modell,
         **kein** Passwort-Eingabefeld im Browser!) eine neue Karte
         **„Pingufunk API-Key (optional)“** ergänzen: erklärt serverseitige
         Konfiguration über `PINGUFUNK_API_KEY_FILE` (oder `PINGUFUNK_API_KEY`)
         für Newznab und SABnzbd und zeigt ein eindeutiges Status-Badge:
         `Konfiguriert` (`present`) / `Offen (nicht konfiguriert)` (`missing`) /
         `Fehlkonfiguriert` (`invalid`, mit klarem Fehlerhinweis auf die
         Secret-Datei/Env) / `Unbekannt` (`unknown`).
    3. **Editierbare benutzerdefinierte SAB-Kategorien (`src/app/settings/general-settings-cards.tsx`):**
       - In der Karte _Allgemeine Einstellungen_ ein Eingabefeld
         **„Zusätzliche SABnzbd-Kategorien (optional)“** für
         `download.categories` ergänzen (kommagetrennt, z. B.
         `tv-mediathek, dokus`, Hinweis auf Standardkategorien `sonarr`, `tv`,
         `radarr`, `movies`).
       - Inline-Validierung analog `ToleranceSettingsCard`
         (`src/app/settings/matching-settings-cards.tsx:83,131-144`):
         `const categoriesFormError = form.formError(["download.categories"])`
         auswerten, bei ungültiger Eingabe eine klare deutsche Fehlermeldung
         (`<p role="alert" className="text-sm text-destructive">`) anzeigen
         (erlaubte Zeichen, kein `..`/`/`, maximal 32 Kategorien), den
         _Speichern_-Button via `disabled={categoriesFormError}` schützen und
         `"download.categories"` in das bestehende `handleSave`-Array
         (`download.path`, `download.quality`, `download.convertToMkv`,
         `download.parallel.mp4`, `download.parallel.hls`,
         `download.parallel.youtube`, `download.categories`) aufnehmen.
  - **Abnahme:** (a) `tests/integration/settings-runtime.test.ts` (SQLite +
    PostgreSQL 18) prüft Speichern/Validieren von `download.categories` inkl.
    Ablehnung von Path-Traversal und `>32` Einträgen sowie
    `X-Pingufunk-Api-Key-Status` (`missing` / `present` / `invalid`) auf
    Einzel- und Bulk-`GET` ohne Secret-Leak; (b) `./scripts/pf check`,
    `./scripts/pf test --suite protocol.sqlite --strict`,
    `./scripts/pf test --suite database.postgresql --strict` und
    `./scripts/pf build` grün; (c) Desktop-only Visual QA
    (`pingufunk-visual-qa`) gegen den tatsächlich ausgelieferten Dev-/Test-Build
    auf `/settings`: Mausklicks + Texteingabe für `download.categories`
    (gültiger Save + Reload-Readback + ungültiger Fehlerzustand inkl.
    deaktiviertem Save-Button), Sichtprüfung der `PINGUFUNK_API_KEY`-Statuskarte
    im Tab _API-Keys_, Matched-Screenshots, 0 Konsolen- und 0 Netzwerkfehler.

- [x] **R2.2 — `README.md`, `README.de.md`, `AGENTS.md` und TODO-Dokumente konsolidieren.**

  - **Voraussetzung:** `R1.1`, `R1.3`, `R2.1`.
  - **Owner:** `README.md`, `README.de.md`, `AGENTS.md`,
    `docs/agent-workflow.md`, `todo/architecture-overhaul.md`,
    `todo/platform-modernization.md` (entfernen),
    `scripts/test/verify-matrix-self-check.mjs`.
  - **Ursprüngliche Befunde:**
    - `README.md` & `README.de.md` dokumentieren `PINGUFUNK_API_KEY_FILE` /
      `PINGUFUNK_API_KEY` noch nicht in der Env-Tabelle, nennen beim Arr-Setup
      (Zeile 79) pauschal _„any non-empty API key value“_ / _„beliebiger
      nicht-leerer API-Key“_ ohne Hinweis auf den optionalen Schutz und führen
      die neuen Endpunkte (`t=get`, `t=details`,
      `mode=fullstatus|get_cats|pause|resume|addurl`) noch nicht in der
      API-Übersicht (Zeilen 84–89) auf.
    - `todo/platform-modernization.md` ist komplett `[x]` erledigt, liegt aber
      noch neben `todo/architecture-overhaul.md`, während `AGENTS.md:12` noch
      _„sole executable phased contract“_ schreibt (`AGENTS.md:159` und
      `docs/agent-workflow.md:22` nennen noch `todo/platform-modernization.md`).
    - In `todo/architecture-overhaul.md` enthält `A0.4` zwei sachliche
      Ungenauigkeiten (`dev-02` statt `dev-01` in Zeile 242/243 sowie
      `/Users/daniel/projects/rundfunkarr/.codex/worktrees/*` statt
      `/Users/daniel/.codex/worktrees/*` in Zeile 251), und `A0.1` nennt noch
      den historischen `57e583c`-Lauf `#43`.
  - **Umsetzung:**
    1. `README.md` (EN) und `README.de.md` (DE) synchron aktualisieren:
       - Env-Tabelle um `PINGUFUNK_API_KEY_FILE` (bzw. `PINGUFUNK_API_KEY`)
         ergänzen.
       - Sonarr-/Radarr-/Prowlarr-Setup (Zeile 79–80) präzisieren: ohne
         konfigurierten API-Key genügt ein beliebiger nicht-leerer Wert; bei
         gesetztem `PINGUFUNK_API_KEY_FILE` / `PINGUFUNK_API_KEY` muss derselbe
         Key sowohl im Newznab-Indexer als auch im SABnzbd-Client hinterlegt
         werden.
       - Funktions-Bullet (`README.md:31` / `README.de.md:31`) und
         API-Übersicht (Zeilen 84–89) um `t=get`, `t=details` sowie
         `mode=fullstatus|get_cats|pause|resume|addurl` (und `X-Api-Key`-Support)
         erweitern.
    2. Das vollständig abgehakte `todo/platform-modernization.md` entfernen
       (vollständig in Git-Historie erhalten);
       `scripts/test/verify-matrix-self-check.mjs:35` auf
       `todo/architecture-overhaul.md` und `todo/release-hardening.md`
       umstellen; `AGENTS.md` (Zeilen 12 & 159) und `docs/agent-workflow.md`
       (Zeilen 20–22) widerspruchsfrei auf `todo/architecture-overhaul.md` und
       `todo/release-hardening.md` ausrichten.
    3. In `todo/architecture-overhaul.md` in `A0.4` `dev-02` → `dev-01` und den
       Worktree-Pfad auf `/Users/daniel/.codex/worktrees/*` korrigieren sowie in
       `A0.1` den aktuellen Zwischenstand faktisch nachführen.
  - **Abnahme:** Keine toten Markdown-Links in `AGENTS.md`, `README.md`,
    `README.de.md`, `docs/`, `todo/` und `.agents/skills/**`;
    `todo/platform-modernization.md` ist entfernt;
    `node scripts/test/verify-matrix-self-check.mjs` und `./scripts/pf check`
    sind grün.

---

## Phase 3 — CI-, Mirror- & Integrations-Abschluss auf `main`

Ziel: Den gesamten neuen `main`-Stand (Architektur-Umbau,
Plattform-Modernisierung und Release-Hardening) durch alle Forgejo-CI- und
Extended-Integration-Gates bringen, `github/main` + GHCR synchronisieren und
`A0.1` sowie `A5.4` sauber abschließen.

- [x] **R3.1 — Forgejo-CI (`ci.yml`) auf `main` vollständig grün durchlaufen lassen & `A0.1` abschließen.**

  - **Abschluss (`dad04d0`):** Forgejo-CI-Lauf `#98` auf `dad04d03eef070759cda949d98a80441396cb7a5`
    vollständig grün (`scope` 4 s, `checks` 52 s, `postgresql-integration`
    1m30s, `container-and-release` 2m27s inkl. `export-public-source` &
    GHCR-Publish); `origin/main` = `github/main` (`0 0`), `A0.1` auf `[x]`.

  - **Voraussetzung:** Phase 1 + Phase 2 (`R1.1`–`R2.2`) auf `origin/main`
    gepusht.
  - **Owner:** `.forgejo/workflows/ci.yml`, `scripts/ci-export-github.sh`,
    `scripts/ci-publish-ghcr.sh`, `todo/architecture-overhaul.md` (`A0.1`).
  - **Zwischenstand (`72b5550`):** `.forgejo/workflows/ci.yml` ist bereits auf
    `72b5550` grün durchgelaufen und hat `github/main` auf `72b5550`
    (`origin/main` = `github/main`, `0 0`) gespiegelt. `R3.1` verifiziert den
    abschließenden grünen Durchlauf **nach** den Phase-1/2-Commits und schließt
    `A0.1` formal ab.
  - **Umsetzung:**
    1. Den Forgejo-CI-Lauf von `.forgejo/workflows/ci.yml` für den finalen
       `origin/main`-HEAD nach Phase 1 + Phase 2 vollständig beobachten
       (autorisierter Read-Only-Check über Forgejo-UI oder
       `forgejo-temporary-token` mit verifiziertem Token-Cleanup): alle 5 Jobs
       (`checks`, `postgresql-integration`, `container`, `export-public-source`,
       `publish-ghcr`) müssen grün abschließen.
    2. Bei eventuellen CI-Fehlern (z. B. Container-Packaging von Prisma 7 /
       `better-sqlite3` oder Smoke-Timings) Ursache kausal beheben, erneut auf
       `origin/main` pushen und grün verifizieren.
    3. Nach erfolgreichem `export-public-source` prüfen, dass
       `git fetch origin && git fetch github && git rev-list --left-right --count origin/main...github/main`
       exakt `0 0` liefert und das getestete Image auf GHCR publiziert ist.
    4. `A0.1` in `todo/architecture-overhaul.md` mit faktischer Abschlussnotiz
       (Commit-SHA & CI-Laufnummer) auf `[x]` setzen.
  - **Abnahme:** Alle 5 Jobs in `.forgejo/workflows/ci.yml` sind auf dem
    aktuellen `main`-Commit grün, `origin/main` = `github/main` (`0 0`),
    GHCR-Publish ist erfolgreich und `A0.1` steht auf `[x]`.

- [x] **R3.2 — Erweiterten Integrations-Workflow (`.forgejo/workflows/integration.yml`) nach Freigabe ausführen & `A5.4` abschließen.**

  - **Abschluss (`dad04d0`):** Paralleler Extended-Integration-Lauf `#99`
    (`run_id: 34212`, `workflow_dispatch`) auf `dad04d03eef070759cda949d98a80441396cb7a5`
    vollständig grün in 3m52s (`232 s`) inkl. ARTE-Per-Slot-Player-v2-Fix
    (`5a6e614`), fail-closed Runtime-Conflict (`f51ef85`) und `row.size = 0`-HLS-Beweis
    gegen unverändertes Sonarr & Radarr; `A5.4` auf `[x]`.

  - **Voraussetzung:** `R3.1` **plus ausdrückliche Nutzerfreigabe für
    `workflow_dispatch`** von `.forgejo/workflows/integration.yml`.
  - **Owner:** `.forgejo/workflows/integration.yml`,
    `todo/architecture-overhaul.md` (`A5.4`).
  - **Explizites Freigabegate:** `.forgejo/workflows/integration.yml` erst nach
    ausdrücklicher Freigabe auf dem grünen `main`-Commit dispatchen (über
    Forgejo-UI oder `forgejo-temporary-token` mit verifiziertem Token-Cleanup).
  - **Umsetzung:**
    1. Kompletten Lauf von `.forgejo/workflows/integration.yml` gegen das
       aktuelle `HEAD`-Image verifizieren (Nutzerentscheidung 2026-12-05:
       historische Node-24-Rollback-Image-Builds `3e13fd73`/`c2ae58d8`/
       `e2e53b00`/`bfa93e21` entfernt): `media-container-smoke.sh`,
       `tv-delivery-arr-smoke.mjs` (`republished` und Cold-Search, jeweils
       `direct` + `forwarded`), `rendition-quality-arr-smoke.sh` (inkl.
       `row.size = 0`-HLS-Beweis aus `R1.3` gegen unverändertes Sonarr &
       Radarr), Runtime-Tooling-Prüfung, TLS-PostgreSQL-18-Migration
       (`postgresql-container-smoke.sh`, `bootstrap` + `current`) und
       `sqlite-container-smoke.sh`.
    2. Bei etwaigen Regressionen im Rollback-, Migrations- oder Arr-Pfad kausal
       fixen und `R3.1` + `R3.2` erneut grün durchlaufen lassen.
    3. `A5.4` in `todo/architecture-overhaul.md` mit faktischer Abschlussnotiz
       (Commit-SHA, `ci.yml`- und `integration.yml`-Laufnummer) auf `[x]`
       setzen.
  - **Abnahme:** `.forgejo/workflows/integration.yml` ist auf demselben grünen
    `main`-Commit vollständig grün; `A5.4` steht auf `[x]`.

---

## Phase 4 — Lokale Mac- & GitHub-Branch-Hygiene

Ziel: Den lokalen Mac-Checkout aus seinem historischen Branch-Stand (7
bestehende `.codex/worktrees/*` + 1 prunbarer Eintrag unter `/private/tmp/...`,
~92 lokale Branches) sauber auf `origin/main` überführen und nach ausdrücklicher
Freigabe die ~85 Alt-Branches auf `github` aufräumen.

- [x] **R4.1 — Mac-Checkout (`/Users/daniel/projects/pingufunk`, ehem. `rundfunkarr`) auf `origin/main` synchronisieren, Worktrees/Branches bereinigen & `A0.4` abschließen.**

  - **Abschluss (2026-12-06):** Auf `origin` und `github` (`superions/pingufunk`)
    existiert jeweils nur noch `main`; veraltete lokale Remote-Tracking-Refs
    wurden via `git fetch --prune` entfernt. Im Mac-Checkout wurden nach
    vollständiger Audit-Prüfung (0 Stashes, alle 7 `.codex/worktrees/*` ohne
    ungesicherte Änderungen) der prunbare `/private/tmp/...`-Eintrag und alle 7
    verwaisten `.codex/worktrees/*/rundfunkarr`-Worktrees entfernt, der
    Checkout per Fast-Forward auf `origin/main` synchronisiert, das
    Verzeichnis in `/Users/daniel/projects/pingufunk` umbenannt und alle 81
    vollständig in `origin/main` enthaltenen lokalen Branches sicher per
    `git branch -d` gelöscht. Auch die 10 zuletzt noch bewahrten historischen
    lokalen `codex/*`-Branches (Sep–Nov 2026) wurden nach Nutzerfreigabe
    gelöscht, sodass lokal ausschließlich `main` existiert. `A0.4` in
    `todo/architecture-overhaul.md` steht auf `[x]`.

  - **Voraussetzung:** lokal jederzeit startbar (für Schritt 4 explizites
    Remote-Lösch-Freigabegate).
  - **Owner:** lokales Mac-Repository `/Users/daniel/projects/pingufunk`
    (ehem. `/Users/daniel/projects/rundfunkarr`),
    Worktrees unter `/Users/daniel/.codex/worktrees/*/rundfunkarr`, Remote
    `github` (`superions/pingufunk`), `todo/architecture-overhaul.md` (`A0.4`).
  - **Umsetzung:**
    1. Vollständige Bestandsaufnahme via `git worktree list --porcelain`,
       `git status` und `git log origin/main..HEAD` je Worktree und Branch
       erstellen. Nichts Ungesichertes verwerfen.
    2. Nach Verifikation, dass alle Inhalte des lokalen Branch-Standes (inkl.
       `todo/platform-modernization.md` und lokal geänderter Dateien)
       vollständig in `origin/main` abgedeckt sind, im Mac-Checkout auf `main`
       wechseln und `git pull --ff-only origin main` ausführen;
       `git worktree prune` laufen lassen (entfernt den verwaisten
       `/private/tmp/...`-Eintrag) und alle vollständig gemergten Worktrees
       unter `/Users/daniel/.codex/worktrees/*/rundfunkarr` per
       `git worktree remove` entfernen.
    3. Alle vollständig in `origin/main` enthaltenen lokalen Branches
       (`git branch --merged origin/main`, außer `main`) per `git branch -d`
       (niemals blind `-D`) löschen; nicht-gemergte Branches dem Nutzer
       gesondert zur Entscheidung melden.
    4. **Explizites Freigabegate (GitHub-Remote-Branches):** Liste der
       vollständig gemergten historischen `github/codex/*`- &
       `github/seofood/*`-Branches auf `superions/pingufunk` vorlegen und erst
       nach ausdrücklicher Nutzerfreigabe entfernen.
    5. Nach Erfüllung von (1)–(4) `A0.4` in `todo/architecture-overhaul.md` auf
       `[x]` setzen.
  - **Abnahme:** `git worktree list` auf dem Mac zeigt ausschließlich
    `/Users/daniel/projects/pingufunk` (ehem. `rundfunkarr`) auf `main`
    (`origin/main` = `main`), `git branch` enthält nur `main` (und ggf.
    bewusst gemeldete ungemergte Branches), kein ungemergter Commit ging
    verloren, und `A0.4` steht auf `[x]`.

---

## Phase 5 — Separater Homelab- & Betriebs-Abschluss (nur nach eigener Freigabe)

- [x] **R5.1 — Kontrollierten Homelab-Rollout & historische Live-Einzelfälle gemäß `A6.1` durchführen.**

  - **Abschluss (2026-12-06):** Homelab-Rollout gemäß Nutzerbestätigung
    abgeschlossen; `A6.1` in `todo/architecture-overhaul.md` steht auf `[x]`.
  - **Voraussetzung:** `R3.1` + `R3.2` grün (`A0.1` & `A5.4` `[x]`) **plus
    ausdrückliche separate Betriebs-Freigabe je Schritt**.
  - **Owner:** Homelab-Deployment (Portainer / Swarm), Sonarr, Radarr, Prowlarr,
    [`todo/architecture-overhaul.md`](architecture-overhaul.md) (`A6.1`).
  - **Vertrag:** Keine zweite konkurrierende Ops-Checkliste — alle konkreten
    Betriebsschritte (Portainer GHCR-`denied`, Worker-Drain, DB-Backup,
    One-Shot-`migrator` für Prisma 7 + alle neuen Migrationen, kontrollierter
    Start & Live-Verifikation sowie die 4 historischen Medien-/Prowlarr-Fälle)
    werden strikt entlang `A6.1` in `todo/architecture-overhaul.md` ausgeführt
    und dort abgenommen.
  - **Abnahme:** `A6.1` in `todo/architecture-overhaul.md` ist nach
    ausdrücklicher Freigabe vollständig verifiziert und auf `[x]` gesetzt.

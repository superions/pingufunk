# Erweiterungs-Handbuch (6 Rezepte)

Diese Schritt-für-Schritt-Rezepte zeigen, wie Pingufunk entlang der
4-Säulen-Architektur und der deklarativen Registries erweitert wird, ohne
Architekturgrenzen oder Drift-Guards zu verletzen.

---

## Rezept 1: Neues Sendermodul hinzufügen

Dank des deklarativen `SourceModule`-Modells bleibt die Erweiterung sauber
gekapselt — `/api/providers` und UI-Anzeigenamen werden automatisch aus der
Registry gespeist.

1. **Modul-ID registrieren:** Neue ID zu `SOURCE_MODULE_IDS` und
   `SOURCE_MODULE_DISPLAY_NAMES` in `src/sources/types.ts` ergänzen (strikt
   client-sicher, keine Node-Imports). Jeder neue Unterordner unter
   `src/sources/*/` wird von `scripts/tooling/verify-architecture-boundaries.mjs`
   (`buildPrivateSourceModuleRegex`) automatisch dynamisch gegen Direktimporte
   außerhalb von `src/sources/**` gekapselt.
2. **Modulordner anlegen:** `src/sources/<id>/index.ts` implementiert
   `SourceModule` (`src/sources/types.ts`):
   - Pflichtfelder: `id`, `displayName`, `name`, `description`,
     `enrichmentProfile` (`timeoutMs`, `maxConcurrency`, `fallbackToGeneric`,
     `warmupLane`), `matches(item)`, `enrich(item, ctx)`.
   - Optionale Felder: `supportsStreaming`, `enabledSettingKey`,
     `providerCard` (`id`, `name`, `country`, `order?`, `capabilities`),
     `canaryChannels`, `enrichRenditions`, `resolveStream`, `isEnabled`,
     `getStatus`.
   - `enrich()` liefert `SourceFacts` (inkl. optionalem `verifiedProviderItemId`,
     `audioTracks`, `subtitleTracks`, `availableUntil`).
   - Gemeinsamen HLS-Parser (`src/lib/hls-manifest.ts`) und `fetchWithRetry`
     wiederverwenden; niemals direkt aus `src/server/` importieren.
3. **In `src/sources/modules.ts` eintragen:** Modul zur zentralen Liste
   hinzufügen (vor `genericSource`, das stets als letzter Fallback dient).
   Falls der Sender vom manuellen Canary abgedeckt werden soll, zusätzlich
   `src/sources/canary.ts` und `scripts/tooling/canary-sources.mjs` ergänzen.
4. **Tests & Matrix ergänzen:** Unit-Test `src/sources/<id>/<id>.test.ts` mit
   synthetischen Fixtures anlegen, in `test-matrix/domains/catalogue-sources.json`
   (`sources.unit`) eintragen und mit
   `./scripts/pf check && ./scripts/pf test --suite sources.unit --strict`
   prüfen.

---

## Rezept 2: Dual-Backend-Datenbank-Migration (SQLite & PostgreSQL 18)

SQLite und PostgreSQL 18 besitzen getrennte, streng append-only
Migrationsketten. Historische SQLite-SQL wird niemals umgeschrieben oder gegen
PostgreSQL ausgeführt.

1. **Beide Schemas synchron erweitern:**
   - PostgreSQL: `prisma/schema.prisma`
   - SQLite: `prisma/legacy/sqlite/schema.prisma`
   - Neue Cache-/Snapshot-Tabellen mit natürlichen Primärschlüsseln (keine
     unnötigen Autoincrement-Sequenzen) entwerfen.
2. **Append-only SQL-Migrationen für beide Provider anlegen:**
   - `prisma/migrations/<YYYYMMDDHHMMSS>_<name>/migration.sql` (PostgreSQL-SQL)
   - `prisma/legacy/sqlite/migrations/<YYYYMMDDHHMMSS>_<name>/migration.sql` (SQLite-SQL)
   - Bestehende Migrationsdateien niemals verändern (Checksum-Prüfung!).
3. **Prisma-7-Clients & DMMF-Snapshots neu generieren:**
   ```bash
   ./scripts/pf db:generate
   ```
4. **Parität & beide Backends testen:**
   - `src/lib/db-schema.test.ts` (und bei neuen operativen Modellen die
     Import-/Verify-Skripte unter `scripts/postgresql-*.mjs`) prüfen.
   - `./scripts/pf check`
   - `./scripts/pf test --tier fast --tier contract --strict`
   - `./scripts/pf test --suite database.postgresql --strict` (Dev-Host/CI)

---

## Rezept 3: Neues Produkt-Setting hinzufügen

Alle nicht-geheimen Einstellungen haben genau eine Wahrheitsquelle in
`src/lib/settings-schema.ts`.

1. **Definition in `SETTING_DEFINITIONS` (`src/lib/settings-schema.ts`) ergänzen:**
   - Typ (`boolean`, `integer`, `decimal`, `enum`, `path`, `arr-url`, …),
     `defaultValue`, Grenzen (`min`/`max`/`choices`) und ggf. `unit` definieren.
   - Dadurch ist der Key sofort in `WritableSettingKey`, `getSetting<K>`,
     `getBooleanSetting`, `getNumberSetting`, `getEnumSetting` sowie im
     JSON-Backup (`src/lib/config-backup.ts`) typsicher verdrahtet.
2. **Cache-Invalidierung prüfen (`src/app/api/settings/route.ts`):**
   - Falls ein Subsystem Werte im Speicher cacht, den Key in
     `invalidateSettingConsumers` (`src/app/api/settings/route.ts`) gezielt
     verdrahten.
3. **UI-Anbindung (`src/app/settings/`):**
   - Bestehende `useSettingsForm`-Validierung (`normalizeSetting` +
     `aria-invalid` + `role="alert"`) nutzen; neue Karten modular ≤ 320 LOC
     halten.
4. **Dokumentation nachführen (vom Drift-Guard `docs.guard` erzwungen):**
   - Den neuen Key in `docs/operations/configuration.md` dokumentieren.
   - Mit `./scripts/pf check && ./scripts/pf test --suite ui.unit --strict`
     verifizieren (bei sichtbaren UI-Änderungen zusätzlich Desktop-Visual-QA).

---

## Rezept 4: Neuen Download-Transport ergänzen

Protokoll-Transporte werden zentral über `DOWNLOAD_TRANSPORT_META`
(`src/lib/settings-schema.ts`) und `TRANSPORT_REGISTRY`
(`src/transports/dispatch.ts`) komponiert.

1. **Transport-Familie, Schema & Parallelitäts-Setting anlegen:**
   - `JobTransport` und `SourceDownloadReference` in `src/types/provider.ts` erweitern.
   - `jobSpecSchema` (`transport` und ggf. transport-spezifisches Referenzfeld) in
     `src/lib/job-spec.ts` ergänzen.
   - Parallelitäts-Key (`download.parallel.<id>`) in `SETTING_DEFINITIONS`,
     `DOWNLOAD_WORKER_SETTINGS` und `DOWNLOAD_TRANSPORT_META` (`src/lib/settings-schema.ts`)
     ergänzen — die Settings-UI rendert das Feld automatisch — und in
     `docs/operations/configuration.md` dokumentieren (`docs.guard`).
2. **Adapter unter `src/transports/<id>.ts` implementieren:**
   - Implementiert `SourceDownloadAdapter`: akzeptiert `context.signal`,
     schreibt ausschließlich in `context.stagingDirectory`, respektiert
     `TokenBucketPacer` und erzwingt SSRF-Schutz (`assertSafePublicDownloadTarget`
     vor und nach jeder Zielauflösung).
3. **In `TRANSPORT_ADAPTERS` (`src/transports/dispatch.ts`) registrieren:**
   - `adapter`, `supportsCatalogueMetadata` und `supportsProgrammeRevalidation`
     deklarieren; `downloadSource()` um das Routing erweitern.
4. **Tests ergänzen:**
   - Unit-Tests in `src/transports/dispatch.test.ts` (plus eigener Adapter-Test)
     und Integrationstest in `tests/integration/source-workers-runtime.test.ts`.

---

## Rezept 5: Neue Test-Suite in `test-matrix/` registrieren

1. **Testdatei am richtigen Ort anlegen:**
   - Reine Logik-/API-Unit-Tests: `src/**/*.test.ts` (werden automatisch nach
     `unit-shared` oder bei `vi.mock`/`stubEnv` nach `unit-isolated`
     partitioniert).
   - React-/Hook-/DOM-Tests: `src/**/*.test.tsx` (laufen automatisch im
     `happy-dom`-Projekt `unit-ui` — niemals im `node`-Projekt).
   - Dual-Backend-/SQLite-Integration: `tests/integration/*.test.ts`.
2. **Domäne & Matrix pflegen:**
   - Neue `.test.ts`-Dateien in der passenden Domänen-Suite unter
     `test-matrix/domains/<domäne>.json` ergänzen (`ui.unit` selektiert alle
     `src/**/*.test.tsx` automatisch über `--project unit-ui`).
   - Falls eine neue Suite entsteht: eindeutige `id`, `tier`, `owner_domain`,
     `blocking_mode`, bei `tier_default: false` eine `replacement_notes` mit
     `"--tier"` sowie einen Eintrag in `test-matrix/runtime-budgets.json`
     anlegen.
   - Neue Test-Qualitäts-Domänen ggf. in `scripts/test/audit-test-quality.mjs`
     und `test-matrix/test-quality-budgets.json` (alle Budgets `0`) ergänzen.
3. **Selbsttest ausführen:**
   ```bash
   ./scripts/pf test --suite matrix.self-check --suite test.quality-ratchet --strict
   ```

---

## Rezept 6: Neue interne Web-UI-API-Route & Frontend-Anbindung

1. **Route mit `withApiHandler` (`src/lib/api-handler.ts`) anlegen:**
   - Alle internen Web-UI-Routen unter `src/app/api/<pfad>/route.ts` nutzen
     `withApiHandler({ scope, csrf, requireWrites, querySchema, bodySchema })`.
   - Automatisch garantiert: Origin/Host-CSRF (`403`), Write-Gate (`503`),
     Zod-Validierung (`400`), `Cache-Control: no-store`, typisiertes
     `PingufunkError`-Mapping und redaktiertes Logging.
   - Bei dynamischen Pfadsegmenten (z. B. `[id]`) den Context-Typparameter
     `withApiHandler<{ params: Promise<{ id: string }> }>(...)` nutzen.
   - Multi-Statement-Schreibtransaktionen laufen über `writeTransaction()`
     (`src/lib/db.ts`), damit das PostgreSQL-`MigrationCheckpoint`-Audit-Gate
     vor jedem Commit greift.
2. **Auth-Grenze in `src/proxy.ts` prüfen:**
   - Neue Routen unter `/api/*` sind bei aktivem `PINGUFUNK_UI_PASSWORD(_FILE)`
     standardmäßig geschützt (`401`). Ausnahmen nur für explizite externe
     Protokoll-/Health-Endpunkte hinzufügen.
3. **Frontend-Aufrufe über `apiFetch` / `apiFetchResponse` (`src/lib/api-client.ts`):**
   - Erzwingt `cache: "no-store"`, Timeout + Caller-`AbortSignal`, striktes
     JSON-Parsing (lehnt fehlerhaftes HTTP-200-HTML ab) und automatischen
     `/login`-Redirect bei abgelaufener Session (`401`).
4. **Tests, CI-Scope & Dokumentation aktualisieren:**
   - Route in `docs/development/api-reference.md` eintragen (vom
     bidirektionalen `docs.guard` erzwungen).
   - Route und Unit-Test in `test-matrix/domains/*.json` eintragen (von
     `matrix.self-check` erzwungen); importiert die Route `@/lib/db`, zusätzlich
     in `DB_PATTERNS` (`scripts/ci-detect-scope.mjs`, von `ci.workflows`
     erzwungen) aufnehmen.

---

## Verbindliche Laufzeit-Konventionen

- **Prozess-Singletons (`createProcessSingleton`):** Modul-Zustand, der über
  Turbopack-/Next.js-Server-Chunks hinweg konsistent bleiben muss (Pools,
  Caches, Worker-Status, Rate-Limits), liegt über `createProcessSingleton`
  (`src/lib/process-singleton.ts`) auf `globalThis` und bindet DB-abhängige
  Caches an `getDatabaseCacheScope()` (`src/lib/database-identity.ts`).
- **Schreibtransaktionen (`writeTransaction`):** Alle Prisma-Schreibtransaktionen
  nutzen `writeTransaction()` aus `src/lib/db.ts`.
- **Domänen-Grenzen & Owner:** Architekturgrenzen prüft
  `scripts/tooling/verify-architecture-boundaries.mjs` (`architecture.guard`,
  inkl. `"use client"`-Server-Import-Verbot); Domänen-Zuständigkeiten stehen in
  `test-matrix/owners.json`.

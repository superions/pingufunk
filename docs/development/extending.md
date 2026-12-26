# Erweiterungs-Handbuch (5 Rezepte)

Diese Schritt-für-Schritt-Rezepte zeigen, wie Pingufunk entlang der
4-Säulen-Architektur und der deklarativen Registries erweitert wird, ohne
Architekturgrenzen oder Drift-Guards zu verletzen.

---

## Rezept 1: Neues Sendermodul hinzufügen

Dank des deklarativen `SourceModule`-Modells genügt **ein neuer Ordner plus ein
Eintrag in `src/sources/modules.ts`** — ohne Änderungen an `/api/providers`,
UI-Anzeigenamen oder dem Canary-Dispatcher.

1. **Modul-ID registrieren:** Neue ID zu `SOURCE_MODULE_IDS` und
   `SOURCE_MODULE_DISPLAY_NAMES` in `src/sources/types.ts` ergänzen (strikt
   client-sicher, keine Node-Imports).
2. **Modulordner anlegen:** `src/sources/<id>/index.ts` implementiert
   `SourceModule`:
   - `id`, `displayName`, `enrichmentProfile` (Concurrency & Timeout),
     `enabledSettingKey` (optional), `providerCard` (`order`, `title`,
     `description`), `canaryChannels` (optional),
   - `matches(item)`, `enrich(item, context)` (optional `resolveStream`,
     `verifiedProviderItemId`).
   - Gemeinsamen HLS-Parser (`src/lib/hls-manifest.ts`) und `fetchWithRetry`
     wiederverwenden; niemals direkt aus `src/server/` importieren.
3. **In `src/sources/modules.ts` eintragen:** Modul zur zentralen Liste
   hinzufügen (vor `genericSource`, das stets als letzter Fallback dient).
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
2. **Cache-Invalidierung prüfen (`src/lib/settings.ts`):**
   - Falls ein Subsystem Werte im Speicher cacht, den Key in
     `invalidateSettingConsumers` gezielt verdrahten.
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

1. **Transport-Familie & Parallelitäts-Setting anlegen:**
   - `JobTransport` in `src/types/provider.ts` erweitern.
   - Parallelitäts-Key (`download.parallel.<id>`) in `SETTING_DEFINITIONS`,
     `DOWNLOAD_WORKER_SETTINGS` und `DOWNLOAD_TRANSPORT_META` (`src/lib/settings-schema.ts`)
     ergänzen — die Settings-UI rendert das Feld automatisch.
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

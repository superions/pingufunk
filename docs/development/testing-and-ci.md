# Testing, Test-Matrix, CI & Releases

Dieses Dokument beschreibt die lokale und CI-Testpyramide (Vitest 5 +
`test-matrix/`), die 2-stufige Forgejo-CI (`runtime_changed`, `db_changed`),
den öffentlichen GitHub-Export, GHCR-Releases sowie die Skript-Architektur
unter `scripts/`.

---

## 1. Vitest-5-Testpyramide (5 Projekte)

`vitest.config.mts` trennt alle Tests in 5 klar isolierte Projekte:

| Projekt                  | Umgebung    | Isolation          | Scope                                                                                                       |
| ------------------------ | ----------- | ------------------ | ----------------------------------------------------------------------------------------------------------- |
| `unit-shared`            | `node`      | `isolate: false`   | Pure `src/**/*.test.ts` ohne globale Mutationen (schnellster Pfad)                                          |
| `unit-isolated`          | `node`      | `isolate: true`    | `src/**/*.test.ts` mit `vi.mock`/`stubEnv`/`process.env` (automatisch via `vitest-isolation-partition.mjs`) |
| `unit-ui`                | `happy-dom` | `isolate: true`    | Alle `src/**/*.test.tsx` (React Contexts, Hooks, UI-Komponenten)                                            |
| `integration-sqlite`     | `node`      | `forks`, `isolate` | Alle `tests/integration/*.test.ts` außer `postgresql-*.test.ts`                                             |
| `integration-postgresql` | `node`      | `forks`, `isolate` | Alle `tests/integration/*.test.ts` außer `sqlite-runtime.test.ts`                                           |

- **Partitionierung (`scripts/test/vitest-isolation-partition.mjs`):**
  `.test.tsx`-Dateien sind explizit von `unit-isolated` ausgenommen, damit
  DOM-Tests niemals im `node`-Environment landen.
- **Test-Qualitäts-Ratchet (`scripts/test/audit-test-quality.mjs`):**
  Alle 6 Domänen (`metadata-inventory`, `catalogue-sources`,
  `matching-protocol`, `downloads-transports`, `database`, `ui`) stehen in
  `test-matrix/test-quality-budgets.json` auf **`0`** für `skipped_or_focused`,
  `empty_catch`, `source_string_assertion` und `long_unit_sleep`.
- **V8-Coverage (`quality.coverage`):**
  `./scripts/pf test --suite quality.coverage --strict` (bzw.
  `yarn test:coverage`) misst V8-Coverage über ganz `src/**/*.{ts,tsx}`
  (Unit + UI + SQLite-Integration) gegen globale und pro-Säule kalibrierte
  Non-Regression-Thresholds in `vitest.config.mts` und läuft als festes
  CI-Gate im `checks`-Job von `.forgejo/workflows/ci.yml`.

### Typische lokale Prüfbefehle

```bash
./scripts/pf check                                       # Preflight, Guards, Knip, Oxlint, Prettier, Typecheck, Validate
./scripts/pf test --tier fast --tier contract --strict   # Vollständige lokale Fast- & Contract-Matrix (inkl. unit-ui & SQLite)
./scripts/pf test --suite ui.unit --strict               # Nur UI-/Hook-Tests unter happy-dom
./scripts/pf test --suite quality.coverage --strict      # V8-Coverage über ganz src/
./scripts/pf test --suite database.postgresql --strict   # PostgreSQL-18-Suite (auf Dev-Host/CI)
./scripts/pf vitest run --project unit-shared src/...    # Gezielte Einzelspec für Diagnose
./scripts/pf build                                       # Standalone Next.js-16.5-Production-Build
```

---

## 2. Forgejo-CI, 2-Stufen-Scope & öffentlicher Release-Flow

Das eigene Forgejo-Repository ist die alleinige Entwicklungsquelle; GitHub
(`superions/pingufunk`) ist ausschließlich ein schreibgeschützter
Fast-Forward-Export des öffentlichen Quellcodes. Dependency-Updates laufen
ausschließlich über Forgejo.

### 2-stufige Scope-Erkennung (`scripts/ci-detect-scope.mjs`)

Der vorgeschaltete `scope`-Job klassifiziert jeden Push **fail-open** (bei
fehlendem, abgebrochenem oder ungeprüftem Vorgänger-CI-Lauf laufen stets alle
Stufen); `scripts/test/verify-ci-workflows.mjs` prüft zudem automatisch, dass
jede `@/lib/db`-importierende Produktdatei in `DB_PATTERNS` erfasst ist:

1. **Reine Doku-/Planungs-/Skill-Änderungen (`runtime_changed=false`):**
   `docs/**`, `todo/**`, `.agents/**`, `artwork/**`, `README*.md`, `AGENTS.md`,
   `CHANGELOG.md`, `CONTRIBUTING.md`, `SECURITY.md`, `LICENSE`.
   Läuft nur `checks` (Fast-/Contract-Matrix + `quality.coverage`) und auf
   `main` den GitHub-Export.
2. **Normale Runtime-/UI-/Container-Änderungen (`runtime_changed=true`, `db_changed=false`):**
   `checks` und `container-build` (Multi-Stage-Build des `runner`-Images
   `deps` → `media-tools` → `builder` → `runner` + 6-s-Auto-Migrate-/Download-/
   Restart-/`SIGTERM`-Smoke via `scripts/ci-fast-container-smoke.sh`) laufen
   **parallel**; auf `main` folgt danach `release` (GitHub-Export +
   GHCR-Publish der exakt getesteten `tested_image_id`). Das `migrator`-Target
   wird separat in `integration.yml` gebaut und verifiziert.
3. **Datenbank-/Prisma-/Store-/Lockfile-Änderungen (`db_changed=true`):**
   Zusätzlich läuft `postgresql-integration` (`database.postgresql --strict`
   gegen einen disposable `postgres:18-alpine`-Container) **parallel** zu
   `checks` und `container-build`.

### Veröffentlichte Artefakte auf `main`

Nach erfolgreichem Lauf eines aktuellen `main`-Commits führt `release` genau
zwei Schritte aus:

1. **GitHub Fast-Forward-Export (`scripts/ci-export-github.sh`):** Überträgt
   exakt diesen Commit per Fast-Forward auf `superions/pingufunk` (kein
   Force-Push, keine Push-Spiegelung).
2. **GHCR-Publish (`scripts/ci-publish-ghcr.sh`):** Prüft Prüfsumme, Plattform,
   Quellrevision und Image-ID des im selben Lauf getesteten Images und
   veröffentlicht `ghcr.io/superions/pingufunk:sha-<voller-commit>` sowie
   `:main`. Vor dem Push wird geprüft, dass das SHA-Tag nicht bereits auf ein
   anderes Image zeigt.

Eine CI-Veröffentlichung löst niemals automatisch einen Produktionsrollout aus.

### Erweiterte Integration & manueller Canary (`.forgejo/workflows/integration.yml`)

Der manuell startbare Workflow `Pingufunk extended integration` unterstützt den
`suite`-Filter (`all`, `arr`, `media`, `database`, `canary`) über den
4-Slot-Parallel-Runner `scripts/run-integration-suites.sh`:

- `arr` / `media` / `database`: native Arr-Smokes (`rendition-quality`,
  `tv-delivery`, `programme`, `youtube`), Medien-Container-Smokes, kompakter
  PostgreSQL-18-TLS-`PINGUFUNK_AUTO_MIGRATE`-Boot-Smoke
  (`scripts/ci-pg-container-smoke.sh`) sowie volle TLS-Migrations- und
  SQLite-Container-Smokes.
- `canary`: leichtgewichtiger Lauf ohne Docker-Build über
  `./scripts/pf canary-sources` (optional `--ytdlp` / `--ytdlp-url` für
  gebundene `yt-dlp`-Binary- und YouTube-Extractor-Prüfung; blockiert niemals
  `ci.yml` oder Releases; kein automatischer Cron-Trigger).

---

## 3. Übersicht der Skript-Gruppen unter `scripts/`

| Verzeichnis / Präfix                                                                                                                                                                                                                                                                                                                                                        | Zweck                                                                                                                                                                                                             |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `scripts/pf`, `scripts/pf.mjs`                                                                                                                                                                                                                                                                                                                                              | Zentraler Entwickler-Wrapper für Preflight, Check, Lint, Typecheck, Tests, Build & DB                                                                                                                             |
| `scripts/tooling/*`                                                                                                                                                                                                                                                                                                                                                         | Preflight, Oxlint/Prettier-Runner, `tsgo`, Architecture-Guard, Legacy-Guard, Docs-Guard, Canary-CLI                                                                                                               |
| `scripts/test/*`                                                                                                                                                                                                                                                                                                                                                            | Domänen-Test-Matrix-Engine, Scheduler, Budget-Prüfung, Prozessgruppen-Timeout, Ratchet, Workflow- & Matrix-Self-Checks                                                                                            |
| `scripts/application-entrypoint.mjs`, `scripts/database-auto-migrate.mjs`, `scripts/database-*.mjs`, `scripts/check-*-schema.mjs`, `scripts/create-prisma-client.mjs`, `scripts/download-directories.mjs`, `scripts/resolve-database-url.mjs`, `scripts/load-database-environment.mjs`, `scripts/migrate-entrypoint.sh`, `scripts/postgresql-*.mjs`, `scripts/sqlite-*.mjs` | **Geschützte Laufzeit- & Migrations-Skripte (`PROTECTED_RUNTIME_SCRIPTS`)** — werden in das Container-Image kopiert und von `scripts/tooling/forbid-legacy-tooling.mjs` gegen Umbenennung oder Löschung geschützt |
| `scripts/ci-*.{mjs,sh}`                                                                                                                                                                                                                                                                                                                                                     | Forgejo-Scope-Erkennung, Fast-Container-Smoke, GHCR-Manifest/Publish und GitHub-Export                                                                                                                            |
| `scripts/*-smoke.{mjs,sh}`, `scripts/*-provider.mjs`, `scripts/run-integration-suites.sh`                                                                                                                                                                                                                                                                                   | Erweiterte Container- und Arr-Integrations-Smokes (`integration.yml`)                                                                                                                                             |
| `scripts/validate-data.ts`                                                                                                                                                                                                                                                                                                                                                  | Zod- & Regex-Validator für `data/shows.json`, `data/rulesets.json`, `data/youtube-sources.json`                                                                                                                   |

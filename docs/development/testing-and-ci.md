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
  `empty_catch`, `source_string_assertion` und `long_unit_sleep` — inklusive
  aller Playwright-Desktop-Specs (`tests/e2e/*.spec.ts`).
- **V8-Coverage (`quality.coverage` & PostgreSQL-Pfad-Coverage):**
  `./scripts/pf test --suite quality.coverage --strict` (bzw.
  `yarn test:coverage`) misst V8-Coverage über ganz `src/**/*.{ts,tsx}`
  (Unit + UI + SQLite-Integration) gegen globale, pro-Säule sowie explizite
  UI-/Proxy-Non-Regression-Thresholds (`src/proxy.ts`, `src/app/**/*.tsx`,
  `src/components/**`, `src/hooks/**`, `src/contexts/**`) in
  `vitest.config.mts` und läuft als festes CI-Gate im `checks`-Job von
  `.forgejo/workflows/ci.yml`. Zusätzlich aktiviert `database.postgresql`
  (`scripts/test/run-postgresql-suite.sh`) `PINGUFUNK_PG_COVERAGE=1` zur
  V8-Prüfung der PostgreSQL-spezifischen Pfade (`src/catalogue/store-pg*.ts`,
  `src/lib/db.ts`, `src/server/worker-lease.ts`).
- **Desktop-Browser-E2E (`ui.e2e`, Playwright Chromium):**
  `./scripts/pf test --suite ui.e2e --strict` startet das real gebaute
  Next.js-Standalone-Bundle gegen eine wegwerfbare SQLite-DB + lokalen
  Mock-Provider (`tests/e2e/e2e-mock-provider.mjs`, 0 externe Live-Calls,
  0 Docker) und prüft Desktop-Kernreisen (`1440×900`, kein Mobile): Login &
  Session-Widerruf, Setup-Assistent, `/search` → Enqueue → `/downloads`
  (Live-SSE + Bulk + History-Löschung), `/shows` → Match-Debugger → `/rulesets`
  (visueller Builder + Dry-Run + Speichern) sowie `/settings` (Dirty-State +
  Reload + Theme-Toggle + 0 CSP-/Console-Fehler). Temporäre DBs und
  Playwright-Verzeichnisse werden nach dem Lauf automatisch gelöscht.

### Typische lokale Prüfbefehle

```bash
./scripts/pf check                                       # Preflight, Guards, Knip, Oxlint, Prettier, Typecheck, Validate
./scripts/pf test --tier fast --tier contract --strict   # Vollständige lokale Fast- & Contract-Matrix (inkl. unit-ui & SQLite)
./scripts/pf test --suite ui.unit --strict               # Nur UI-/Hook-Tests unter happy-dom
./scripts/pf test --suite ui.e2e --strict                # Desktop-Playwright-E2E gegen das gebaute Standalone-Bundle
./scripts/pf test --suite quality.coverage --strict      # V8-Coverage über ganz src/ (inkl. UI & Proxy)
./scripts/pf test --suite database.postgresql --strict   # PostgreSQL-18-Suite inkl. PG-Pfad-Coverage (auf Dev-Host/CI)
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
   `checks` und `container-build` (Multi-Stage-Build von `runner` **und**
   `migrator` + Read-Only-/Image-Hygiene-/Auto-Migrate-/Download-/Restart-/
   `SIGTERM`-Smoke via `scripts/ci-fast-container-smoke.sh` + Trivy-CVE-Scan
   und CycloneDX-/SPDX-SBOM-Prüfung via `scripts/ci-scan-container.sh`) laufen
   **parallel**; auf `main` oder einem SemVer-Tag (`v*.*.*`) folgt danach
   `release` (GitHub-Export + Zero-Rebuild-GHCR-Publish der exakt getesteten
   `tested_image_id` und `tested_migrator_image_id`).
3. **Datenbank-/Prisma-/Store-/Lockfile-Änderungen (`db_changed=true`) sowie alle SemVer-Tags (`v*.*.*`):**
   Zusätzlich läuft `postgresql-integration` (`database.postgresql --strict`
   gegen einen disposable `postgres:18-alpine`-Container) **parallel** zu
   `checks` und `container-build`.

### Veröffentlichte Artefakte auf `main` und SemVer-Tags (`v*.*.*`)

Nach erfolgreichem Lauf eines aktuellen `main`-Commits oder SemVer-Tags
`vX.Y.Z` (Vorfahr von `origin/main`) führt `release` folgende Schritte ohne
Rebuild aus:

1. **GitHub Fast-Forward-Export (`scripts/ci-export-github.sh`):** Überträgt
   den geprüften `main`-Commit per Fast-Forward (bzw. das geprüfte SemVer-Tag
   `vX.Y.Z` unveränderlich ohne Force-Push) auf `superions/pingufunk`.
2. **GHCR-Publish für `runner` & `migrator` (`scripts/ci-publish-ghcr.sh`):**
   Prüft Prüfsumme, Plattform, Quellrevision und Image-ID der im selben Lauf
   getesteten Images und veröffentlicht ohne Rebuild:
   - **`ghcr.io/superions/pingufunk`** (Produktions-`runner`) und
     **`ghcr.io/superions/pingufunk-migrator`** (One-Shot-`migrator`):
   - Auf `main`: `:sha-<voller-commit>` (unveränderlich) und `:main`.
   - Auf SemVer-Tag `vX.Y.Z`: `:sha-<voller-commit>`, `:vX.Y.Z` (beide
     unveränderlich — bestehende SemVer-Tags werden niemals auf andere Commits
     verschoben), `:vX.Y` und `:latest`.
3. **Release-Notes (`scripts/ci-release-notes.mjs`):** Bei `vX.Y.Z`-Tags werden
   `package.json`-Version und der passende Abschnitt `## [X.Y.Z]` aus
   `CHANGELOG.md` fail-closed geprüft und mit den verifizierten unveränderlichen
   GHCR-Digests für Runner und Migrator ausgegeben.

Eine CI-Veröffentlichung löst niemals automatisch einen Produktionsrollout aus.

### CI-Trigger, Architektur- & Signatur-Entscheidungen (Gates G5–G7)

- **Trigger (`ci.yml`):** Läuft auf `push` (alle Branches + SemVer-Tags `v*.*.*`)
  sowie auf **`pull_request`** gegen `main` (PRs durchlaufen `scope`, `checks`,
  `postgresql-integration` und `container-build`, sind über
  `github.event_name == 'push'` jedoch strikt vom `release`-Job ausgeschlossen).
- **Keine unbeaufsichtigten Cron-Schedules (Gate G7):** Das `schedule:`-Verbot
  bleibt sowohl in `ci.yml` als auch in `integration.yml` verbindlich aktiv und
  wird von `scripts/test/verify-ci-workflows.mjs` erzwungen.
- **Plattformen (Gate G5):** Die CI baut und prüft vorerst bewusst nur
  `linux/amd64` (der selbstgehostete x64-Runner besitzt kein QEMU-binfmt und
  kompiliert FFmpeg 9.1 aus Quellen). Basis-Images im `Dockerfile` (Multi-Arch
  OCI Index Digests) und die `yt-dlp`-Architekturauswahl sind bereits auf
  `linux/arm64` vorbereitet, sobald ein nativer ARM64-Runner verfügbar ist.
- **Image-Signierung (Gate G6):** Cosign-Signierung/Attestation bleibt vorerst
  bewusst deaktiviert; Lieferketten-Prüfung erfolgt über gepinnte Base-Digests,
  Zero-Rebuild-Image-ID-Prüfung sowie Trivy-CVE-Scan + CycloneDX-/SPDX-SBOM.

### Erweiterte Integration & manueller Canary (`.forgejo/workflows/integration.yml`)

Der manuell startbare Workflow `Pingufunk extended integration` unterstützt den
`suite`-Filter (`all`, `arr`, `media`, `database`, `canary`, `e2e`) über den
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
- `e2e`: leichtgewichtiger Desktop-Playwright-Lauf ohne Docker-Build
  (`./scripts/pf build` + `bash scripts/test/run.sh --suite ui.e2e --strict`).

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

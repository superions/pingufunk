# Pingufunk: Plattform-, Test-Matrix-, Wrapper- & Runtime-Modernisierung (Phasen-TODOs)

Stand: 2026-12-05 · Code-Basis: `codex/architecture-overhaul` ab `50d9e1b` (nach Umsetzung der 4-Säulen-Architektur `src/metadata/`, `src/inventory/`, `src/catalogue/`, `src/sources/*`, `src/matching/`, `src/transports/` und 15 PG- / 12 SQLite-Prisma-Modellen).

Dieses Dokument ist der **eigenständige, ausführbare Phasenvertrag** für den
Qualitäts- und Geschwindigkeitssprung der Pingufunk-Entwicklungs-, Test-, Build-
und Laufzeitplattform. Es baut auf der bestehenden 4-Säulen-Codebasis auf und
lässt den fachlichen Umbauvertrag [`todo/architecture-overhaul.md`](architecture-overhaul.md)
unberührt.

---

## Zielbild & Bestätigte Nutzerentscheidungen (2026-12-05)

1. **Schluss mit direkten `npm`/`npx`-Aufrufen — zentrales Wrapper-CLI (`scripts/pf`):**
   Einheitlicher Node-26-ESM-Einstieg (`./scripts/pf` / `scripts/pf.mjs`) mit
   direkter Binary-Auflösung (`createRequire` + `process.execPath`), Preflight-
   Guard (Node-Version, Lockfile↔`node_modules`-Parität, Prisma-Clients),
   Scope-Guard und Prozessgruppen-Timeouts (`SIGTERM` → Grace → `SIGKILL` auf
   `-pid`). `package.json` delegiert als dünne 1-Zeiler-Fassade an exakt
   dieselben Skripte; Lokal, Pre-Commit-Hook und Forgejo-CI nutzen denselben
   *Single Source of Truth*.
2. **Package Manager — Yarn `4.19.0` (Nutzerentscheidung):**
   Wechsel von `npm` (`package-lock.json`) auf Corepack-gepinntes **`yarn@4.19.0`**
   mit `nodeLinker: node-modules` (volle Kompatibilität zu Next.js Standalone &
   Prisma, 1:1 Parität zu Myoxus und bereits auf dem Forgejo-Runner aktiv).
3. **Hochwertiges Test-Framework — Vitest `5.1.2` + Vite `8.4.1` & Test-Matrix (`test-matrix/`):**
   Übernahme der bewährten Myoxus-Matrix-Architektur, schlank zugeschnitten auf
   Pingufunks 4 Säulen: 8 Domänen-Manifeste unter `test-matrix/domains/*.json`,
   Zwei-Phasen-Scheduler (`light-parallel` Wave → serieller Rest), `--changed`-
   Pfad-Routing inkl. Doc-Only-Grenze und `subsumes_suites`, Laufzeitbudgets
   (+20 % Fluktuationsband), Non-Increase-`test.quality-ratchet` (gemäß
   Nutzerentscheidung 2026-11-06 gegen Trivialtests), 4 Vitest-5-Projects
   (`unit-shared`, `unit-isolated`, `integration-sqlite`, `integration-postgresql`)
   mit `fsModuleCache: true` und automatischem Isolation-Partitioning,
   Beseitigung des 37,7-s-Flaschenhalses in `worker-lease-runtime.test.ts` sowie
   Konsolidierung der 7 getrennten `npx vitest run`-Kaltstarts in
   `scripts/ci-postgresql.sh`.
4. **Bleeding-Edge Build-, Lint-, Compiler- & Runtime-Stack (Nutzerentscheidung):**
   - **Node.js `26 LTS` („Lithium“)** (`node:26-alpine`, `.node-version: 26.10.0`,
     `@types/node ^26.6.x`, natives TypeScript-Type-Stripping für Skripte/Fixtures).
   - **Oxlint `1.96.0` + `oxlint-tsgolint`** (eingebaute `nextjs`, `react`,
     `typescript`, `import`, `jsx-a11y`, `unicorn`, `promise`, `node`, `vitest`-
     Plugins + `eslint-plugin-react-hooks` via `jsPlugins`) löst ESLint +
     `eslint-config-next` + `tools/minimatch-compat` + `.npmrc` + 4 Alt-Overrides
     vollständig ab; **Prettier `3.10.2 --cache --ignore-unknown`** formatiert
     das gesamte Repo.
   - **TypeScript `7.0.2` (`tsgo`, nativ Go)** mit `target: "ES2024"` und
     nativer CLI-Integration in Next.js 16.5.
   - **Next.js `16.5.0`** + **React Compiler (`reactCompiler: true`, bestätigt)**
     + **`turbopackFileSystemCacheForBuild: true`** + **`agentUpgrade: false`**,
     **React `19.3.1`**, **Tailwind CSS `4.3.5`** (ohne ungenutztes `autoprefixer`
     & `tailwind.config.ts`), aktuelle UI-Deps & aktuelles gepinntes `yt-dlp`.
5. **Prisma `7.10.1` als eigener, isolierter Cutover (Nutzerentscheidung):**
   Wechsel von Prisma `6.19.3` (~158 MB Rust-Query-Engines/WASM bis ins
   Production-Image + `@prisma/config`-Overrides) auf **Prisma `7.10.1`**
   (`provider = "prisma-client"`, `prisma.config.ts`, `@prisma/adapter-pg` +
   `@prisma/adapter-better-sqlite3`, zentrale Client-Factory
   `scripts/create-prisma-client.mjs`).

---

## Gemeinsame Leitlinien, Erhaltungsverträge & Abnahmepolitik

- **Erhaltene Container- & Außenverträge:** Alle 21 bestehenden produktiven
  Runtime- und Migrationsskripte im Root von `scripts/` (`application-entrypoint.mjs`,
  `database-migrate.mjs`, `database-config.mjs`, `resolve-database-url.mjs`,
  `load-database-environment.mjs`, `generate-database-clients.mjs`,
  `check-*-schema.mjs`, `sqlite-*.mjs`, `postgresql-*.mjs`,
  `download-directories.mjs`, `migrate-entrypoint.sh`) behalten ihre exakten
  Container-Pfade (`/app/scripts/...`) für `Dockerfile`, `entrypoint.sh` und
  Rollback-Kompatibilität. Neues Tooling liegt sauber getrennt unter
  `scripts/pf`, `scripts/pf.mjs`, `scripts/tooling/`, `scripts/test/` und
  `test-matrix/`.
- **Dual-Backend-Parität (SQLite & PostgreSQL gleichwertig):** Keine stille
  Backend-Umschaltung; alle 15 PG-Modelle, 12 Shared-SQLite-Modelle, beide
  append-only Migrationsketten (`prisma/migrations/`, `prisma/legacy/sqlite/migrations/`),
  `MigrationCheckpoint`, `PINGUFUNK_WRITES_ENABLED`, `DATABASE_URL_FILE` sowie
  der separate `node:sqlite`-Katalog (`catalogue.sqlite`) bleiben semantisch
  unverändert.
- **Keine Myoxus-Fremdabhängigkeiten:** Übernommen werden ausschließlich
  portable Engineering-Muster — niemals Myoxus-Hosts, SSH-Ziele, Credentials,
  Rust/Cargo/Electron/Mobile-Annahmen oder private Endpunkte.
- **Sicherheit & Container-Hygiene:** Im finalen `runner`- und `migrator`-Image
  dürfen weder `npm`, `npx`, `yarn` noch `corepack` verbleiben. Keine Secrets
  oder `DATABASE_URL`-Werte in Logs, Fehlermeldungen, Artefakten oder Git. Kein
  `audit fix --force` und keine ungeprüften `latest`-Upgrades.
- **Verifikation, Evidenz & Betriebsgrenzen:**
  - Kausale Regressionstests gegen reale Owner-Grenzen (keine stillen `skipped`-
    Tests im Standardlauf, kein Wegmocken geschützter Verträge).
  - Keine lokalen Container auf dem Mac; PostgreSQL-18-, Container- und
    Extended-Integration-Gates laufen auf dem Forgejo-Runner.
  - Desktop-only UI-Verifikation (`pingufunk-visual-qa`, Maus-Interaktion +
    Tastatur-Texteingabe, 0 Konsolenfehler) gegen das tatsächlich ausgelieferte
    Bundle bei UI-/Compiler-Änderungen (`M3.3`).
  - Kein Produktions-Rollout, Live-Grab, Dienst-Neustart oder DB-Cutover ohne
    eigene ausdrückliche Nutzerfreigabe.
- **Umsetzungsregel:** Beginn beim ersten offenen Punkt entlang der
  Abhängigkeitskette; ein Punkt gilt erst als `[x]`, wenn Producer und Consumer
  gemeinsam umgestellt sind, ein Owner-Review ohne offene Findings erfolgt ist
  und alle binären Abnahmekriterien grün sind. **Arbeit erfolgt standardmäßig
  direkt auf `main`** (Nutzerentscheidung 2026-12-05; eigene Branches nur in
  begründeten Ausnahmefällen); kohärente abgeschlossene Checkpoints direkt auf
  `origin/main` pushen.

### Phasen-Übersicht und Abhängigkeiten

1. **Phase M1** (`M1.1`): Node 26 LTS & Yarn `4.19.0` (Corepack, `yarn.lock`, `Dockerfile`, Forgejo-CI).
2. **Phase M2** (`M2.1`–`M2.3`): Wrapper-CLI (`scripts/pf`), Vitest `5.1.2` + Vite `8.4.1` (4 Projects, `worker-lease`-TTL, PG-Harness-Konsolidierung) & Pingufunk Test-Matrix (`test-matrix/`). *Benötigt Phase M1.*
3. **Phase M3** (`M3.1`–`M3.3`): Oxlint `1.96.0` + `oxlint-tsgolint` (ESLint- & `minimatch-compat`-Ablösung), TypeScript `7.0.2` (`tsgo`, `ES2024`), Next.js `16.5.0` + React Compiler + React `19.3.1` + Tailwind `4.3.5` + `yt-dlp`-Pin. *Benötigt Phase M2.*
4. **Phase M4** (`M4.1`): Prisma `7.10.1` (`prisma-client`, `prisma.config.ts`, `@prisma/adapter-pg` + `@prisma/adapter-better-sqlite3`, zentrale Factory). *Benötigt Phase M3 (bewusst isoliert).*
5. **Phase M5** (`M5.1`): `AGENTS.md`, Projekt-Skills, `docs/` und finale gemessene Runtime-Budgets nachziehen. *Benötigt Phase M4.*

---

## Phase M1 — Node 26 LTS & Yarn `4.19.0` Fundament

Ziel: Einheitliche Laufzeit- (Node 26 LTS) und Paketmanager-Basis (Yarn `4.19.0`
via Corepack) zwischen Mac, `Dockerfile` und Forgejo-Runner herstellen, sodass
alle folgenden Wrapper-, Matrix- und Stack-Upgrades direkt auf dieser Basis
entstehen.

- [x] **M1.1 — Node 26 LTS und Yarn `4.19.0` (`nodeLinker: node-modules`, Corepack) durchgängig einführen.**
      Voraussetzung: keine (direkte Arbeit auf `main`).
      Owner: `package.json`, neu `.node-version`, neu `.yarnrc.yml`, neu `yarn.lock`,
      neu `scripts/tooling/verify-toolchain.sh`, `Dockerfile`, `.dockerignore`,
      `.gitignore`, `.husky/pre-commit`, `.forgejo/workflows/ci.yml`,
      `.forgejo/workflows/integration.yml`, `scripts/ci-postgresql.sh`,
      `docs/ci-release.md`.
      **Obsolete Dateien (im selben Cutover entfernen):** `package-lock.json`.
      **Umsetzung:**
      1. `.node-version` (`26.10.0`) anlegen; `package.json` auf
         `"engines": { "node": ">=26.0.0 <27.0.0" }`, `"packageManager": "yarn@4.19.0"`
         und `"preinstall"`-Node-26-Check (mit dokumentiertem Notfall-Override
         `PINGUFUNK_IGNORE_NODE_VERSION=1`) umstellen; `@types/node` auf `^26.6.x`
         aktualisieren.
      2. `.yarnrc.yml` mit `nodeLinker: node-modules`, `enableTelemetry: false`
         und sauberem `checksumBehavior: throw` konfigurieren; bestehende
         `overrides` aus `package.json` temporär (bis `M3.1` bzw. `M4.1`) als
         Yarn-`resolutions` abbilden, `yarn.lock` sauber mit `yarn@4.19.0`
         generieren und `package-lock.json` entfernen.
      3. `scripts/tooling/verify-toolchain.sh` erstellen (prüft `node` Major 26,
         aktiviert `corepack` + `yarn@4.19.0` analog Myoxus, ohne Fremd-Hosts
         oder Rust-Annahmen) und in `.forgejo/workflows/ci.yml` sowie
         `.forgejo/workflows/integration.yml` statt des alten `Node < 24`-Checks
         einbinden.
      4. `Dockerfile`: `node:24-alpine` in allen 4 Stages (`deps`, `media-tools`,
         `builder`, `runner`) auf `node:26-alpine` umstellen; `deps`-Stage nutzt
         `corepack enable` + `yarn install --immutable` (mit BuildKit-Cache-Mount
         für den Yarn-Cache); `runner`- und `migrator`-Stages entfernen neben
         `npm`/`npx` auch `yarn` und `corepack` vollständig; `.dockerignore`
         lässt `.yarnrc.yml`, `yarn.lock` und `.yarn/releases` (falls genutzt)
         durch und schließt `.yarn/cache`/`.yarn/unplugged` aus.
      5. `.forgejo/workflows/ci.yml`, `.forgejo/workflows/integration.yml`,
         `.husky/pre-commit` und `scripts/ci-postgresql.sh` von `npm ci` /
         `npm run` / `npx` auf `yarn install --immutable` / `yarn` / `yarn exec`
         umstellen (inkl. Container-Check `! command -v npm && ! command -v npx && ! command -v yarn && ! command -v corepack`
         in `ci.yml` und `integration.yml`); `audit:dependencies` auf
         `yarn npm audit --all --recursive --severity low` umstellen.
      **Abnahme:**
      - `bash scripts/tooling/verify-toolchain.sh` meldet Node `26.x` und Yarn `4.19.0`.
      - `yarn install --immutable`, `yarn typecheck`, `yarn lint`, `yarn test`
        und `yarn build` laufen lokal fehlerfrei; `package-lock.json` existiert
        nicht mehr.
      - Forgejo-CI (`checks`, `postgresql-integration`, `container`) läuft auf
        `node:26-alpine` grün, und der Packaged-Tooling-Check beweist Abwesenheit
        von `npm`, `npx`, `yarn` und `corepack` in `runner` und `migrator`.

---

## Phase M2 — Wrapper-CLI (`scripts/pf`), Vitest `5.1.2` & Pingufunk Test-Matrix

Ziel: Schluss mit rohen Paketmanager-Aufrufen, 39-Sekunden-Testläufen und
stillen Skips. Alle lokalen Gates, Diagnose-Läufe und Forgejo-CI-Jobs konvergieren
auf ein schnelles, prozessgruppen-gesichertes Wrapper- und Matrix-Framework auf
Basis von Vitest `5.1.2` + Vite `8.4.1`.

- [x] **M2.1 — Zentrales Wrapper-CLI (`scripts/pf.mjs`), Tooling-Wrapper & Prozessgruppen-Runner einführen.**
      Voraussetzung: `M1.1`.
      Owner: neu `scripts/pf` (ausführbarer POSIX-Shim), neu `scripts/pf.mjs`,
      neu `scripts/test/process-tree-runner.mjs`, neu `scripts/tooling/preflight.mjs`,
      neu `scripts/tooling/typecheck.mjs`, neu `scripts/tooling/lint.mjs`,
      neu `scripts/tooling/build.mjs`, neu `scripts/tooling/audit-dependencies.mjs`,
      neu `scripts/tooling/forbid-legacy-tooling.mjs`, `scripts/validate-data.ts`,
      `package.json`, `.husky/pre-commit`, `.dockerignore`.
      **Bewahrter Vertrag:** Die 21 bestehenden Runtime-/Migrationsskripte im
      Root von `scripts/` behalten ihre exakten Pfade (`/app/scripts/...`) für
      `Dockerfile`, `entrypoint.sh` und Container-Smokes.
      **Umsetzung:**
      1. `scripts/test/process-tree-runner.mjs` implementieren: startet jedes
         Kommando `detached` in eigener POSIX-Prozessgruppe, leitet `SIGINT`/
         `SIGTERM` an `-child.pid` weiter und räumt bei Timeout deterministisch
         via `SIGTERM` → Grace-Period → `SIGKILL` die komplette Prozessgruppe ab.
      2. `scripts/tooling/preflight.mjs` implementieren: prüft Node Major 26,
         Existenz & Frische der generierten Prisma-Clients (`node_modules/.prisma`
         & `generated/sqlite` bzw. ab `M4.1` `generated/{postgresql,sqlite}`)
         sowie `yarn.lock`↔`node_modules`-Parität (verhindert Drift-Builds wie
         `next@16.4.3` vs. `16.4.5`!).
      3. `scripts/tooling/{typecheck,lint,build,audit-dependencies}.mjs`
         implementieren: lösen die gepinnten CLIs (`tsc`, `eslint`/ab `M3.1`
         `oxlint`, `prettier`, `next`, `yarn`) direkt über `createRequire` /
         `process.execPath` auf (kein verschachtelter Package-Manager-Startup!),
         setzen `NEXT_TELEMETRY_DISABLED=1`, kapseln Timeouts über
         `process-tree-runner.mjs` und unterstützen `--changed` (für `lint`).
      4. `scripts/validate-data.ts` auf **Node 26 natives TypeScript-Type-Stripping**
         prüfen/anpassen (explizite `.ts`-/`import type`-Kompatibilität, keine
         `tsx`-Pflicht mehr) und als `./scripts/pf validate` exponieren.
      5. `scripts/tooling/forbid-legacy-tooling.mjs` als erweiterbares Hard-Gate
         anlegen (verbietet u. a. `package-lock.json`, direkte `npm`/`npx`-
         Aufrufe in aktiven Workflows/Skripten, ab `M3.1` auch `eslint`/
         `minimatch-compat`/`autoprefixer`).
      6. `scripts/pf.mjs` (+ `scripts/pf` Shim) als zentralen Einstieg
         (`preflight`, `check`, `test`, `vitest`, `lint`, `typecheck`, `build`,
         `validate`, `audit`, `db:migrate`, `db:generate`) verdrahten und
         `package.json`-Skripte sowie `.husky/pre-commit` dünn darauf umstellen.
      **Abnahme:**
      - `./scripts/pf preflight`, `./scripts/pf lint`, `./scripts/pf typecheck`,
        `./scripts/pf validate`, `./scripts/pf build` und
        `node scripts/tooling/forbid-legacy-tooling.mjs` laufen fehlerfrei.
      - Kausaler Selbsttest (`node --test`) belegt: (a) ein hängender Kindprozess
        mit eigenem Subprozess wird bei Timeout vollständig aus der Prozessgruppe
        beendet; (b) `preflight` bricht mit klarer Diagnose bei künstlicher
        Lockfile-/Client-Drift ab.

- [ ] **M2.2 — Auf Vitest `5.1.2` + Vite `8.4.1` upgraden, 4 Vitest-Projects einrichten, `worker-lease`-TTL entkoppeln & PG-18-Harness konsolidieren.**
      Voraussetzung: `M2.1`.
      Owner: `package.json`, `vitest.config.ts` (obsolet → `vitest.config.mts`),
      neu `scripts/test/run-vitest.mjs`, neu `scripts/test/vitest-diagnostic-contract.mjs`,
      neu `scripts/test/vitest-isolation-partition.mjs`,
      neu `scripts/test/run-postgresql-suite.sh`, `scripts/ci-postgresql.sh`
      (obsolet, ersetzt durch `scripts/test/run-postgresql-suite.sh`),
      `src/server/worker-lease.ts`, `tests/integration/worker-lease-runtime.test.ts`,
      `scripts/worker-lease-fixture.ts` (Umzug nach `tests/fixtures/worker-lease-fixture.ts`),
      `src/lib/db-schema.test.ts`, neu `tests/integration/postgresql-schema-catalog.test.ts`,
      `tests/integration/*.test.ts`, `.gitignore`.
      **Umsetzung:**
      1. `vitest@5.1.2`, `@vitest/coverage-v8@5.1.2`, `vite@8.4.1` (explizite
         DevDependency wegen Vitest-5-/Yarn-Peer-Vertrag!) und optional
         `@vitest/ui@5.1.2` installieren; `vitest.config.ts` durch ESM-Konfiguration
         `vitest.config.mts` ersetzen und `.vitest/` + `output/test-runs/` in
         `.gitignore` aufnehmen.
      2. `scripts/test/vitest-isolation-partition.mjs` (analog Myoxus) und
         4 Vitest-5-Projects unter gemeinsamem `sharedViteServer` +
         `fsModuleCache: true` + Vitest-5-Defaults (`clearMocks: true`, strikte
         Async-Assertions) einrichten:
         - `unit-shared`: `src/**/*.test.ts` ohne `vi.mock`/`vi.stubEnv`/
           `process.env`-Mutationen (`pool: "threads"`, `isolate: false`, `testTimeout: 5_000`).
         - `unit-isolated`: automatisch partitionierte `src/**/*.test.ts` mit
           Mock-/Env-Mutationen (`pool: "threads"`, `isolate: true`, `testTimeout: 10_000`).
         - `integration-sqlite`: alle SQLite- und Dual-Backend-Integrationstests
           unter `tests/integration/` mit `DATABASE_PROVIDER=sqlite` und
           `PINGUFUNK_WRITES_ENABLED=1` (`isolate: true`, `testTimeout: 30_000`)
           — **ohne** die 6+ reinen `postgresql-*.test.ts`-Dateien!
         - `integration-postgresql`: alle PostgreSQL- und Dual-Backend-Tests
           unter `tests/integration/` (nur explizit über `--project integration-postgresql`
           bzw. den PG-Harness ausgeführt).
      3. `src/lib/db-schema.test.ts` sauber trennen: DMMF- und Migrations-
         Lineage-Vertrag bleibt in `src/lib/db-schema.test.ts` (läuft in `unit-*`);
         die Live-PostgreSQL-`information_schema`-Prüfung wandert nach
         `tests/integration/postgresql-schema-catalog.test.ts` (läuft in
         `integration-postgresql`). Dual-Backend-Tests prüfen anhand von
         `PINGUFUNK_TEST_BACKEND` (`sqlite` vs. `postgresql`), sodass kein Test
         mehr still im falschen Projekt geskippt wird.
      4. `scripts/test/run-vitest.mjs` + `vitest-diagnostic-contract.mjs`
         implementieren: direkte Invokation des gepinnten Vitest-5-Entrypoints
         via `process.execPath`, harter **Scope-Guard** (verweigert ungescopte
         `vitest run`-Aufrufe ohne Pfad oder `--project`), Worker-Cap (`<= 8`)
         und Prozessgruppen-Timeout (`300 s` außerhalb der Matrix).
      5. **37,7-s-Flaschenhals beseitigen:** In `src/server/worker-lease.ts`
         die bisher fest verdrahteten `TTL_MS = 30_000` und `MARGIN_MS = 5_000`
         für Produktionsbetrieb unverändert belassen, aber über eng gekapselte,
         strikt validierte Test-Fixture-Optionen (nur aktiv bei explizitem
         Test-Env wie `PINGUFUNK_WORKER_LEASE_TTL_MS` in `tests/fixtures/worker-lease-fixture.ts`,
         mit sicheren Unter-/Obergrenzen) auf z. B. `800 ms` TTL / `200 ms` Margin
         verkürzbar machen; `worker-lease-fixture.ts` auf natives Node-26-Type-
         Stripping (ohne `--import tsx`) umstellen.
      6. `scripts/test/run-postgresql-suite.sh` ersetzt `scripts/ci-postgresql.sh`:
         konsolidiert die bisherigen 4 regulären `npx vitest run`-Blöcke zu
         **einem einzigen** `node scripts/test/run-vitest.mjs -- --run --project integration-postgresql`
         (mit Exklusion nur der 3 zwingend isolierten Sonder-Suites
         `postgresql-reconnect`, `postgresql-write-boundary`, `postgresql-import`,
         die direkt danach mit ihren eigenen Rollen/Container-Pausen laufen).
      7. Alle bestehenden 37 Testdateien auf Vitest-5-`clearMocks: true` und
         strikte Async-Assertions prüfen und bei echten Funden sauber beheben.
      **Abnahme:**
      - `./scripts/pf vitest run` (ohne Pfad/`--project`) bricht mit Exit `2`
        und klarer Scope-Guard-Meldung ab.
      - `./scripts/pf vitest run --project unit-shared --project unit-isolated`
        läuft in **< 2 s**, **0 skipped**, **0 CJS-Warnings**, **0 `DEP0205`-Warnings**.
      - `./scripts/pf vitest run --project integration-sqlite` läuft in **< 10 s**
        (inkl. echtem Zwei-Prozess-Fencing & `SIGKILL`-Crash-Recovery in
        `worker-lease-runtime.test.ts`!), **0 skipped**.
      - `bash scripts/test/run-postgresql-suite.sh` läuft auf dem Forgejo-Runner
        gegen `postgres:18-alpine` komplett grün (**0 skipped** in allen PG-Verträgen).

- [ ] **M2.3 — Pingufunk Test-Matrix (`test-matrix/`), Zwei-Phasen-Scheduler, Runtime-Budgets, Test-Quality-Ratchet & Forgejo-CI-Konvergenz umsetzen.**
      Voraussetzung: `M2.1`, `M2.2`.
      Owner: neu `test-matrix/{README.md,owners.json,runtime-budgets.json,test-quality-budgets.json}`,
      neu `test-matrix/domains/{quality,metadata-inventory,catalogue-sources,matching-protocol,downloads-transports,database,ui,ci-container}.json`,
      neu `scripts/test/{run.sh,run.mjs,matrix-loader.mjs,matrix-engine.mjs,matrix-scheduler.mjs,matrix-result-policy.mjs,runtime-budget.mjs,summarize-runs.mjs,audit-test-quality.mjs,verify-matrix-self-check.mjs}`,
      `scripts/pf.mjs`, `package.json`, `.forgejo/workflows/ci.yml`,
      `.forgejo/workflows/integration.yml`, `docs/ci-release.md`.
      **Umsetzung:**
      1. Domänen-Manifeste unter `test-matrix/` exakt entlang der realen
         4-Säulen-Struktur anlegen (`owners.json` + 8 `domains/*.json`):
         - `quality`: `lint.format`, `lint.static`, `typecheck`, `data.validate`,
           `tooling.guard`, `test.quality-ratchet`, `audit.dependencies`.
         - `metadata-inventory`: `src/metadata/**`, `src/inventory/**`, `data/**`,
           Arr-Clients (`metadata.unit`, `inventory.sqlite`).
         - `catalogue-sources`: `src/catalogue/**`, `src/sources/**`,
           `src/services/{ard,arte}*` (`sources.unit`, `catalogue.sqlite`).
         - `matching-protocol`: `src/matching/**`, `src/app/api/{newznab,search,download}*`,
           `src/services/{newznab,sab,nzb,movie-matcher,sonarr-matcher}*`,
           `src/lib/job-spec.ts` (`protocol.unit`, `protocol.sqlite`).
         - `downloads-transports`: `src/server/**`, `src/transports/**`
           (`transports.unit`, `workers.sqlite`).
         - `database`: `prisma/**`, `src/lib/db*`, `scripts/{check-*,sqlite-*,postgresql-*,database-*}`
           (`database.schema`, `database.sqlite`, `database.postgresql`).
         - `ui`: `src/app/**`, `src/components/**`, `src/hooks/**`, `src/contexts/**`,
           `next.config.ts` (`ui.build`, `ui.visual-qa` als `manual-only`).
         - `ci-container`: `.forgejo/**`, `Dockerfile`, `docker/**`, `test-matrix/**`,
           `scripts/{pf*,tooling/**,test/**,ci-*,*-smoke*}`
           (`matrix.self-check`, `ci.workflows`, `container.smoke` als `manual-only`,
           `container.extended` als `manual-only`).
      2. Matrix-Engine & Zwei-Phasen-Scheduler (`scripts/test/run.mjs` + `matrix-*.mjs`)
         implementieren:
         - CLI-Flags: `--list`, `--changed`, `--files`, `--base` (Default `origin/main`),
           `--suite`, `--tier`, `--only-tier`, `--dry-run`, `--json`, `--strict`,
           `--include-manual`, `--max-parallel <1..8>`, `--serial`, `-- <extraArgs>`.
         - Ausführungsklassen: `light-parallel` (Phase 1, max 4 parallel,
           gepufferte Ausgabe, Fail-Fast vor schweren Suites) → `cpu-bounded`,
           `service-serial`, `exclusive` (Phase 2, strikt seriell).
         - Pfad-Routing mit `exclude_paths`, `subsumes_suites` (Deduplizierung
           redundanter Teil-Suites bei breiter Selektion) und **Doc-Only-Boundary**
           (reine `docs/`-/`todo/`-/`README*.md`-Änderungen selektieren 0 Produkt-Suites).
         - Jede echte Ausführung schreibt ein Timing-Artefakt nach
           `output/test-runs/matrix-run-<timestamp>.json`; `runtime-budgets.json`
           speichert gemessene Baselines, Warn-/Strict-Schwellen und das +20-%-
           Fluktuationsband; Produktfehler überschreiben immer Budget-Exitcode `125`.
      3. `scripts/test/audit-test-quality.mjs` + `test-matrix/test-quality-budgets.json`
         als Non-Increase-Ratchet (Nutzerentscheidung 2026-11-06) aufbauen:
         erfasst `.skip`/`.only`, leere `catch {}` in Tests, reine Quelltext-
         String-Checks (`readFileSync(...src/...)` statt Verhaltenstest) und
         ungekapselte Langzeit-Sleeps (`setTimeout` > 2000 ms) in Unit-Tests.
      4. `scripts/test/verify-matrix-self-check.mjs` verifiziert Schema-
         Integrität, alle Pfadregeln (inkl. Doc-Only = 0 Suites), Subsumption,
         Execution-Phasen, Budget-Band, Scope-Guard und echten Prozessgruppen-Abbruch.
      5. `.forgejo/workflows/ci.yml` konvergieren:
         - `checks`-Job ruft `bash scripts/test/run.sh --tier fast --tier contract --strict`
           (enthält damit künftig auch `data.validate`, `tooling.guard`,
           `matrix.self-check` und `test.quality-ratchet`!).
         - `postgresql-integration`-Job ruft
           `bash scripts/test/run.sh --suite database.postgresql --strict`.
      **Abnahme:**
      - `./scripts/pf test --list`, `./scripts/pf test --changed --dry-run --json`
        und `./scripts/pf test --files docs/architecture.md --dry-run` (0 Suites!)
        funktionieren deterministisch.
      - `./scripts/pf test --suite matrix.self-check --strict`,
        `./scripts/pf test --suite test.quality-ratchet --strict`,
        `./scripts/pf test --tier fast --tier contract --strict` und
        `node scripts/test/summarize-runs.mjs --write-report` sind grün.
      - Forgejo-CI (`checks`, `postgresql-integration`, `container`) läuft über
        `scripts/test/run.sh` grün durch.

---

## Phase M3 — Bleeding-Edge Linter, TypeScript 7 & Web-/Runtime-Stack

Ziel: Komplette Ablösung der langsamen ESLint-/minimatch-Altlasten, Umstellung
auf nativen Go-Typecheck (`TypeScript 7.0.2`), Next.js `16.5.0` inkl. React
Compiler, React `19.3.1`, Tailwind `4.3.5` und aktuelles gepinntes `yt-dlp`.

- [ ] **M3.1 — ESLint & `minimatch-compat` vollständig durch Oxlint `1.96.0` + `oxlint-tsgolint` & Prettier `3.10.2 --cache` ersetzen.**
      Voraussetzung: `M2.3`.
      Owner: `package.json`, `yarn.lock`, neu `.oxlintrc.json`,
      neu `scripts/tooling/run-oxlint-type-aware.mjs`, `scripts/tooling/lint.mjs`,
      `scripts/tooling/forbid-legacy-tooling.mjs`, `test-matrix/domains/quality.json`,
      `Dockerfile` (Zeile `COPY tools/minimatch-compat` entfernen), `.husky/pre-commit`.
      **Obsolete Dateien (im selben Cutover entfernen):** `eslint.config.mjs`,
      `tools/minimatch-compat/` (komplettes Verzeichnis), `.npmrc` (`install-links=true`).
      **Umsetzung:**
      1. `oxlint@^1.96.0`, `oxlint-tsgolint@7.0.2009`, `eslint-plugin-react-hooks@7.1.1`
         und `prettier@3.10.2` installieren; `eslint`, `eslint-config-next`,
         `eslint-config-prettier` und `minimatch` (lokaler Adapter) samt den
         4 dazugehörigen `resolutions` (`minimatch`, `minimatch-engine`,
         `cross-spawn`, `@next/eslint-plugin-next -> fast-glob`) vollständig
         entfernen.
      2. `.oxlintrc.json` erstellen mit aktivierten Built-in-Plugins `nextjs`,
         `react`, `typescript`, `import`, `jsx-a11y`, `unicorn`, `promise`,
         `node`, `vitest` sowie `eslint-plugin-react-hooks` via `jsPlugins`
         (analog Myoxus), mit sauberen Overrides für `tests/**`, `scripts/**`
         und generierte Verzeichnisse (`generated/**`, `.next/**`).
      3. `scripts/tooling/run-oxlint-type-aware.mjs` implementieren: führt
         `oxlint --type-aware` (mit `oxlint-tsgolint`) für echte Async-/Promise-
         Korrektheitsregeln (`typescript/no-floating-promises`,
         `typescript/return-await`, `typescript/await-thenable`,
         `typescript/no-misused-promises`) über `src/` und `tests/` aus; alle
         dabei aufgedeckten echten Bugs in Produkt- und Testcode kausal beheben.
      4. `scripts/tooling/lint.mjs` und `lint-staged` auf `oxlint` +
         `run-oxlint-type-aware.mjs` + `prettier --ignore-unknown --cache`
         (Repo-weit inkl. `src/`, `tests/`, `scripts/`, `test-matrix/`) umstellen;
         `forbid-legacy-tooling.mjs` um harte Verbote für `eslint`,
         `eslint-config-next` und `minimatch-compat` erweitern.
      **Abnahme:**
      - `./scripts/pf test --suite lint.oxlint --suite lint.type-aware --suite lint.format --suite tooling.guard --strict`
        läuft in **< 1,5 s** komplett grün.
      - `eslint.config.mjs`, `tools/minimatch-compat/` und `.npmrc` sind entfernt;
        `yarn npm audit --all --recursive --severity low` meldet **0 `minimatch`-/`eslint`-Advisories**.
      - Forgejo-CI (`checks` + `container`) grün.

- [ ] **M3.2 — TypeScript `7.0.2` (`tsgo`, nativ Go) einführen, `tsconfig.json` auf `ES2024` modernisieren & `tsx` ablösen.**
      Voraussetzung: `M3.1` (ESLint/`typescript-eslint` muss entfernt sein, da
      TypeScript 7 die alte JS-Compiler-API `lib/typescript.js` entfernt).
      Owner: `package.json`, `yarn.lock`, `tsconfig.json`,
      `scripts/tooling/typecheck.mjs`, `next.config.ts`, `src/**`, `tests/**`,
      `scripts/validate-data.ts`.
      **Umsetzung:**
      1. `typescript` auf `7.0.2` aktualisieren (`tsc --version` → `Version 7.0.2`);
         `tsconfig.json` modernisieren: `"target": "ES2024"`,
         `"lib": ["dom", "dom.iterable", "ES2024"]`,
         `"noFallthroughCasesInSwitch": true`, `"noImplicitOverride": true`,
         ohne TS-7-entfernte Legacy-Optionen (`baseUrl`, `moduleResolution: "node"`, etc.).
      2. Alle unter TypeScript 7.0.2 gemeldeten Typfehler im gesamten Repo
         kausal beheben (keine `as any`- oder `@ts-ignore`-Unterdrückungen).
      3. Prüfen, dass `next build` Typechecking nativ über die lokale TS-7-CLI
         ausführt (`experimental.useTypeScriptCli` falls nötig explizit prüfen).
      4. Nachweis prüfen, dass kein aktiver Codepfad mehr `tsx` benötigt
         (`validate-data.ts` & `worker-lease-fixture.ts` laufen direkt unter
         Node 26 Type-Stripping) — danach `tsx` aus `devDependencies` entfernen.
      **Abnahme:**
      - `yarn exec tsc --version` gibt `Version 7.0.2` aus; `./scripts/pf typecheck`
        läuft in **< 0,5 s** fehlerfrei.
      - `./scripts/pf test --tier fast --tier contract --strict` und
        `./scripts/pf build` sind grün; `tsx` hat keine verbleibenden Consumer.

- [ ] **M3.3 — Next.js `16.5.0` + React Compiler (`reactCompiler: true`), React `19.3.1`, Tailwind CSS `4.3.5`, UI-Deps & `yt-dlp`-Pin aktualisieren.**
      Voraussetzung: `M3.2`.
      Owner: `package.json`, `yarn.lock`, `next.config.ts`, `postcss.config.mjs`,
      `src/app/globals.css`, `src/app/**/*.tsx`, `src/components/**/*.tsx`,
      `src/server/ytdlp-release.json`, `Dockerfile`, `scripts/tooling/forbid-legacy-tooling.mjs`.
      **Obsolete Dateien (im selben Cutover entfernen):** `tailwind.config.ts`
      (ungenutzte Tailwind-v3-Altlast — `globals.css` nutzt bereits CSS-first
      `@import "tailwindcss"` + `@theme inline`), `autoprefixer`-Dependency.
      **Umsetzung:**
      1. Alle Next.js-Pakete auf **`16.5.0`** synchronisieren (`next@16.5.0`,
         `@next/env@16.5.0`); `react@19.3.1`, `react-dom@19.3.1`,
         `@types/react@19.3.3`, `@types/react-dom@19.3.0` und
         `babel-plugin-react-compiler@1.0.0` installieren.
      2. `next.config.ts` modernisieren: `reactCompiler: true` aktivieren,
         `experimental: { turbopackFileSystemCacheForBuild: true, agentUpgrade: false }`
         setzen (`output: "standalone"` und `outputFileTracingIncludes` behalten).
      3. `tailwindcss@4.3.5` und `@tailwindcss/postcss@4.3.5` aktualisieren;
         totes `autoprefixer` und `tailwind.config.ts` entfernen; `forbid-legacy-tooling.mjs`
         sichert gegen Rückfall.
      4. Aktuelle UI- und Runtime-Dependencies sauber anheben:
         `@radix-ui/react-{alert-dialog,dialog,slot,tabs}`, `tailwind-merge@^3.7`,
         `lru-cache@^11.5`, `zod@4.6.7`, `lucide-react@^1.88` (alle Icon-Imports
         in `src/` auf etwaige 1.x-Umbenennungen prüfen und anpassen).
      5. `Dockerfile`: BuildKit-Cache-Mount für `.next/cache` im `builder`-Stage
         ergänzen; `src/server/ytdlp-release.json` auf das aktuelle stabile
         `yt-dlp`-Release inkl. verifizierter SHA-256-Prüfsummen für alle 6
         Plattform-Assets aktualisieren (`ffmpeg 9.0.2` in `docker/media-tools/APKBUILD`
         inkl. RTSP-CVE-Prüfung bleibt erhalten).
      6. Oxlint `react-hooks-js`-Regeln gegen den React Compiler laufen lassen
         und etwaige Compiler-Inkompatibilitäten in React-Komponenten sauber
         auflösen.
      **Abnahme:**
      - `./scripts/pf test --tier fast --tier contract --strict` und
        `./scripts/pf build` sind grün (ohne Security-/AgentUpgrade-Abbruch!).
      - **Desktop-only Visual-QA (`pingufunk-visual-qa`)** gegen das tatsächlich
        ausgelieferte Next-16.5-/React-Compiler-Bundle auf `/`, `/search`,
        `/movies`, `/shows`, `/downloads`, `/rulesets`, `/logs`, `/settings`,
        `/setup` (Maus-Interaktion + Tastatur-Texteingabe, Matched Screenshots,
        0 Konsolen- oder Hydration-Fehler).
      - Forgejo-CI (`checks`, `postgresql-integration`, `container` inkl.
        `yt-dlp`-Checksum & `media-container-smoke`) läuft grün durch.

---

## Phase M4 — Prisma `7.10.1` Cutover (Rust-freier Client & Driver Adapters)

Ziel: Ablösung der ~158 MB schweren Prisma-6-Rust-Query-Engines und letzten
`@prisma/config`-Overrides (`deepmerge-ts`, `effect`) durch den reinen
TypeScript-Client von Prisma `7.10.1` mit expliziten Driver Adapters für beide
gleichwertigen Backends (PostgreSQL 18 & SQLite) — strikt isoliert als eigener
Meilenstein.

- [ ] **M4.1 — Prisma `7.10.1` (`prisma-client`), `prisma.config.ts`, Driver Adapters (`@prisma/adapter-pg`, `@prisma/adapter-better-sqlite3`) und gemeinsame Client-Factory einführen.**
      Voraussetzung: `M3.3` (stabiler Node-26-/Yarn-4-/TS-7-/Next-16.5-Stand).
      Owner (vollständige Consumer-Liste ab `50d9e1b`):
      - Schema & Konfiguration: `prisma/schema.prisma`,
        `prisma/legacy/sqlite/schema.prisma`, neu `prisma.config.ts`,
        neu `prisma/legacy/sqlite/prisma.config.ts`, `package.json`, `yarn.lock`.
      - Zentrale Factory & App-Consumer: neu `scripts/create-prisma-client.mjs`,
        `src/lib/db.ts`, `src/catalogue/store-pg.ts`, `src/services/download.ts`,
        `next.config.ts`.
      - Runtime- & Migrations-Skripte: `scripts/generate-database-clients.mjs`,
        `scripts/database-migrate.mjs`, `scripts/download-directories.mjs`,
        `scripts/check-postgresql-schema.mjs`, `scripts/postgresql-prepare.mjs`,
        `scripts/postgresql-import.mjs`, `scripts/postgresql-migration-cli.mjs`,
        `scripts/postgresql-preflight.mjs`.
      - Tests & Container-Smokes: `src/lib/db-schema.test.ts`,
        `tests/integration/postgresql-schema-catalog.test.ts`,
        `tests/integration/postgresql-{rule-identity,write-boundary,reconnect,import,prepare,runtime}.test.ts`,
        `scripts/media-container-contract.mjs`, `scripts/programme-arr-smoke.mjs`,
        `scripts/youtube-arr-smoke.mjs`, `scripts/postgresql-container-smoke.sh`,
        `scripts/test/run-postgresql-suite.sh`.
      - Container: `Dockerfile`, `.dockerignore`.
      **Umsetzung:**
      1. `@prisma/client@7.10.1`, `prisma@7.10.1`, `@prisma/adapter-pg@7.10.1`,
         `@prisma/adapter-better-sqlite3@7.10.1`, `pg` (`@types/pg`) und
         `better-sqlite3` installieren; die letzten Prisma-6-`resolutions`
         (`@prisma/config -> deepmerge-ts & effect`) entfernen.
      2. Beide Schemata auf Prisma 7 umstellen (ohne jede fachliche
         Tabellen-/Spaltenänderung!): `url = env("DATABASE_URL")` aus beiden
         `datasource`-Blöcken entfernen, `generator client` auf
         `provider = "prisma-client"` mit explizitem Output
         (`../generated/postgresql` bzw. `../../../generated/sqlite`) umstellen;
         zugehörige `prisma.config.ts`-Dateien für beide Migrationsketten
         anlegen (`prisma/migrations` vs. `prisma/legacy/sqlite/migrations`).
      3. Zentrale Factory `scripts/create-prisma-client.mjs` erstellen (einziger
         Owner für `PrismaPg` + `PrismaBetterSqlite3`, inkl. expliziter
         Verbindungs-/Pool-Timeouts und Secret-freier Fehlerbehandlung);
         `src/lib/db.ts`, `src/catalogue/store-pg.ts`, `src/services/download.ts`,
         alle 5 `scripts/postgresql-*.mjs` / `check-postgresql-schema.mjs` /
         `download-directories.mjs` sowie die 4 Container-Smoke-Skripte
         (`media-container-contract.mjs`, `programme-arr-smoke.mjs`,
         `youtube-arr-smoke.mjs`, `postgresql-container-smoke.sh`) und alle
         PG-Tests auf diese gemeinsame Factory bzw. die neuen Client-Outputs
         umstellen.
      4. `scripts/generate-database-clients.mjs` und `scripts/database-migrate.mjs`
         an die Prisma-7-CLI (`--config`) anpassen; `src/lib/db-schema.test.ts`
         bewahrt die volle 12-Modelle-SQLite↔15-Modelle-PG-Paritätsprüfung unter
         Prisma 7 (ohne Abschwächung!).
      5. `next.config.ts`, `Dockerfile` und `.dockerignore` anpassen:
         - Native `better-sqlite3`-Kompilierung bzw. Prebuild für Alpine `musl`
           (Node-26 ABI 147) im `deps`-Stage sicherstellen (`python3`/`make`/`g++`
           nur im `deps`-Stage, niemals im `runner`!).
         - `next.config.ts`: `serverExternalPackages` für `better-sqlite3` / `pg`
           und `outputFileTracingIncludes` für `generated/{sqlite,postgresql}`
           sauber konfigurieren.
         - `Dockerfile`: `runner`-Stage kopiert `generated/` und
           `scripts/create-prisma-client.mjs`, aber **keine** Prisma-6-
           `node_modules/.prisma`-Rust-Engines mehr.
      **Abnahme:**
      - `yarn npm audit --all --recursive --severity low` meldet **0 Vulnerabilities**
        und `package.json` enthält **0 Legacy-Overrides/Resolutions**.
      - `./scripts/pf test --tier fast --tier contract --strict` und
        `./scripts/pf build` laufen lokal grün.
      - Forgejo-CI (`checks`, `postgresql-integration`, `container`) ist grün;
        Verifikation im `runner`-Image beweist: kein `libquery_engine*`-Binary
        mehr enthalten, deutlich kleineres Image, `catalogue.sqlite` (`node:sqlite`)
        und Haupt-DB funktionieren auf beiden Backends.
      - Manueller Forgejo-Workflow `Pingufunk extended integration`
        (`integration.yml` inkl. SQLite→PG-TLS-Migration, Post-Write-Rollback
        und Arr-Smokes auf SQLite & PostgreSQL 18) läuft vollständig grün.

---

## Phase M5 — Dokumentation, Skills & Finale Laufzeit-Baselines

Ziel: Arbeitsregeln, Skills und Entwickler-Dokumentation vollständig auf die
neue Plattform umschalten und die tatsächlich gemessenen Vorher-/Nachher-
Laufzeiten als verbindliche Budgets in `test-matrix/runtime-budgets.json`
einfrieren.

- [ ] **M5.1 — `AGENTS.md`, Projekt-Skills, `docs/` und gemessene Runtime-Budgets finalisieren.**
      Voraussetzung: `M4.1`.
      Owner: `AGENTS.md`, `.agents/skills/pingufunk-test-gates/SKILL.md`,
      `.agents/skills/pingufunk-dev-runtime/SKILL.md`,
      `.agents/skills/pingufunk-dependency-review/SKILL.md`,
      `.agents/skills/pingufunk-postgresql-migration/SKILL.md`,
      `.agents/skills/pingufunk-agentic-todo-authoring/SKILL.md`,
      `docs/agent-workflow.md`, `docs/ci-release.md`, `docs/database.md`,
      `docs/architecture.md`, `CONTRIBUTING.md`,
      `test-matrix/runtime-budgets.json`.
      **Umsetzung:**
      1. `AGENTS.md`, `CONTRIBUTING.md` und alle betroffenen Skills auf
         `./scripts/pf`, `yarn@4.19.0`, `test-matrix/`, `vitest@5`, `oxlint` +
         `oxlint-tsgolint`, `TypeScript 7`, `Node 26 LTS`, `Next 16.5` (mit
         React Compiler) und `Prisma 7` aktualisieren; historische Verweise auf
         `npm ci`, `eslint`, Node 24 und `minimatch-compat` bereinigen.
      2. `docs/ci-release.md`, `docs/database.md` und `docs/agent-workflow.md`
         auf die neuen Matrix-Workflows, Prisma-7-Driver-Adapter und den
         tatsächlichen Docker-Image-Aufbau aktualisieren.
      3. Repräsentative lokale & CI-Läufe über `node scripts/test/summarize-runs.mjs`
         auswerten und die final gemessenen Baselines/Warn-/Strict-Budgets in
         `test-matrix/runtime-budgets.json` festschreiben.
      **Abnahme:**
      - Alle internen Markdown-Links in `AGENTS.md`, `docs/`, `todo/` und
        `.agents/skills/` zeigen auf existierende Dateien.
      - `./scripts/pf test --suite matrix.self-check --suite tooling.guard --strict`
        ist grün; `git diff --check` ist sauber.

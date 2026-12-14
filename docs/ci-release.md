# CI und öffentlicher Export

Das eigene Forgejo-Repository ist die Entwicklungsquelle; GitHub (`superions/pingufunk`)
ist ausschließlich ein schreibgeschützter Fast-Forward-Export des öffentlichen
Quellcodes. Dependency-Updates (inkl. Sicherheitsupdates) laufen ausschließlich
über Forgejo; Dependabot-PRs und direkte Merges auf GitHub sind deaktiviert.
Themenzweige laufen durch die Forgejo-CI, ohne GitHub oder GHCR zu verändern. Der Runner verwendet einen Build-Cache, Node 26 LTS mit Yarn `4.19.0`
(`scripts/tooling/verify-toolchain.sh`, `yarn install --immutable`) sowie ausschließlich
eigene Testcontainer, synthetische Dateien und temporäre Datenbanken. Die
Codeprüfung (`scripts/test/run.sh --tier fast --tier contract --strict`),
PostgreSQL-Tests (`scripts/test/run.sh --suite database.postgresql --strict`)
und der mehrstufige Docker-Image-Build (`deps`, `media-tools`, `migrator`,
`builder`, `runner`) laufen parallel. Der `builder`-Stage nutzt BuildKit-Cache-Mounts
für Yarn und `.next/cache`; `runner`- und `migrator`-Images enthalten weder
Paketmanager (`npm`, `npx`, `yarn`, `corepack`, `/app/.yarn`) noch
Prisma-6-Rust-Query-Engines (`libquery_engine*`). Der `runner`-Stage liefert
ausschließlich die Next-16.5-Standalone-Ausgabe, die Rust-freien generierten
Prisma-7-Clients (`generated/`), die Laufzeit-Adapter (`@prisma/adapter-pg`,
`@prisma/adapter-better-sqlite3`) und die geprüften Container-Skripte
(`/app/scripts/...`) aus. Der Image-Build enthält den Produktbuild; ein zweiter
Build außerhalb des Containers entfällt.
Der vorgeschaltete `scope`-Job (`scripts/ci-detect-scope.mjs`) klassifiziert
jeden Push fail-open in drei Stufen (`runtime_changed`, `db_changed`,
`core_changed`, immer fail-open bei abgebrochenem oder ungeprüftem Vorgänger-Lauf):

- **Reine Doku-/Planungs-/Skill-Änderungen** (`runtime_changed=false`):
  nur `checks` und auf `main` `release` (ausschließlich GitHub-Export, ~55–60 s).
- **Normale Runtime-/UI-/Container-Änderungen** (`runtime_changed=true`,
  `db_changed=false`, inklusive `Dockerfile`, `ci.yml`, `package.json`-Skripte,
  reine UI-Komponenten, Matching-Regeln, reine Source-Parser wie
  `src/sources/arte/index.ts` oder `src/sources/zdf/document.ts`,
  nicht-DB-`src/server/*`-Dateien wie `ffmpeg.ts` und `download-transfer.ts`
  sowie den rein SQLite-spezifischen Test `tests/integration/sqlite-runtime.test.ts`):
  `checks` und `container-build` (Docker-Build, Tooling-Prüfung,
  6-s-Auto-Migrate-/Download-/Restart-/`SIGTERM`-Smoke über
  `scripts/ci-fast-container-smoke.sh`) laufen **parallel**; auf `main` folgt
  danach nur noch `release` (GitHub-Export + lokaler GHCR-Publish der exakt
  geprüften `tested_image_id` ohne 275-MB-Artifact-Transfer, ~60 s gesamt).
- **Datenbank-/Prisma-/Store-/Lockfile-Änderungen** (`db_changed=true`, u. a.
  `prisma/**`, `prisma.config.*`, `yarn.lock`, `src/lib/{prisma,database,db,write-gate}*`,
  `src/catalogue/{store-pg,types}.ts`, `src/sources/enrichment-store.ts`,
  `src/inventory/{store,sync}.ts`, `src/metadata/{series,movies,arr-bridge,category}.ts`,
  `src/downloads/{queue-read,queue-mutations,history,categories,enqueue-intent,job-diagnostics}.ts`,
  `src/orchestration/youtube/registry-store.ts`, `src/server/worker/**`,
  `src/server/{worker-lease,runtime-readiness,history-retention}.ts`,
  `src/app/api/cache/route.ts`, DB-/PG-Skripte sowie alle PostgreSQL- und
  Dual-Backend-Integrationstests unter `tests/integration/` außer
  `sqlite-runtime.test.ts`): zusätzlich läuft `postgresql-integration`
  **parallel** zu `checks` und `container-build`; `release` veröffentlicht erst
  nach erfolgreichem Abschluss aller drei Jobs und räumt das temporäre
  Lauf-Image-Tag bei jedem Ausgang (auch bei Fehlschlag oder Abbruch) sauber
  auf.

`container-build` kommt ohne separates Host-`yarn install` aus, `media-tools`
baut auf `alpine:3.25` entkoppelt von Node-Patch-Releases und `builder` erbt
`node_modules` direkt von `deps`. Überholte Läufe desselben Branches (inkl.
`main`) werden per `cancel-in-progress: true` sofort abgebrochen.

Die ausführlichen nativen Arr-, Qualitäts-, Cold-Search-, TLS-PostgreSQL-18- und
SQLite-Container-Prüfungen laufen im manuell startbaren Workflow
`Pingufunk extended integration` (`.forgejo/workflows/integration.yml`) mit
wählbarem `suite`-Filter (`all`, `arr`, `media`, `database`, `canary`) über einen
4-Slot-Parallel-Runner (`scripts/run-integration-suites.sh`): alle 8
Rendition-/Audio-/TBA-/Konflikt-Varianten laufen auf einem gemeinsamen Arr-Stack
ohne Cooldown-Wartezeit (`scripts/rendition-quality-arr-smoke.mjs`), und die
DB- sowie Arr-Smokes laufen parallel (~2–3 Min komplett statt >25 Min seriell).
Die optionale `canary`-Stufe führt ohne Docker-Build oder Arr-Images rein
manuell `./scripts/pf canary-sources` gegen die Sender-Module aus (blockiert
niemals `ci.yml` oder Releases; ein automatischer `schedule`-Cron ist bewusst
nicht aktiviert und bedarf einer ausdrücklichen Nutzerfreigabe).

Nach erfolgreichem Lauf eines aktuellen `main`-Commits führt die CI zwei Schritte
aus:

1. Sie überträgt genau diesen Commit per normalem Fast-Forward auf GitHub.
   Ein zwischenzeitlich geänderter Forgejo-Stand oder ein abweichendes öffentliches
   `main` stoppt den Export. Forgejos Push-Spiegelung wird nicht verwendet, da
   sie bestehende öffentliche Historie überschreiben kann.
2. Sie prüft Prüfsumme, Plattform, Quellrevision und Image-ID des im selben Lauf
   getesteten Images und veröffentlicht es als
   `ghcr.io/superions/pingufunk:sha-<voller-commit>` sowie `:main`. Vor dem
   Push prüft die CI, ob das SHA-Tag bereits ein anderes Image bezeichnet; ein
   Konflikt stoppt den Lauf. Diese CI ist der vorgesehene einzige Schreiber.
   Registry-Digest und Image-ID sind verschiedene Kennungen. `main` ist beweglich;
   für einen unveränderlichen Bezug eignet sich der ausgegebene Registry-Digest.

Der GitHub-Deploy-Schlüssel ist auf das öffentliche Repository begrenzt; sein
privater Teil und das GHCR-Paket-Token liegen ausschließlich als Secrets in
Forgejo. Das GHCR-Token benötigt `write:packages`. Zugangsdaten gehören weder in
Git noch in Protokolle. Das Image wird nicht auf dem Mac gebaut. Eine
Veröffentlichung startet keinen Produktivrollout und verändert keine
Sonarr-Einstellungen, Datenbanken oder Medien.

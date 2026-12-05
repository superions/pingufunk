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
  nur `checks` und auf `main` `export-public-source` (~45–60 s).
- **Normale Runtime-/UI-/Source-Änderungen** (`runtime_changed=true`,
  `db_changed=false`, `core_changed=false`): `checks`, Docker-Build,
  Tooling-Prüfung, schneller Boot-/Download-/Restart-/`SIGTERM`-Smoke
  (`scripts/ci-fast-container-smoke.sh`, ~15 s) sowie auf `main` direkter
  GitHub-Export und lokaler GHCR-Publish ohne 275-MB-Artifact-Transfer (~90 s).
- **Kern-/Protokoll-/DB-Änderungen** (`core_changed=true` / `db_changed=true`):
  zusätzlich `postgresql-integration` (bei `db_changed=true`) und der 3-fach
  parallele Kern-Smoke (`media-container-smoke.sh` mit parallelem SQLite/PG 18
  sowie `tv-delivery-arr-smoke.mjs` direkt und via Prowlarr mit 2×5
  Multi-Season-Episoden).

Der `container-and-release`-Job kommt ohne separates Host-`yarn install` aus
(XML-Prüfung nutzt das gebaute `migrator`-Image), `media-tools` baut auf
`alpine:3.25` entkoppelt von Node-Patch-Releases und `builder` erbt
`node_modules` direkt von `deps`. Überholte Läufe desselben Branches (inkl.
`main`) werden per `cancel-in-progress: true` sofort abgebrochen.

Die ausführlichen nativen Arr-, Qualitäts-, Cold-Search-, TLS-PostgreSQL-18- und
SQLite-Container-Prüfungen laufen im manuell startbaren Workflow
`Pingufunk extended integration` (`.forgejo/workflows/integration.yml`) mit
wählbarem `suite`-Filter (`all`, `arr`, `media`, `database`) über einen
4-Slot-Parallel-Runner (`scripts/run-integration-suites.sh`): alle 8
Rendition-/Audio-/TBA-/Konflikt-Varianten laufen auf einem gemeinsamen Arr-Stack
ohne Cooldown-Wartezeit (`scripts/rendition-quality-arr-smoke.mjs`), und die
DB- sowie Arr-Smokes laufen parallel (~2–3 Min komplett statt >25 Min seriell).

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

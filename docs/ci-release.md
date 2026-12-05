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
Vor einer Veröffentlichung prüfen isolierte Tests SQLite und PostgreSQL sowie
die Wiederentdeckung alter Folgen direkt und über Prowlarr **3-fach parallel**
(`media-container-smoke.sh` mit parallelen SQLite-/PostgreSQL-Containern sowie
`direct` und `forwarded` ohne ungenutztes Radarr, mit lokalem Image-Cache-Check
und gebündelter Dateiprüfung). Der `container`-Job kommt ohne separates
Host-`yarn install` aus (XML-Prüfung nutzt bei fehlendem lokalem `node_modules`
das gebaute `migrator`-Image), `media-tools` baut auf `alpine:3.25` entkoppelt
von Node-Patch-Releases und `builder` erbt `node_modules` direkt von `deps`.
Der vorgeschaltete `scope`-Job (`scripts/ci-detect-scope.mjs`) überspringt
`postgresql-integration`, `container` und `publish-ghcr` ausschließlich bei
reinen Doku-/Planungs-/Skill-Änderungen mit nachweislich bestandenem
Vorgänger-CI-Lauf (fail-open bei abgebrochenen oder ungeprüften Vorgängern);
`checks` und auf `main` `export-public-source` laufen immer. Überholte Läufe
desselben Branches (inkl. `main`) werden per `cancel-in-progress: true` sofort
abgebrochen, damit keine veralteten Commits die Runner-Queue blockieren.

Die ausführlichen nativen End-to-End-Import-, Qualitäts-, TLS-PostgreSQL-18-Migrations-
und SQLite-Containerprüfungen laufen als manuell startbarer Forgejo-Workflow
`Pingufunk extended integration` (`.forgejo/workflows/integration.yml`) direkt
gegen das aktuelle `HEAD`-Image (`runner` + `migrator`, ohne historische
Node-24-Rollback-Image-Builds). Sie laufen nicht bei jedem Push und blockieren
den schnellen Veröffentlichungsweg nicht. Bei Änderungen an den jeweils
betroffenen Verträgen werden sie gezielt ausgeführt und ihre Ergebnisse geprüft.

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

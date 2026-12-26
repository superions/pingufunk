# Datenbank-Architektur & Betrieb (SQLite & PostgreSQL)

SQLite und PostgreSQL sind gleichwertig unterstützt, ohne fachlich bevorzugten
Standard. Ohne PostgreSQL-Konfiguration wird SQLite verwendet. Eine fehlerhafte,
leere oder widersprüchliche Konfiguration sowie ein Verbindungsfehler wechseln
**niemals** stillschweigend das Datenbankbackend.

## Provider-Auswahl & Secrets

- Der Provider wird aus der validierten `DATABASE_URL` bzw. der aufgelösten
  Secretdatei `DATABASE_URL_FILE` bestimmt: `file:` wählt SQLite,
  `postgres:`/`postgresql:` wählen PostgreSQL.
- Ein explizites `DATABASE_PROVIDER` (`sqlite` | `postgresql`) dient als
  Konsistenzprüfung und muss zur URL passen; Widersprüche brechen ab.
- Aufgelöste Verbindungs-URLs sind Secrets und werden weder geloggt noch als
  Prozessargument ausgegeben.
- Beide Rust-freien Prisma-7-Clients (`prisma-client`, gepinnte Version `7.10.1`)
  samt zugehöriger DMMF-Snapshots (`generated/{postgresql,sqlite}/dmmf.json`)
  werden bei `yarn install --immutable` über `scripts/generate-database-clients.mjs`
  erzeugt. Die zentrale Client-Factory `scripts/create-prisma-client.mjs` kapselt
  beide Driver Adapters (`@prisma/adapter-pg` über `pg` und
  `@prisma/adapter-better-sqlite3` über `better-sqlite3`) inklusive begrenzter
  Pool-/Query-Timeouts und Secret-freier Fehlerbehandlung.
- Migrationsketten und Prisma-7-Konfigurationen sind strikt getrennt und append-only:
  - PostgreSQL: `prisma.config.ts` + `prisma/schema.prisma` + `prisma/migrations/`
  - SQLite: `prisma/legacy/sqlite/prisma.config.ts` + `prisma/legacy/sqlite/schema.prisma` + `prisma/legacy/sqlite/migrations/`
    Historische SQLite-SQL bleibt unverändert und wird niemals gegen PostgreSQL
    ausgeführt.

## Operative Modelle vs. rekonstruierbare Caches/Snapshots

- **Operative Modelle (Teil der SQLite→PostgreSQL-Datenübernahme):**
  `TvdbSeries`, `TvdbEpisode`, `Download`, `EnqueueIntent`, `Config`,
  `GeneratedRuleset`, `TopicCategory`.
- **Rekonstruierbare Caches & Snapshots (bauen sich nach Wechsel/Neustart selbst
  auf, kein verpflichtender Migrationsinhalt):**
  `TmdbMovie`, `ArrSeries`, `ArrEpisode`, `ArrMovie`, `SourceEnrichment`,
  sowie der lokale Mediathek-Katalog:
  - **SQLite:** separate Datei `catalogue.sqlite` neben der Haupt-DB
    (`node:sqlite` + WAL + `FTS5` + B-Tree-Indizes auf `url_video_hd`/`url_video`/`url_video_low`),
    damit große Importe `Download`/`Config` nicht sperren und Video-URL-Lookups
    ohne Full-Table-Scan laufen.
  - **PostgreSQL:** PG-only Tabellen `CatalogueItem` + `CatalogueSyncState`
    mit deutschem GIN-Volltextindex, feldgebundenem SQL-Pushdown sowie
    B-Tree-Indizes auf `urlVideoHd`/`urlVideo`/`urlVideoLow` (ohne DB-Trigger,
    ohne Autoincrement-Sequenzen; identische Sanitization & deterministische
    Lookup-Sortierung auf beiden Backends).
- Alle neuen Cache-/Snapshot-Tabellen verwenden natürliche Primärschlüssel
  (keine Autoincrement-Sequenzen), um Sequenz-Drift zu vermeiden.

## Lokale Entwicklung & Migration

```sh
yarn install --immutable
mkdir -p prisma/data
./scripts/pf db:migrate
./scripts/pf dev
```

`db:migrate` erstellt bei Bedarf exklusiv eine leere SQLite-Datei und führt die
versionierte Migrationskette aus. Reguläre App-Starts führen keine DDL aus.
PostgreSQL startet standardmäßig im Schreibstopp (`PINGUFUNK_WRITES_ENABLED=0`),
SQLite schreibend; der Schalter ist explizit überschreibbar.

## PostgreSQL mit oder ohne TLS

Der Transport wird einheitlich über die geschützte URL festgelegt:
`sslmode=require` verlangt TLS, `sslmode=disable` wählt ausdrücklich Klartext.
`sslmode=prefer` ist für einen kontrollierten Cutover unzulässig, da Prisma auf
Klartext zurückfallen kann.

## Optionaler SQLite→PostgreSQL-Cutover & Rollback-Grenze

Ein produktiver Datenbankwechsel bleibt separat freigabepflichtig:

1. Schreibstopp am aktiven SQLite-Writer, konsistentes Backup, Integritäts- und
   FK-Prüfung (`scripts/check-sqlite-schema.mjs` / `scripts/postgresql-preflight.mjs`).
2. Zielschema über den offiziellen Migrator anlegen (kein `db push`, kein `migrate reset`).
3. Typisierter, read-only Import der operativen Modelle (`scripts/postgresql-import.mjs`)
   inkl. nativer PostgreSQL-Sequenz-Synchronisation und semantischer
   Roundtrip-Verifikation (`scripts/postgresql-verify.mjs`).
4. Kontrollierter Start im Schreibstopp (`PINGUFUNK_WRITES_ENABLED=0`),
   anschließende explizite Schreibfreigabe.
5. **Rollback-Grenze:** Vor dem ersten PostgreSQL-Schreibzugriff kann der
   unveränderte SQLite-Bestand unmittelbar zurückkehren. Nach dem ersten
   PostgreSQL-Write ist der alte SQLite-Snapshot veraltet.
6. **Optionaler Rücktransfer PG→SQLite (ehem. `P11.9`):** Bewusst zurückgestellte
   Option. Falls jemals eine Rückkehr nach aktiven PG-Writes gewünscht ist,
   erfordert sie vorab einen eigenen, getesteten, semantisch verlustfreien
   Export/Import — niemals stille Umschaltung oder Datenverlust.

## Reproduzierbare Prüfung

```sh
./scripts/pf test --tier fast --tier contract --strict
./scripts/pf test --suite database.postgresql --strict
```

Tests laufen ausschließlich gegen disposable lokale SQLite-Dateien und
disposable `postgres:18-alpine`-Container auf Loopback mit synthetischen Daten.

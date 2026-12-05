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
- Beide Prisma-Clients (gepinnte Version `6.19.3`) werden bei `npm ci` über
  `scripts/generate-database-clients.mjs` erzeugt.
- Migrationsketten sind strikt getrennt und append-only:
  - PostgreSQL: `prisma/schema.prisma` + `prisma/migrations/`
  - SQLite: `prisma/legacy/sqlite/schema.prisma` + `prisma/legacy/sqlite/migrations/`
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
    (`node:sqlite` + WAL + `FTS5`), damit große Importe `Download`/`Config`
    nicht sperren.
  - **PostgreSQL:** PG-only Tabellen `CatalogueItem` + `CatalogueSyncState`
    mit deutschem GIN-Volltextindex (ohne DB-Trigger, ohne Autoincrement-Sequenzen).
- Alle neuen Cache-/Snapshot-Tabellen verwenden natürliche Primärschlüssel
  (keine Autoincrement-Sequenzen), um Sequenz-Drift zu vermeiden.

## Lokale Entwicklung & Migration

```sh
npm ci
mkdir -p prisma/data
npm run db:migrate
npm run dev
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
   FK-Prüfung (`scripts/sqlite-preflight.mjs` / `scripts/postgresql-preflight.mjs`).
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
npm test
npm run test:pg
```

Tests laufen ausschließlich gegen disposable lokale SQLite-Dateien und
disposable `postgres:18-alpine`-Container auf Loopback mit synthetischen Daten.

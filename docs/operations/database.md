# Datenbankbetrieb, Migration & Backup (SQLite & PostgreSQL 18)

SQLite und PostgreSQL 18 werden in Pingufunk gleichwertig unterstützt, ohne
bevorzugtes Produktbackend. Ohne PostgreSQL-Konfiguration wird SQLite gewählt.
Eine fehlerhafte, leere oder widersprüchliche Konfiguration sowie ein
Verbindungsfehler führen **niemals** zu einem stillen Backend-Wechsel.

---

## 1. Provider-Auswahl, URL-Regeln & Secrets

- Der Provider wird deterministisch aus `DATABASE_URL` bzw. der aufgelösten
  Secret-Datei `DATABASE_URL_FILE` abgeleitet:
  - `file:` → **SQLite** (relative Pfade lösen historisch gegen `prisma/` auf;
    `:memory:` und `file://` werden abgelehnt)
  - `postgres:` / `postgresql:` → **PostgreSQL**
- Ein optionales `DATABASE_PROVIDER` (`sqlite` | `postgresql`) dient als strikte
  Zusicherung und bricht bei Abweichung von der URL sofort ab.
- Niemals `DATABASE_URL` und `DATABASE_URL_FILE` gleichzeitig setzen.
- Aufgelöste Verbindungs-URLs sind Secrets: sie werden niemals geloggt,
  gedruckt oder als Prozessargument weitergereicht.

### Validierte PostgreSQL-URL-Parameter (`scripts/database-config.mjs`)

| Parameter          | Default  | Erlaubter Bereich / Regel                                                                                  |
| ------------------ | -------- | ---------------------------------------------------------------------------------------------------------- |
| `connection_limit` | `5`      | Ganzzahl `1..20` (einmalig)                                                                                |
| `connect_timeout`  | `5`      | Ganzzahl `1..30` Sekunden                                                                                  |
| `pool_timeout`     | `10`     | Ganzzahl `1..60` Sekunden                                                                                  |
| `socket_timeout`   | `30`     | Ganzzahl `1..120` Sekunden (setzt clientseitiges `query_timeout` und serverseitiges `statement_timeout`)   |
| `sslmode`          | (leer)   | `disable`, `prefer`, `require`, `verify-ca` oder `verify-full` (Migration-Cutover ohne `prefer`)           |
| `sslrootcert`      | (leer)   | Optionaler absoluter Pfad zu einer regulären Nicht-Symlink-CA-PEM-Datei (unzulässig mit `sslmode=disable`) |
| `schema`           | `public` | Nicht leer, einmalig (`[A-Za-z_][A-Za-z0-9_]*` in `scripts/database-auto-migrate.mjs`)                     |
| `pgbouncer`        | (leer)   | Nur ungesetzt oder `false`; `pgbouncer=true` wird abgelehnt                                                |

> **TLS-Hinweis:** Für kontrollierte Cutovers immer `sslmode=verify-full`,
> `sslmode=verify-ca`, `sslmode=require` (TLS) oder `sslmode=disable`
> (expliziter Klartext im isolierten Netz) setzen. `sslmode=prefer` ist für
> Cutovers unzulässig, da der Client still auf Klartext zurückfallen kann.

### SQLite-Laufzeit-PRAGMAs (`scripts/create-prisma-client.mjs`)

Jede Prisma-SQLite-Verbindung aktiviert lesesicher `PRAGMA foreign_keys = ON`,
`PRAGMA temp_store = MEMORY` und `PRAGMA cache_size = -16384`. Im Schreibmodus
(`PINGUFUNK_WRITES_ENABLED !== "0"`) werden zusätzlich `PRAGMA journal_mode = WAL`
und `PRAGMA synchronous = NORMAL` gesetzt; auf Read-Only-Mounts oder im
Wartungsmodus (`PINGUFUNK_WRITES_ENABLED=0`) werden keine schreibenden PRAGMAs
ausgeführt.

### PostgreSQL-Rolle & Zieldatenbank vorbereiten (Least Privilege)

```sql
CREATE ROLE pingufunk_app LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE PASSWORD '<starkes-passwort>';
CREATE DATABASE pingufunk OWNER pingufunk_app;
```

---

## 2. Operative Modelle vs. rekonstruierbare Caches

Pingufunk verwendet zwei strikt getrennte, append-only Prisma-7-Migrationsketten
(ohne Rust-Query-Engines, über `@prisma/adapter-better-sqlite3` bzw.
`@prisma/adapter-pg`):

- **PostgreSQL:** `prisma.config.ts` + `prisma/schema.prisma` + `prisma/migrations/`
- **SQLite:** `prisma/legacy/sqlite/prisma.config.ts` +
  `prisma/legacy/sqlite/schema.prisma` + `prisma/legacy/sqlite/migrations/`

### Operative Modelle (Bestandteil von Backup & SQLite→PostgreSQL-Migration)

`TvdbSeries`, `TvdbEpisode`, `Download`, `EnqueueIntent`, `Config` (inkl. des
exklusiven Worker-Leases unter Schlüssel `internal.workerLease.v1`),
`GeneratedRuleset`, `TopicCategory`. Auf PostgreSQL existiert zusätzlich die
PG-only-Tabelle `MigrationCheckpoint` zur Markierung des ersten
Anwendungs-Schreibzugriffs.

### Rekonstruierbare Caches & Snapshots (bauen sich selbstständig neu auf)

- `TmdbMovie`, `ArrSeries`, `ArrEpisode`, `ArrMovie`, `SourceEnrichment`,
  `ActivityEvent` (persistentes redaktiertes Audit-Log mit Retention-Cap bis
  3.000 Zeilen; natürliche/CUID-Primärschlüssel, keine Autoincrement-Sequenzen).
- **Lokaler Mediathek-Katalog (paritätisch auf beiden Backends):**
  - **SQLite:** Separate Datei `catalogue.sqlite` neben der Haupt-DB
    (`node:sqlite` + WAL + `FTS5` + B-Tree-Indizes auf
    `url_video_hd`/`url_video`/`url_video_low`), damit Katalog-Importe niemals
    `Download`/`Config` sperren.
  - **PostgreSQL:** PG-Tabellen `CatalogueItem` + `CatalogueSyncState` mit
    deutschem GIN-Volltextindex, GIN-vorgefiltertem SQL-Pushdown, kompakten
    partiellen `md5(...)`-Expression-B-Tree-Indizes auf nicht-leeren
    `urlVideoHd`/`urlVideo`/`urlVideoLow`-Werten sowie `fillfactor = 80` für
    HOT-Updates (gilt für neu geschriebene Heap-Seiten; Bestandsseiten ziehen
    über den normalen Sync- und Autovacuum-Umschlag nach).

---

## 3. Ausführbares Runbook: Optionaler SQLite→PostgreSQL-Cutover

Ein produktiver Datenbankwechsel erfolgt kontrolliert, ohne `db push` und ohne
`migrate reset`. Alle untenstehenden Kommandos setzen einen lokalen
**Node-26-Repository-Checkout** (`yarn install --immutable`) **oder** das
lokal gebaute One-Shot-Image `migrator` (`docker build --target migrator`,
Skriptpfad `/app/scripts/...`) voraus und entsprechen exakt den realen
CLI-Einstiegen unter `scripts/`:

### Schritt 1 — Schreibstopp & konsistenter SQLite-Snapshot

Aktive Pingufunk-Instanz stoppen (0 aktive Writer), dann einen kanonischen,
prüfsummen-gesicherten Snapshot in einem neuen privaten Verzeichnis (`0700`)
erzeugen:

```bash
node scripts/postgresql-snapshot.mjs \
  /srv/pingufunk/prisma/data/rundfunkarr.db \
  /srv/pingufunk/migration-run-01
```

Das Skript prüft `PRAGMA integrity_check` und `PRAGMA foreign_key_check`,
führt einen WAL-Truncate-Checkpoint auf der Kopie aus und gibt `snapshotPath`
und `sha256` als JSON aus.

### Schritt 2 — Optional: Baseline-Übergang für historische SQLite-DBs ohne Ledger

Nur erforderlich, falls der Snapshot aus einer sehr alten Installation ohne
`_prisma_migrations`-Ledger stammt (ansonsten direkt mit Schritt 3 und
`source.sqlite` fortfahren):

```bash
node scripts/sqlite-baseline.mjs \
  /srv/pingufunk/migration-run-01/source.sqlite \
  <SNAPSHOT_SHA256> \
  /srv/pingufunk/migration-run-01/baselined.sqlite \
  --confirm-writers-stopped
```

Falls Schritt 2 ausgeführt wurde, vor Schritt 3 die **Datei-Prüfsumme** der
neu erzeugten `baselined.sqlite` berechnen und in den Schritten 3–6 zusammen
mit deren Pfad verwenden (**nicht** das Feld `dataHash` aus der JSON-Ausgabe
von `sqlite-baseline.mjs` an `--sha256` übergeben):

```bash
sha256sum /srv/pingufunk/migration-run-01/baselined.sqlite
```

### Schritt 3 — Read-Only-Preflight gegen das PostgreSQL-Ziel

```bash
DATABASE_URL_FILE=/srv/secrets/pingufunk_database_url \
  node scripts/postgresql-preflight.mjs \
  /srv/pingufunk/migration-run-01/source.sqlite \
  pingufunk \
  pingufunk_app \
  pg.internal.example
```

Prüft Quell-Integrität, Ziel-Datenbank, aktive Rolle, Host-Identität und
Schema-Zustand (`empty` oder `validated`), ohne schreibend einzugreifen.

### Schritt 4 — Zielschema anlegen (`prepare`)

```bash
DATABASE_URL_FILE=/srv/secrets/pingufunk_database_url \
  node scripts/postgresql-migration-cli.mjs prepare \
  --snapshot /srv/pingufunk/migration-run-01/source.sqlite \
  --sha256 <SNAPSHOT_SHA256> \
  --database pingufunk \
  --role pingufunk_app \
  --host pg.internal.example \
  --confirm-writers-stopped
```

### Schritt 5 — Atomarer Datenimport (`import`)

```bash
DATABASE_URL_FILE=/srv/secrets/pingufunk_database_url \
  node scripts/postgresql-migration-cli.mjs import \
  --snapshot /srv/pingufunk/migration-run-01/source.sqlite \
  --sha256 <SNAPSHOT_SHA256> \
  --database pingufunk \
  --role pingufunk_app \
  --host pg.internal.example \
  --confirm-writers-stopped
```

### Schritt 6 — Semantische Verifikation (`verify`) & Sequenz-Sync (`sequences`)

```bash
# Semantische Roundtrip-Prüfung (ohne Schreibzugriff)
DATABASE_URL_FILE=/srv/secrets/pingufunk_database_url \
  node scripts/postgresql-migration-cli.mjs verify \
  --snapshot /srv/pingufunk/migration-run-01/source.sqlite \
  --sha256 <SNAPSHOT_SHA256> \
  --database pingufunk \
  --role pingufunk_app \
  --host pg.internal.example

# Owned Sequences auf PostgreSQL-Ziel synchronisieren
DATABASE_URL_FILE=/srv/secrets/pingufunk_database_url \
  node scripts/postgresql-migration-cli.mjs sequences \
  --snapshot /srv/pingufunk/migration-run-01/source.sqlite \
  --sha256 <SNAPSHOT_SHA256> \
  --database pingufunk \
  --role pingufunk_app \
  --host pg.internal.example \
  --confirm-writers-stopped \
  --confirm-no-app-writes-since-import
```

### Schritt 7 — Kontrollierter Start & Schreibfreigabe

1. Pingufunk mit `docker-compose.postgresql.yml` (erfordert Docker Compose
   ≥ 2.24.4 für `!reset`) im Lesemodus (`PINGUFUNK_WRITES_ENABLED=0`) starten.
2. `/api/health?mode=ready`, `/api/system` (`database.provider`: `"postgresql"`
   bzw. `"sqlite"`, ohne jemals URLs oder Pfade offenzulegen), `/settings` (Tab
   _System_), `/downloads` und `/rulesets` prüfen.
3. Erst nach bestandener Sichtprüfung `PINGUFUNK_WRITES_ENABLED=1` setzen und
   Container neu starten.

### Rollback-Grenze

- **Vor dem ersten PostgreSQL-Schreibzugriff:** Die unveränderte SQLite-Datei
  kann sofort wieder als aktives Backend gestartet werden.
- **Nach dem ersten PostgreSQL-Write:** Der alte SQLite-Snapshot ist veraltet.
  Ein Rücktransfer PG→SQLite ist kein unterstützter Standardpfad und erfordert
  einen eigenen, verlustfreien Export/Import — niemals stille Umschaltung.

---

## 4. Backup, Restore & Routine-Upgrades

### SQLite-Backup (WAL-sicher)

Niemals eine aktiv beschriebene SQLite-Datei einfach mit `cp` kopieren, ohne
WAL zu berücksichtigen:

- **1-Klick Online-Backup per Web-UI / HTTP (`GET /api/system/backup`):**
  Über `/settings` → Tab _System_ → _Datenbank-Backup (.sqlite)_ oder direkt
  über den UI-Auth-geschützten Endpunkt `GET /api/system/backup` erstellt
  Pingufunk mittels `node:sqlite` `backup()` auf einer lesenden Verbindung eine
  transaktionskonsistente, WAL-bereinigte Einzeldatei-Kopie von
  `rundfunkarr.db` in einem privaten Temp-Verzeichnis (`0700`, kompatibel mit
  `read_only: true`), prüft `PRAGMA quick_check` und streamt die Datei mit
  `Cache-Control: no-store`. Temporäre Dateien werden sauber nach Stream-Ende
  oder Abbruch entfernt. Auf PostgreSQL liefert der Endpunkt ehrlich HTTP `400`
  mit Verweis auf `pg_dump`.
- **CLI-Snapshot (offline / automatisiert):**

```bash
# Konsistente Online-Kopie über SQLite-Backup-API (Snapshot-Tool oder sqlite3 .backup)
node scripts/postgresql-snapshot.mjs \
  /srv/pingufunk/prisma/data/rundfunkarr.db \
  /srv/backups/pingufunk-$(date +%Y%m%d-%H%M%S)
```

- **`catalogue.sqlite` bewusst aussparen:** Der lokale Mediathek-Katalog wird
  beim nächsten Start automatisch neu geladen und spart hunderte Megabyte im
  Backup.
- **Konfigurations-Export & Import (`merge` | `replace`):** Über
  `GET /api/settings/export` (oder `/settings` → Tab _System_) lässt sich ein
  geheimnisfreies JSON-Backup (`pingufunk_config_v1`: Settings, Rulesets,
  YouTube-Register) sichern und per `POST /api/settings/import` wiederherstellen:
  - `?mode=merge` (Standard): aktualisiert/ergänzt Einträge aus dem Backup und
    behält bestehende Einträge außerhalb des Backups.
  - `?mode=replace`: entfernt zusätzlich atomar alle exportierbaren Settings
    und benutzerdefinierten Rulesets, die nicht im Backup enthalten sind
    (`internal.*`-Laufzeitdaten und Server-Secrets bleiben immer unberührt;
    `?dryRun=1&mode=replace` weist alle Löschungen vorab aus).
- **Secrets getrennt sichern:** Die bis zu 19 Secret-Dateien (`*_FILE`) gehören
  ausschließlich in das verschlüsselte Offline-/Host-Backup, niemals in die
  Datenbank oder das JSON-Config-Backup.

### PostgreSQL-18-Backup & Restore

```bash
# Backup (Custom-Format, komprimiert)
pg_dump --format=custom --no-owner --no-privileges \
  --dbname="postgresql://pingufunk_app@<pg-host>:5432/pingufunk?sslmode=require" \
  --file="/srv/backups/pingufunk-$(date +%Y%m%d).dump"

# Restore in eine leere Ziel-Datenbank (Container gestoppt)
pg_restore --clean --if-exists --no-owner --no-privileges \
  --dbname="postgresql://pingufunk_app@<pg-host>:5432/pingufunk?sslmode=require" \
  /srv/backups/pingufunk-YYYYMMDD.dump
```

### Routine-Upgrades

1. Aktuelles Backup der operativen Datenbank anlegen.
2. Neues Image ziehen (`docker compose pull`).
3. Ausstehende append-only Migrationen anwenden (`migrator` oder
   `PINGUFUNK_AUTO_MIGRATE=1`).
4. Container neu starten und `GET /api/health?mode=ready` prüfen.

# Deployment & Betrieb

Diese Anleitung beschreibt den produktiven Betrieb von Pingufunk über Docker Compose
(SQLite und PostgreSQL 18) sowie als Bare-Metal-/systemd-Dienst.

## 1. Image-Versionierung & Tag-Strategie

Pingufunk veröffentlicht mehrstufig gebaute OCI-Images unter `ghcr.io/superions/pingufunk`:

| Referenz                                            | Eigenschaft             | Empfohlener Einsatz                                         |
| --------------------------------------------------- | ----------------------- | ----------------------------------------------------------- |
| `ghcr.io/superions/pingufunk:main`                  | Beweglicher Branch-Tag  | Testinstanzen oder bewusste Rolling-Updates                 |
| `ghcr.io/superions/pingufunk:sha-<commit>`          | Eindeutiger Commit-Tag  | Reproduzierbare Rollouts                                    |
| `ghcr.io/superions/pingufunk:sha-<commit>@sha256:…` | Unveränderlicher Digest | Produktionsbetrieb mit nachvollziehbarem Rollback-Zeitpunkt |

- Das Produktions-Image (`runner`) enthält ausschließlich die Next.js-16.5-Standalone-Ausgabe,
  die Rust-freien Prisma-7-Clients, FFmpeg/FFprobe und die geprüften Container-Skripte
  — weder `npm`, `yarn`, `corepack` noch Entwicklungs-Tooling.
- **Einzel-Instanz-Vertrag:** Pingufunk ist auf **genau eine schreibende Instanz**
  pro Datenbank ausgelegt. Ein exklusiver DB-Lease (`WorkerLease`) schützt bei
  Neustarts vor paralleler Doppelverarbeitung; mehrere Repliken erhöhen nicht
  den Durchsatz und werden nicht unterstützt.

## 2. Docker Compose mit SQLite (Standard)

Die mitgelieferte [docker-compose.yml](../../docker-compose.yml) startet Pingufunk
standardmäßig mit SQLite.

```bash
# Verzeichnisse mit gewünschter UID/GID anlegen
mkdir -p downloads prisma/data

# Erststart mit automatischer Schema-Initialisierung (Opt-in)
PINGUFUNK_AUTO_MIGRATE=1 docker compose up -d

# Betriebsbereitschaft prüfen
curl -fsS http://127.0.0.1:6767/api/health?mode=ready
```

Alternativ zum Opt-in `PINGUFUNK_AUTO_MIGRATE=1` lässt sich das Schema vorab über
das dedizierte One-Shot-Target `migrator` anlegen (siehe Abschnitt 4).

> Für lokale Checkouts inklusive Test-Instanzen von Sonarr, Radarr und Prowlarr
> steht [docker-compose.dev.yml](../../docker-compose.dev.yml) bereit.

## 3. Docker Compose mit PostgreSQL 18

SQLite und PostgreSQL 18 sind gleichwertig unterstützt. Für PostgreSQL wird
[docker-compose.yml](../../docker-compose.yml) mit dem Overlay
[docker-compose.postgresql.yml](../../docker-compose.postgresql.yml) kombiniert.

1. Verbindungs-URL sicher außerhalb des Repositories in einer regulären,
   nicht-symbolischen Datei ablegen (Dateirechte `0600`, kein trailing Whitespace,
   keine Sonderzeichen in ungeschützten Umgebungen):

   ```bash
   install -m 0600 /dev/null /srv/secrets/pingufunk_database_url
   # Inhalt: postgresql://pingufunk:<passwort>@<pg-host>:5432/pingufunk?sslmode=require
   ```

2. Schema vor dem ersten Start initialisieren (entweder via `migrator`-Target
   oder einmalig mit `PINGUFUNK_AUTO_MIGRATE=1`).
3. Container zunächst im sicheren Lesemodus starten (`docker-compose.postgresql.yml`
   setzt standardmäßig `PINGUFUNK_WRITES_ENABLED=0` und entfernt `DATABASE_URL`
   per `!reset null`):

   ```bash
   export PINGUFUNK_DATABASE_URL_SECRET_FILE=/srv/secrets/pingufunk_database_url
   docker compose -f docker-compose.yml -f docker-compose.postgresql.yml up -d
   ```

4. Readiness und Logs prüfen (`/api/health?mode=ready`, `/api/system`).
5. Erst nach erfolgreicher Prüfung `PINGUFUNK_WRITES_ENABLED=1` explizit setzen
   und den Container neu starten.

Alle Details zu Verbindungs-Parametern, Cutover und Rollback stehen in
[database.md](database.md).

## 4. Migrations-Strategien: `migrator` vs. `PINGUFUNK_AUTO_MIGRATE=1`

| Kriterium          | One-Shot-Target `migrator` (empfohlen)             | `PINGUFUNK_AUTO_MIGRATE=1` (Opt-in im `runner`)        |
| ------------------ | -------------------------------------------------- | ------------------------------------------------------ |
| Ausführung         | Getrennter Container-Lauf vor dem App-Start        | Im `entrypoint.sh` vor dem Next.js-Start               |
| Werkzeug           | Prisma-7-CLI (`scripts/migrate-entrypoint.sh`)     | Leichtgewichtiger SQL-Runner (`database-auto-migrate`) |
| Sicherheitsgrenzen | Prüft Ledger und wendet append-only Migrationen an | PG Advisory Lock, Checksum-Prüfung, Fail-Closed        |
| Standardverhalten  | Explizit aufgerufen                                | Standardmäßig deaktiviert (`PINGUFUNK_AUTO_MIGRATE=0`) |
| Best Practice      | Produktions-Upgrades und PostgreSQL-Cutovers       | Einfache Single-Host-Homelab-Deployments               |

Beide Wege brechen **fail-closed** ab, wenn eine bestehende Datenbank ohne
`_prisma_migrations`-Ledger, mit fehlgeschlagener Migration oder mit veränderter
Prüfsumme vorgefunden wird.

## 5. `PUID`/`PGID` & nicht-destruktive Volume-Berechtigungen

`entrypoint.sh` legt im Container zur Laufzeit Benutzer und Gruppe mit den
gesetzten `PUID`/`PGID` an (Container-Standard `1001`, Compose-Vorlage `1000`
passend zu LinuxServer-Arr-Images):

1. `DATABASE_URL_FILE` wird **vor** dem Privilegienwechsel aufgelöst, sodass
   Docker-Secrets nicht weltlesbar sein müssen (`0400`/`0600` genügt).
2. Beim Anlegen fehlender Download-Verzeichnisse setzt
   `scripts/download-directories.mjs` Eigentümerrechte **ausschließlich** für
   neu erstellte Verzeichnisse. Bestehende Medien, angrenzende Mounts und
   Host-Berechtigungen werden niemals rekursiv überschrieben.
3. Im Schreibmodus prüft der Container vor dem Start, ob der Ausführungsbenutzer
   in die Download-Verzeichnisse schreiben darf.

**Empfehlung für Sonarr/Radarr:** Identische `PUID`/`PGID` sowie denselben
Container-Download-Pfad (oder `DOWNLOAD_FOLDER_PATH_MAPPING`) verwenden, damit
Hardlinks/Verschiebungen ohne Rechteprobleme funktionieren.

## 6. Bare-Metal- & systemd-Betrieb (ohne Container)

Voraussetzungen auf dem Host:

- Node.js 26 LTS (siehe `.node-version`) und Yarn `4.19.0`
- Installiertes `ffmpeg` und `ffprobe` (Pfade explizit setzen — Pingufunk scannt
  für FFmpeg kein `$PATH`)
- Optional `yt-dlp` (sonst lädt Pingufunk ein SHA-256-geprüftes Binary in den
  konfigurierten Pfad bzw. `download.ytdlpPath`)

```bash
yarn install --immutable
./scripts/pf build
./scripts/pf db:migrate
```

Für den regulären Start dient `scripts/application-entrypoint.mjs`
(`./scripts/pf start`):

- Liest `.env` / `DATABASE_URL_FILE`, validiert `DATABASE_PROVIDER` und prüft
  das Datenbankschema ohne DDL auszuführen.
- Setzt bei aktivem Schreibmodus (`PINGUFUNK_WRITES_ENABLED=1`) automatisch
  `PINGUFUNK_BOOT_QUEUE=1` und `NEXT_MANUAL_SIG_HANDLE=1`, damit Download-Worker
  und geordneter `SIGTERM`-Shutdown funktionieren.

Beispiel einer minimalen systemd-Unit (`/etc/systemd/system/pingufunk.service`):

```ini
[Unit]
Description=Pingufunk Media Indexer and Downloader
After=network-online.target

[Service]
Type=simple
User=pingufunk
Group=pingufunk
WorkingDirectory=/opt/pingufunk
Environment=NODE_ENV=production
Environment=PORT=6767
Environment=TZ=Europe/Berlin
Environment=PINGUFUNK_FFMPEG_PATH=/usr/bin/ffmpeg
Environment=PINGUFUNK_FFPROBE_PATH=/usr/bin/ffprobe
Environment=DOWNLOAD_FOLDER_PATH=/srv/downloads
EnvironmentFile=/etc/pingufunk/pingufunk.env
ExecStart=/usr/bin/node /opt/pingufunk/scripts/application-entrypoint.mjs start -H 127.0.0.1 -p 6767
Restart=on-failure
RestartSec=5
TimeoutStopSec=30

[Install]
WantedBy=multi-user.target
```

## 7. Ausgehende Netzwerkverbindungen (Egress)

Im regulären Betrieb stellt Pingufunk ausschließlich folgende ausgehende
Verbindungen her:

| Ziel                                              | Auslöser / Rhythmus                           | Steuerbar über                                          |
| ------------------------------------------------- | --------------------------------------------- | ------------------------------------------------------- |
| MediathekView-Verteiler (`Filmliste-akt`/`diff`)  | Täglicher Voll-Sync + stündliches Diff        | Lokaler Katalog (Säule 3)                               |
| Öffentlich-rechtliche Sender-APIs & CDNs          | Demand-Enrichment, Suchen & Downloads         | `provider.*.enabled` in `/settings`                     |
| `raw.githubusercontent.com` (`SHOWS_URL` Default) | Stündliche Aktualisierung von `shows.json`    | `SHOWS_URL` überschreiben (z. B. lokaler/interner Host) |
| Externe Rulesets (`RULESETS_URL`)                 | **Deaktiviert** (Opt-in; Standard: gebündelt) | `RULESETS_URL` leer lassen für reine Offline-Rulesets   |
| TVDB / TMDB / SRG-SSR                             | Nur bei konfigurierten Keys / Metadaten-Miss  | Optionale Secret-Files                                  |
| Sonarr / Radarr / Webhooks                        | Nur bei expliziter Aktivierung                | `/settings` + Secret-Files                              |

> **Egress-Hinweis:** Wer keine periodischen GitHub-Abrufe für kuratierte
> Show-Metadaten wünscht, kann `SHOWS_URL` auf einen internen HTTP-Endpunkt
> umleiten; bei fehlendem Netzwerk greift Pingufunk automatisch auf die im Image
> gebündelte `data/shows.json` zurück.

## Weiterführende Betriebsdokumentation

- [Konfigurationsreferenz](configuration.md) — Alle Umgebungsvariablen, 13 Secret-Paare und 45 Settings
- [Reverse Proxy & SSE](reverse-proxy.md) — Traefik, Caddy, Nginx und HTTP-Security-Header
- [Datenbankbetrieb & Cutover](database.md) — SQLite, PostgreSQL 18, Backup und Migration
- [Monitoring & Fehlerbehebung](troubleshooting.md) — Healthchecks, Logs und 9 Playbooks

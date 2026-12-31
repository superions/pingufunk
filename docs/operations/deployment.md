# Deployment & Betrieb

Diese Anleitung beschreibt den produktiven Betrieb von Pingufunk über Docker Compose
(SQLite und PostgreSQL 18) sowie als Bare-Metal-/systemd-Dienst.

## 1. Image-Versionierung & Tag-Strategie

Pingufunk veröffentlicht mehrstufig gebaute, Trivy-/SBOM-geprüfte OCI-Images
unter `ghcr.io/superions/pingufunk` (`runner`) sowie
`ghcr.io/superions/pingufunk-migrator` (One-Shot-`migrator`):

| Referenz                                            | Eigenschaft             | Empfohlener Einsatz                                        |
| --------------------------------------------------- | ----------------------- | ---------------------------------------------------------- |
| `ghcr.io/superions/pingufunk:vX.Y.Z@sha256:…`       | Unveränderlicher Digest | Produktionsbetrieb auf geprüften SemVer-Releases           |
| `ghcr.io/superions/pingufunk:vX.Y` / `:latest`      | Rollender Release-Tag   | Automatisierte Minor-/Patch-Updates auf geprüften Releases |
| `ghcr.io/superions/pingufunk:sha-<commit>@sha256:…` | Unveränderlicher Digest | Reproduzierbare Rollouts direkt von `main`                 |
| `ghcr.io/superions/pingufunk:main`                  | Beweglicher Branch-Tag  | Testinstanzen oder bewusste `main`-Rolling-Updates         |
| `ghcr.io/superions/pingufunk-migrator:vX.Y.Z`       | One-Shot-Migrator       | PostgreSQL-/SQLite-Migrationen ohne lokalen Repo-Checkout  |

- Das Produktions-Image (`runner`) baut auf Multi-Arch-OCI-Index-Digests
  (`node:26-alpine3.25@sha256:…` / `alpine:3.25@sha256:…`) auf und enthält
  ausschließlich die Next.js-16.5-Standalone-Ausgabe, die Rust-freien
  Prisma-7-Clients, FFmpeg/FFprobe, ein SHA-256-verifiziertes `yt-dlp`-Binary
  (`/app/ytdlp/yt-dlp`) und die geprüften Container-Skripte — weder `npm`,
  `yarn`, `corepack`, `tar`, `shadow` noch setuid/setgid-Binaries.
- Das One-Shot-Image `ghcr.io/superions/pingufunk-migrator` wird aus derselben
  geprüften Revision ohne Rebuild parallel auf GHCR veröffentlicht, sodass
  PostgreSQL-Betreiber Migrationen und Cutover-Skripte direkt ohne lokalen
  Repository-Checkout ausführen können.
- **Einzel-Instanz-Vertrag:** Pingufunk ist auf **genau eine schreibende Instanz**
  pro Datenbank ausgelegt. Ein exklusiver DB-Lease (`Config["internal.workerLease.v1"]`)
  schützt bei Neustarts vor paralleler Doppelverarbeitung; mehrere Repliken
  erhöhen nicht den Durchsatz und werden nicht unterstützt.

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
   # Inhalt: postgresql://pingufunk_app:<passwort>@<pg-host>:5432/pingufunk?sslmode=require
   ```

2. Schema vor dem ersten Start initialisieren (entweder via `migrator`-Target
   oder einmalig mit `PINGUFUNK_AUTO_MIGRATE=1`).
3. Container zunächst im sicheren Lesemodus starten (`docker-compose.postgresql.yml`
   erfordert **Docker Compose ≥ 2.24.4** für `!reset null`, entfernt damit das
   SQLite-`DATABASE_URL` aus der Basis-Compose-Datei und setzt standardmäßig
   `PINGUFUNK_WRITES_ENABLED=${PINGUFUNK_WRITES_ENABLED:-0}`):

   ```bash
   export PINGUFUNK_DATABASE_URL_SECRET_FILE=/srv/secrets/pingufunk_database_url
   docker compose -f docker-compose.yml -f docker-compose.postgresql.yml up -d
   ```

4. Readiness und Logs prüfen (`/api/health?mode=ready`, `/api/system`).
5. Erst nach erfolgreicher Prüfung `PINGUFUNK_WRITES_ENABLED=1` explizit setzen
   (z. B. per `export PINGUFUNK_WRITES_ENABLED=1` oder in der `.env`) und den
   Container neu starten.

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

### Beispiel: One-Shot-Image `migrator` direkt von GHCR ausführen

PostgreSQL-Betreiber können das zur selben Revision veröffentlichte
One-Shot-Image direkt von GHCR ziehen (kein lokaler Repo-Checkout nötig; für
lokale Entwicklung bleibt `docker build --target migrator -t pingufunk-migrator .`
weiterhin möglich):

```bash
# PostgreSQL (Secret-Datei read-only mounten; passendes Tag/Digest wählen):
docker run --rm \
  -e DATABASE_PROVIDER=postgresql \
  -e DATABASE_URL_FILE=/run/secrets/pingufunk_database_url \
  -v /srv/secrets/pingufunk_database_url:/run/secrets/pingufunk_database_url:ro \
  ghcr.io/superions/pingufunk-migrator:vX.Y.Z
```

## 5. Container-Härtung (`read_only: true`), `PUID`/`PGID` & Volume-Berechtigungen

`entrypoint.sh` beschreibt **weder `/etc/passwd` noch `/etc/group`** und ist
vollständig mit einem schreibgeschützten Root-Dateisystem (`read_only: true`)
kompatibel:

1. **Zwei Ausführungsmodi:**
   - **Standard (`PUID`/`PGID`, Standard `1001`, Compose `1000`):** Beim Start
     als `root` löst `entrypoint.sh` zunächst `DATABASE_URL_FILE` auf (sodass
     dessen Secret-Datei `0400 root:root` bleiben kann), legt fehlende
     Download-Unterordner an und wechselt per numerischem `su-exec "$PUID:$PGID"`
     ohne Rootfs-Änderung in den Zielbenutzer. Dafür genügen in
     `docker-compose.yml` `cap_drop: [ALL]` + minimalem
     `cap_add: [SETUID, SETGID, CHOWN, DAC_OVERRIDE]`.
   - **Direkter Non-Root-Start (`user: "1000:1000"` / `--user`):** Startet der
     Container direkt als Non-Root-UID/GID, überspringt `entrypoint.sh`
     `su-exec` vollständig und führt Node direkt aus — `cap_add` kann in diesem
     Modus komplett entfallen (`cap_drop: [ALL]`). Alle gemounteten
     Secret-Dateien inkl. `DATABASE_URL_FILE` müssen dann für diese UID/GID
     lesbar sein (`0400`/`0440`).
2. **`read_only: true` & `/tmp`-`tmpfs`:** `Dockerfile` und `entrypoint.sh`
   exportieren explizit `HOME=/tmp` und `TMPDIR=/tmp`, damit `yt-dlp`
   (benötigt `exec` auf `/tmp`), Online-SQLite-Backups und FFmpeg-Hilfsdateien
   ausschließlich im flüchtigen `tmpfs` (`/tmp:exec,nosuid,nodev,size=256m`)
   arbeiten. `docker-compose.yml` aktiviert zusätzlich
   `security_opt: [no-new-privileges:true]`, `pids_limit: 256` und
   `mem_limit: 2g`. Hinter einem lokalen Reverse Proxy sollte die Portfreigabe
   auf `"127.0.0.1:6767:6767"` begrenzt werden.
3. **Weitere Laufzeit-Secrets:** Alle weiteren `PINGUFUNK_*_FILE`-Secret-Dateien
   (z. B. API-Keys, UI-Passwort, Forward-Auth-Secret, Webhook-URL) werden vom
   laufenden Node-Prozess unter `PUID:PGID` gelesen (`0400` mit Eigentümer
   `PUID:PGID` oder `0440` mit Gruppe `PGID`).
4. **Nicht-destruktive Volume-Berechtigungen:** Beim Anlegen fehlender
   Download-Verzeichnisse setzt `scripts/download-directories.mjs`
   Eigentümerrechte **ausschließlich** für neu erstellte Verzeichnisse.
   Bestehende Medien, angrenzende Mounts und Host-Berechtigungen werden niemals
   rekursiv überschrieben. Im Schreibmodus prüft der Container vor dem Start,
   ob der Ausführungsbenutzer schreiben darf.
5. `docker-compose.yml` setzt `stop_grace_period: 20s`, passend zum
   15-Sekunden-`SIGTERM`-Drain-Fenster in `entrypoint.sh`, sodass laufende
   Worker-Leases, Downloads und Syncs geordnet beendet werden.

**Empfehlung für Sonarr/Radarr:** Identische `PUID`/`PGID` sowie denselben
Container-Download-Pfad (oder `DOWNLOAD_FOLDER_PATH_MAPPING`) verwenden, damit
Hardlinks/Verschiebungen ohne Rechteprobleme funktionieren.

## 6. Bare-Metal- & systemd-Betrieb (ohne Container)

Voraussetzungen auf dem Host:

- Node.js 26 LTS (siehe `.node-version`) und Yarn `4.19.0`
- Installiertes `ffmpeg` und `ffprobe` (Pfade explizit setzen — Pingufunk scannt
  für FFmpeg kein `$PATH`)
- Optional `yt-dlp` (fehlt das Binary im Bare-Metal-Betrieb, lädt Pingufunk bei
  leerem `PINGUFUNK_YTDLP_PATH` und `PINGUFUNK_WRITES_ENABLED=1` automatisch ein
  SHA-256-verifiziertes Release-Asset von GitHub nach `./ytdlp/yt-dlp`)

```bash
yarn install --immutable
./scripts/pf build
mkdir -p prisma/data
./scripts/pf db:migrate
```

Für den regulären Start dient `scripts/application-entrypoint.mjs`
(`./scripts/pf start`):

- Liest `.env` / `DATABASE_URL_FILE`, validiert `DATABASE_PROVIDER` und prüft
  das Datenbankschema ohne DDL auszuführen.
- Bei PostgreSQL muss `PINGUFUNK_WRITES_ENABLED=1` explizit in der Umgebung
  (z. B. in `/etc/pingufunk/pingufunk.env`) gesetzt werden, da PostgreSQL sonst
  im Lesemodus startet.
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

| Ziel                                             | Auslöser / Rhythmus                           | Steuerbar über                                           |
| ------------------------------------------------ | --------------------------------------------- | -------------------------------------------------------- |
| MediathekView-Verteiler (`Filmliste-akt`/`diff`) | Täglicher Voll-Sync + stündliches Diff        | Lokaler Katalog (Säule 3)                                |
| Öffentlich-rechtliche Sender-APIs & CDNs         | Demand-Enrichment, Suchen & Downloads         | `provider.*.enabled` in `/settings`                      |
| Externe Show-Seeds (`SHOWS_URL`)                 | **Deaktiviert** (Opt-in; Standard: gebündelt) | `SHOWS_URL` leer lassen für reine Offline-`shows.json`   |
| Externe Rulesets (`RULESETS_URL`)                | **Deaktiviert** (Opt-in; Standard: gebündelt) | `RULESETS_URL` leer lassen für reine Offline-Rulesets    |
| `github.com/yt-dlp/yt-dlp/releases`              | Nur Bare-Metal bei fehlendem `yt-dlp` & R/W   | Im Container gebündelt; lokal via `PINGUFUNK_YTDLP_PATH` |
| TVDB / TMDB / SRG-SSR                            | Nur bei konfigurierten Keys / Metadaten-Miss  | Optionale Secret-Files                                   |
| Sonarr / Radarr / Webhooks                       | Nur bei expliziter Aktivierung                | `/settings` + Secret-Files                               |

> **Egress-Hinweis:** Sowohl `data/shows.json` als auch `data/rulesets.json`
> sind fest im Image gebündelt und lösen ohne explizit gesetztes `SHOWS_URL` /
> `RULESETS_URL` keinerlei GitHub-Abrufe aus. Im Produktions-Container ist zudem
> `yt-dlp` bereits vorinstalliert.

## Weiterführende Betriebsdokumentation

- [Konfigurationsreferenz](configuration.md) — Alle Umgebungsvariablen, 19 Secret-Paare und 63 Settings
- [Reverse Proxy & SSE](reverse-proxy.md) — Traefik, Caddy, Nginx und HTTP-Security-Header
- [Datenbankbetrieb & Cutover](database.md) — SQLite, PostgreSQL 18, Backup und Migration
- [Monitoring & Fehlerbehebung](troubleshooting.md) — Healthchecks, Logs und 9 Playbooks

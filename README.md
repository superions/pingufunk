<p align="center">
  <img src="public/logo.png" alt="Pingufunk Logo" width="128">
</p>

# Pingufunk

[![License: MIT](https://img.shields.io/badge/License-MIT-orange.svg)](LICENSE)

_Read this in [German (Deutsch)](README.de.md)._

Public-broadcast media indexer and downloader for **Sonarr**, **Radarr**, and **Prowlarr**. Pingufunk indexes German-language public broadcasters (ARD, ZDF, ARTE, 3sat, ORF, SRF, KiKA, Phoenix, and more) plus optional curated YouTube sources, and exposes standard Newznab and SABnzbd endpoints.

> Pingufunk originated from RundfunkArr and is developed as an independent product with a clean **4-pillar architecture**. **SQLite and PostgreSQL (18) are equally supported**—without PostgreSQL configuration, SQLite is used by default.

## Core Architecture (4 Pillars)

Pingufunk follows a strict separation of concerns: Pingufunk handles **search, metadata/source enrichment, and downloads**, while **Sonarr, Radarr, and Prowlarr remain the sole source of truth** for library ownership, quality profiles, filtering, and import.

1. **Metadata Layer (`src/metadata/`)** — Source-agnostic facade unifying TVDB, TMDB (with persistent DB cache), curated mappings in `data/shows.json`, and read-only Arr metadata. Every download source uses the exact same canonical metadata layer.
2. **Read-Only Arr Inventory Snapshot (`src/inventory/`)** — Periodic read-only snapshot of monitored Sonarr series/episodes and Radarr movies (`ArrSeries`, `ArrEpisode`, `ArrMovie`), supporting Sonarr v5+ and Radarr v7+ with per-row fault isolation. Availability per broadcaster is derived dynamically from `ArrInventory × CatalogueStore × SourceEnrichment`.
3. **Local Mediathek Catalogue & Isolated Source Modules (`src/catalogue/` + `src/sources/`)**:
   - **Local Mediathek Catalogue:** Streams the official MediathekView `Filmliste-akt.xz` daily and `Filmliste-diff.xz` hourly into a backend-native store (`catalogue.sqlite` with WAL + FTS5 + video-URL indexes on SQLite, or `CatalogueItem` with German GIN FTS + video-URL indexes on PostgreSQL 18), filtering short clips under configurable default `120 s`. Searches and RSS sync run locally in milliseconds without depending on external query APIs.
   - **9 Isolated Source Modules (`ard`, `zdf`, `arte`, `srf`, `orf`, `kika`, `phoenix`, `youtube`, `generic`):** Run behind a shared error firewall with declarative capabilities, bounded concurrency, per-entry timeouts, per-sender HTTP(S) proxy support (`ORF`, `SRF`, `YouTube`), and a shared RFC-8216 HLS master parser (`src/lib/hls-manifest.ts`) so a single broken item or broadcaster outage never breaks an entire search or triggers Prowlarr cooldowns.
   - **Persistent `SourceEnrichment` & Demand-Driven Worker:** Persists confirmed audio language, resolution buckets (supporting Cinemascope and 4:3 HD), and edition flags (`AD`, `OV`, clear speech), pre-warming only candidates matching monitored missing Arr items.
4. **Linear Matching Pipeline, Flat `JobSpec` & Protocol Transports (`src/matching/`, `src/transports/`)**:
   - **Linear Matching:** Explicit programme/YouTube bindings → canonical metadata episode/movie match (including multi-part `(1/6)` across broadcasters) → rulesets → neutral raw candidates. No hidden title-word blacklists.
   - **Flat `JobSpec` (`job_spec_v1`) & Parallel Workers:** Three registered protocol transports (`mp4`, `hls`, `youtube`) with configurable per-protocol concurrency (`download.parallel.mp4/hls/youtube`), atomic completion moves, and lossless German audio language tagging (`ffmpeg` stream-copy for confirmed German audio). No post-download media validation gates.

## Key Features

- **Newznab-compatible Indexer** — Works with Prowlarr, Sonarr, and Radarr (`caps`, `tvsearch`, `movie`, `search`, `t=get`, `t=details`, optional `X-Api-Key` / `apikey` auth).
- **SABnzbd-compatible Downloader** — Parallel MP4, HLS, and YouTube workers with exclusive DB worker lease, queue controls (`pause`, `resume`, `priority`, `change_cat`, `reorder`, `delete`, bulk actions), bounded transient auto-retry & cross-restart resume, global bandwidth limits & time-window schedules (`mode=config&name=set_speedlimit`), `fullstatus`, `get_cats`, custom categories, DB-only history retention, optional orphan auto-cleanup, and zero-network `addurl`.
- **Lossless Audio Tagging, Subtitles, Optional Dual-Audio, Surround & Media Metadata** — Tags confirmed German audio tracks as `deu` via `ffmpeg` stream-copy; downloads and converts TTML/WebVTT subtitles to UTF-8 SRT (lossless MKV muxing or MP4 sidecar `.srt`); optionally keeps verified original audio as a second MKV track on ARD, ZDF/3sat, ARTE, SRF, and ORF downloads; supports opt-in 5.1 surround preference, multi-track AD/clear-speech muxing, SSRF-checked MKV cover art embedding, and atomic Kodi/Jellyfin/Plex `.nfo` sidecar generation; guards disk space before transfer and performs bounded CDN retries with validated `Range`/`If-Range` MP4 resume.
- **Equal SQLite & PostgreSQL Support** — Deliberate backend selection via `DATABASE_URL` or `DATABASE_URL_FILE` with append-only provider-specific migrations, zero silent fallback, WAL-safe 1-click online SQLite backup (`GET /api/system/backup`), and published one-shot `ghcr.io/superions/pingufunk-migrator` image.
- **Observability, Match-Debugger, Visual Ruleset Builder, Setup & Live Desktop UI (DE/EN)** — Auto-redacting structured logger (`LOG_LEVEL`, `LOG_FORMAT=pretty|json`, request/diagnostic correlation), Prometheus `/api/metrics`, `X-Pingufunk-Diagnostic-Id` lookup (`/api/diagnostics/decisions/[id]`), persistent redacted audit log (`ActivityEvent`, up to 3,000 events) + zero-write dry-run Match-Debugger at `/logs`, visual Ruleset Builder + 110 cloneable bundled rulesets + pattern auto-suggest (`/api/rulesets/suggest`) with ReDoS protection at `/rulesets`, guided Setup Assistant at `/setup`, dedicated UI download API (`/api/downloads`) with shared single-stream SSE live updates (`/api/events`), Light/Dark/System theme & DE/EN UI localization, on-demand connection & per-sender proxy tests, 7 opt-in webhook alerts with bounded retries, manual broadcaster contract canary (`./scripts/pf canary-sources`), and secret-free JSON configuration backup (`GET /api/settings/export`, `POST /api/settings/import?mode=merge|replace&dryRun=1`).
- **Wanted Inventory & Expiry Radar (`/shows` & `/`)** — Shows monitored missing (and opt-in `cutoffUnmet` upgrade) Sonarr series and Radarr movies with derived source availability badges (_ARD_, _ARTE_, _ZDF_, _SRF_, _ORF_, _KiKA_, _Phoenix_, _YouTube_, _match blocked_, or _not found_), `availableUntil` expiry radar (`≤ 7 days` filter & dashboard top-5 card), direct 1-click enqueue, and consolidated search (`/movies` redirects cleanly to `/search?type=movies`).
- **Optional YouTube Registry** — Manage channels and playlist/video mappings via the web UI with canonical episode coverage reports, dual-audio & editorial subtitle support, request pacing, and opt-in cookies (`O_NOFOLLOW`), PO-token, age-gate, and SponsorBlock modes.

## Getting Started

### Docker Compose Quickstart (Production Image)

```bash
# Pull prebuilt production image (ghcr.io/superions/pingufunk:main)
# Opt-in automatic schema migrations on first boot (or run the one-shot `migrator` target):
PINGUFUNK_AUTO_MIGRATE=1 docker compose up -d
```

- [docker-compose.yml](docker-compose.yml) runs the published `ghcr.io/superions/pingufunk:main` production image with SQLite by default (pin a `sha-<commit>` tag or `@sha256:<digest>` for immutable rollouts).
- [docker-compose.postgresql.yml](docker-compose.postgresql.yml) adds the optional PostgreSQL 18 override using mounted secret files (starts read-only with `PINGUFUNK_WRITES_ENABLED=0` until verified).
- [docker-compose.dev.yml](docker-compose.dev.yml) builds Pingufunk from a local checkout alongside disposable Sonarr, Radarr, and Prowlarr test instances.

### Local Development (Node.js 26 LTS & Yarn 4.19.0)

```bash
yarn install --immutable
./scripts/pf preflight
mkdir -p prisma/data
./scripts/pf db:migrate
./scripts/pf dev
```

Normal application startups never initialize or migrate databases unless opt-in `PINGUFUNK_AUTO_MIGRATE=1` is set in the container; run migrations explicitly via `./scripts/pf db:migrate` (or the one-shot `migrator` container target). See [Database Operations & Migrations (DE)](docs/operations/database.md) for SQLite and PostgreSQL setup, secret-file configuration, and migration runbooks.

### Key Environment Variables

| Variable                                     | Description                                                                              | Default                                     |
| -------------------------------------------- | ---------------------------------------------------------------------------------------- | ------------------------------------------- |
| `PUID` / `PGID`                              | User / group ID for file permissions in the container                                    | `1001` (`1000` in Compose)                  |
| `DOWNLOAD_FOLDER_PATH`                       | Fallback completed downloads directory when DB `download.path` is unset                  | `<cwd>/downloads` (`/downloads` in Compose) |
| `DOWNLOAD_TEMP_PATH`                         | Incomplete transfer staging directory                                                    | `$DOWNLOAD_FOLDER_PATH/incomplete`          |
| `DOWNLOAD_FOLDER_PATH_MAPPING`               | Container-to-host path mapping reported in SABnzbd history                               | unset                                       |
| `DATABASE_URL_FILE`                          | Absolute path to mounted non-symlink secret file containing the DB URL                   | unset                                       |
| `DATABASE_URL`                               | `file:...` (SQLite) or `postgresql://...` (PostgreSQL)                                   | local SQLite file                           |
| `DATABASE_PROVIDER`                          | Optional strict assertion (`sqlite` or `postgresql`); must agree with URL                | inferred from URL                           |
| `PINGUFUNK_AUTO_MIGRATE`                     | Opt-in automatic append-only migration on container boot (`0` or `1`)                    | `0`                                         |
| `PINGUFUNK_WRITES_ENABLED`                   | Explicit write gate (`0` = strict read-only maintenance mode)                            | SQLite `1`, PostgreSQL `0`                  |
| `PINGUFUNK_PUBLIC_URL`                       | Optional public URL for Newznab links, CSRF, and `addurl` (use own subdomain for Web UI) | request origin                              |
| `SHOWS_URL` / `RULESETS_URL`                 | Opt-in external curated show/ruleset seed URLs (bundled `data/*.json` used by default)   | bundled `data/*.json`                       |
| `PINGUFUNK_API_KEY_FILE`                     | Optional server-side secret file (`PINGUFUNK_API_KEY` env) for Newznab & SAB             | unset (open on LAN)                         |
| `PINGUFUNK_UI_PASSWORD_FILE`                 | Optional server-side password (`PINGUFUNK_UI_PASSWORD` env) for Web UI login             | unset (open / Forward-Auth)                 |
| `PINGUFUNK_FORWARD_AUTH_SECRET_FILE`         | Shared proxy trust secret (`X-Pingufunk-Proxy-Secret`) for `X-Forwarded-*`/`Remote-User` | unset (ignores forwarding headers)          |
| `PINGUFUNK_TOKEN_SECRET_FILE`                | Optional HMAC-SHA256 secret for signed `v2` release tokens                               | `PINGUFUNK_API_KEY` or persistent DB key    |
| `PINGUFUNK_WEBHOOK_URL_FILE`                 | Optional webhook URL (`generic`/`ntfy`/`gotify`/`discord`/`telegram`/`pushover`, no 3xx) | unset                                       |
| `PINGUFUNK_WEBHOOK_TOKEN_FILE`               | Optional Bearer / `X-Gotify-Key` / Pushover `<app_token>:<user_key>` webhook token       | unset                                       |
| `PINGUFUNK_TVDB_KEY_FILE`                    | Server-side secret file for TVDB API key (`PINGUFUNK_TVDB_PIN_FILE` optional)            | unset                                       |
| `PINGUFUNK_TMDB_READ_TOKEN_FILE`             | Server-side secret file for TMDB Read Access Token                                       | unset                                       |
| `PINGUFUNK_SONARR_API_KEY_FILE`              | Server-side secret file for read-only Sonarr integration                                 | unset                                       |
| `PINGUFUNK_RADARR_API_KEY_FILE`              | Server-side secret file for read-only Radarr integration                                 | unset                                       |
| `PINGUFUNK_SRGSSR_*_FILE`                    | Server-side secret files for SRG-SSR Consumer Key & Secret (SRF)                         | unset                                       |
| `PINGUFUNK_STREAMING_PROXY_URL_FILE`         | Global fallback HTTP(S) proxy (`http(s)://[user:pass@]host:port`)                        | unset                                       |
| `PINGUFUNK_PROXY_{ORF,SRF,YOUTUBE}_URL_FILE` | Per-sender HTTP(S) proxy overrides (ARD/ZDF/ARTE stay direct)                            | unset                                       |
| `PINGUFUNK_YOUTUBE_COOKIES_FILE`             | Opt-in path-only Netscape `cookies.txt` (`O_NOFOLLOW`) for `yt-dlp`                      | unset                                       |
| `PINGUFUNK_YOUTUBE_PO_TOKEN_FILE`            | Opt-in YouTube Proof-of-Origin token for `yt-dlp`                                        | unset                                       |

See [.env.example](.env.example) for the complete annotated configuration template. All 19 server secrets are stored strictly server-side, fail closed on misconfiguration, and are automatically redacted from logs, diagnostics, and UI responses. Mutating Web-UI APIs enforce an Origin/Host CSRF guard by default. For verified Reverse-Proxy Forward-Auth (Authelia, Authentik, Traefik), leave `PINGUFUNK_UI_PASSWORD_FILE` unset and configure `PINGUFUNK_FORWARD_AUTH_SECRET_FILE`; outside a trusted LAN without Forward-Auth, always configure **both** `PINGUFUNK_API_KEY_FILE` and `PINGUFUNK_UI_PASSWORD_FILE`.

## Sonarr, Radarr & Prowlarr Setup

1. **Indexer (Prowlarr, Sonarr, or Radarr):** Add a _Generic Newznab_ indexer pointing to `http://<pingufunk-host>:6767/api/newznab`. Without `PINGUFUNK_API_KEY_FILE` / `PINGUFUNK_API_KEY`, any non-empty API key value works; when configured, enter the exact same key here and in the SABnzbd download client.
2. **Download Client (directly in Sonarr and Radarr):** Add a _SABnzbd_ client pointing to `<pingufunk-host>`, port `6767`, category `sonarr` or `radarr` (plus any custom categories configured in `/settings`). When `PINGUFUNK_API_KEY_FILE` / `PINGUFUNK_API_KEY` is configured, enter that same API key here. Prowlarr syncs indexers only—configure the SABnzbd download client directly in Sonarr and Radarr.

## API Overview

| Area           | Endpoints                                                                                                                                                                                                                                                                                                                         |
| -------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Newznab**    | `GET /api/newznab?t=caps\|tvsearch\|movie\|search\|get\|details`, `/api/newznab/api`, `/api/newznab/fake_nzb_download` (optional `apikey` or `X-Api-Key` header)                                                                                                                                                                  |
| **SABnzbd**    | `GET /api?mode=version\|get_config\|get_cats\|fullstatus\|queue\|history\|pause\|resume`, `POST /api?mode=addfile\|addurl&cat=...`                                                                                                                                                                                                |
| **System/Ops** | `GET /api/health?mode=ready`, `GET /api/metrics` (Prometheus), `GET /api/system`, `GET /api/system/backup` (SQLite), `GET/POST /api/system/orphans`, `GET /api/diagnostics`, `GET /api/diagnostics/decisions/[id]`, `POST /api/diagnostics/match-explain`, `GET /api/events` (SSE)                                                |
| **Sync/UI**    | `GET/POST /api/downloads`, `GET /api/inventory?expiringWithinDays=7`, `GET/POST/DELETE /api/rulesets`, `POST /api/rulesets/{test,suggest}`, `POST /api/settings/test-connection`, `GET /api/settings/export`, `POST /api/settings/import?mode=merge\|replace`, `POST /api/notifications/test`, `/api/auth/{login,logout,session}` |

## Project Structure

```text
src/
├── metadata/      # Pillar 1: TVDB, TMDB, shows.json & Arr metadata facade
├── inventory/     # Pillar 2: Read-only Arr snapshots & Arr clients
├── catalogue/     # Pillar 3a: Local Filmliste parser, sync & SQLite/PG stores
├── sources/       # Pillar 3b: 9 isolated broadcaster modules (ard, zdf, arte, srf, orf, kika, phoenix, youtube, generic) + SourceEnrichment
├── matching/      # Pillar 4a: Linear series & movie matching pipeline, rulesets & match debugger
├── protocol/      # Pillar 4b: Newznab XML, NZB releases & SABnzbd API
├── downloads/     # Pillar 4c: Queue, history, categories & job diagnostics services
├── orchestration/ # Pillar 4d: Content search, YouTube orchestration & inventory availability
├── transports/    # Pillar 4e: Protocol transports (mp4, hls, youtube)
├── server/        # Download workers, enrichment worker, subtitles, retention & orphan scanner
├── lib/           # DB client, env registry, errors, API client/handler, JobSpec, logger, SSE, auth & webhooks
└── app/           # Next.js App Router UI & API routes
```

## Documentation & Contributing

- [Documentation Hub (DE)](docs/README.md)
- **Operations (DE):** [Deployment](docs/operations/deployment.md) · [Configuration](docs/operations/configuration.md) · [Reverse Proxy & SSE](docs/operations/reverse-proxy.md) · [Database & Migrations](docs/operations/database.md) · [Troubleshooting](docs/operations/troubleshooting.md)
- **Development (DE):** [Architecture](docs/development/architecture.md) · [Providers & Arr](docs/development/providers.md) · [API Reference](docs/development/api-reference.md) · [Extending](docs/development/extending.md) · [Testing & CI](docs/development/testing-and-ci.md) · [Decisions (ADRs)](docs/development/decisions.md)
- [Security Policy (DE)](SECURITY.md)
- [Changelog (DE)](CHANGELOG.md)
- [Brand & Artwork (DE)](artwork/README.md)
- [Contributing Guide (DE)](CONTRIBUTING.md)

### Verification Commands

```bash
./scripts/pf check
./scripts/pf test --tier fast --tier contract --strict
./scripts/pf test --suite database.postgresql --strict   # Disposable PostgreSQL 18 integration suite + PG coverage (Docker)
./scripts/pf test --suite quality.coverage --strict      # Full src/ V8 coverage thresholds (incl. UI & proxy)
./scripts/pf test --suite ui.e2e --strict                # Desktop Playwright E2E against real standalone build
./scripts/pf canary-sources                              # Manual broadcaster contract canary
./scripts/pf build
```

## Origin & Attribution

- [RundfunkArr](https://github.com/rundfunkarr/rundfunkarr) — historical origin; Pingufunk is developed independently.
- [PCJones/MediathekArr](https://github.com/PCJones/MediathekArr) — original .NET inspiration.
- Licensed under the [MIT License](LICENSE).

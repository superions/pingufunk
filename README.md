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
   - **Local Mediathek Catalogue:** Streams the official MediathekView `Filmliste-akt.xz` daily and `Filmliste-diff.xz` hourly into a backend-native store (`catalogue.sqlite` with WAL + FTS5 on SQLite, or `CatalogueItem` with German GIN FTS on PostgreSQL 18), filtering short clips under configurable default `120 s`. Searches and RSS sync run locally in milliseconds without depending on external query APIs.
   - **7 Isolated Source Modules (`ard`, `zdf`, `arte`, `srf`, `orf`, `youtube`, `generic`):** Run behind a shared error firewall with bounded concurrency, per-entry timeouts, and a shared RFC-8216 HLS master parser (`src/lib/hls-manifest.ts`) so a single broken item or broadcaster outage never breaks an entire search or triggers Prowlarr cooldowns.
   - **Persistent `SourceEnrichment` & Demand-Driven Worker:** Persists confirmed audio language, resolution buckets (supporting Cinemascope and 4:3 HD), and edition flags (`AD`, `OV`, clear speech), pre-warming only candidates matching monitored missing Arr items.
4. **Linear Matching Pipeline, Flat `JobSpec` & Protocol Transports (`src/matching/`, `src/transports/`)**:
   - **Linear Matching:** Explicit programme/YouTube bindings → canonical metadata episode/movie match (including multi-part `(1/6)` across broadcasters) → rulesets → neutral raw candidates. No hidden title-word blacklists.
   - **Flat `JobSpec` (`job_spec_v1`) & Parallel Workers:** Three protocol transports (`mp4`, `hls`, `youtube`) with configurable per-protocol concurrency (`download.parallel.mp4/hls/youtube`), atomic completion moves, and lossless German audio language tagging (`ffmpeg` stream-copy for confirmed German audio). No post-download media validation gates.

## Key Features

- **Newznab-compatible Indexer** — Works with Prowlarr, Sonarr, and Radarr (`caps`, `tvsearch`, `movie`, `search`, `t=get`, `t=details`, optional `X-Api-Key` / `apikey` auth).
- **SABnzbd-compatible Downloader** — Parallel MP4, HLS, and YouTube workers with exclusive DB worker lease, queue controls (`pause`, `resume`, `priority`, `change_cat`, `delete`), global bandwidth limits & time-window schedules (`mode=config&name=set_speedlimit`), `fullstatus`, `get_cats`, custom categories, and zero-network `addurl`.
- **Lossless Audio Tagging, Subtitles, Optional Dual-Audio & Resilient Transfers** — Tags confirmed German audio tracks as `deu` via `ffmpeg` stream-copy; downloads and converts TTML/WebVTT subtitles to UTF-8 SRT (lossless MKV muxing or MP4 sidecar `.srt`); optionally keeps verified original audio as a second MKV track on ARD (progressive MP4→MKV via smallest OV-MP4) as well as multi-audio ARTE & ZDF/3sat HLS streams; guards disk space before transfer and performs bounded CDN retries with validated `Range`/`If-Range` MP4 resume.
- **Equal SQLite & PostgreSQL Support** — Deliberate backend selection via `DATABASE_URL` or `DATABASE_URL_FILE` with append-only provider-specific migrations and zero silent fallback.
- **Observability, Match-Debugger & Live UI** — Auto-redacting structured logger (`src/lib/logger.ts`), 100-event activity ring buffer + zero-write dry-run Match-Debugger (`POST /api/diagnostics/match-explain`) at `/logs`, dedicated UI download API (`/api/downloads`, independent of `PINGUFUNK_API_KEY`) with full queue controls and SSE live updates (`/api/events`), on-demand connection tests (`POST /api/settings/test-connection`), and secret-free JSON configuration backup (`GET /api/settings/export`, `POST /api/settings/import` with `?dryRun=1`).
- **Wanted Inventory & Expiry Radar (`/shows` & `/`)** — Shows monitored missing Sonarr series and Radarr movies with derived source availability badges (_ARD_, _ARTE_, _ZDF_, _SRF_, _YouTube_, or _not found_), `availableUntil` expiry radar (`≤ 7 days` filter & dashboard top-5 card), and consolidated search (`/movies` redirects cleanly to `/search?type=movies`).
- **Optional YouTube Registry** — Manage channels and playlist/video mappings via the web UI with canonical episode coverage reports.

## Getting Started

### Local Development (Node.js 26 LTS & Yarn 4.19.0)

```bash
yarn install --immutable
./scripts/pf preflight
./scripts/pf db:migrate
./scripts/pf dev
```

Normal application startups never initialize or migrate databases automatically; run migrations explicitly via `./scripts/pf db:migrate` (or the one-shot `migrator` container target). See [docs/database.md](docs/database.md) for SQLite and PostgreSQL setup, secret-file configuration, and migration runbooks.

### Docker Compose

- [docker-compose.yml](docker-compose.yml) builds Pingufunk from this checkout with SQLite by default.
- [docker-compose.postgresql.yml](docker-compose.postgresql.yml) adds the optional PostgreSQL override using mounted secret files.
- Always run the one-shot `migrator` target before booting a new database target.

### Key Environment Variables

| Variable                             | Description                                                                              | Default                            |
| ------------------------------------ | ---------------------------------------------------------------------------------------- | ---------------------------------- |
| `PUID` / `PGID`                      | User / group ID for file permissions in the container                                    | `1001`                             |
| `DOWNLOAD_FOLDER_PATH`               | Completed downloads directory                                                            | `/downloads`                       |
| `DOWNLOAD_TEMP_PATH`                 | Incomplete transfer directory                                                            | `$DOWNLOAD_FOLDER_PATH/incomplete` |
| `DATABASE_URL_FILE`                  | Absolute path to mounted secret file containing the DB connection URL                    | unset                              |
| `DATABASE_URL`                       | `file:...` (SQLite) or `postgresql://...` (PostgreSQL)                                   | local SQLite file                  |
| `PINGUFUNK_WRITES_ENABLED`           | Explicit write gate (`0` = strict read-only maintenance mode)                            | SQLite `1`, PostgreSQL `0`         |
| `PINGUFUNK_API_KEY_FILE`             | Optional server-side secret file (`PINGUFUNK_API_KEY` env) for Newznab & SAB             | unset (open on LAN)                |
| `PINGUFUNK_UI_PASSWORD_FILE`         | Optional server-side password (`PINGUFUNK_UI_PASSWORD` env) for Web UI login             | unset (open / Forward-Auth)        |
| `PINGUFUNK_WEBHOOK_URL_FILE`         | Optional webhook URL (`generic`/`ntfy`/`gotify`/`discord`/`telegram`/`pushover`, no 3xx) | unset                              |
| `PINGUFUNK_WEBHOOK_TOKEN_FILE`       | Optional Bearer / `X-Gotify-Key` / Pushover `<app_token>:<user_key>` webhook token       | unset                              |
| `PINGUFUNK_TVDB_KEY_FILE`            | Server-side secret file for TVDB API key (`PINGUFUNK_TVDB_PIN_FILE` optional)            | unset                              |
| `PINGUFUNK_TMDB_READ_TOKEN_FILE`     | Server-side secret file for TMDB Read Access Token                                       | unset                              |
| `PINGUFUNK_SONARR_API_KEY_FILE`      | Server-side secret file for read-only Sonarr integration                                 | unset                              |
| `PINGUFUNK_RADARR_API_KEY_FILE`      | Server-side secret file for read-only Radarr integration                                 | unset                              |
| `PINGUFUNK_SRGSSR_*_FILE`            | Server-side secret files for SRG-SSR Consumer Key & Secret (SRF)                         | unset                              |
| `PINGUFUNK_STREAMING_PROXY_URL_FILE` | Optional proxy URL for `yt-dlp` HLS/SRF streams (no embedded credentials)                | unset                              |

All secrets are stored strictly server-side and automatically redacted from logs, diagnostics, and UI responses. Mutating Web-UI APIs enforce an Origin/Host CSRF guard by default. For Reverse-Proxy Forward-Auth (Authelia, Authentik, Traefik), leave `PINGUFUNK_UI_PASSWORD_FILE` unset; outside a trusted LAN without Forward-Auth, always configure **both** `PINGUFUNK_API_KEY_FILE` and `PINGUFUNK_UI_PASSWORD_FILE`.

## Sonarr, Radarr & Prowlarr Setup

1. **Indexer (Prowlarr, Sonarr, or Radarr):** Add a _Generic Newznab_ indexer pointing to `http://<pingufunk-host>:6767/api/newznab`. Without `PINGUFUNK_API_KEY_FILE` / `PINGUFUNK_API_KEY`, any non-empty API key value works; when configured, enter the exact same key here and in the SABnzbd download client.
2. **Download Client (directly in Sonarr and Radarr):** Add a _SABnzbd_ client pointing to `<pingufunk-host>`, port `6767`, category `sonarr` or `radarr` (plus any custom categories configured in `/settings`). When `PINGUFUNK_API_KEY_FILE` / `PINGUFUNK_API_KEY` is configured, enter that same API key here. Prowlarr syncs indexers only—configure the SABnzbd download client directly in Sonarr and Radarr.

## API Overview

| Area           | Endpoints                                                                                                                                                                                                                               |
| -------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Newznab**    | `GET /api/newznab?t=caps\|tvsearch\|movie\|search\|get\|details`, `/api/newznab/fake_nzb_download` (optional `apikey` or `X-Api-Key` header)                                                                                            |
| **SABnzbd**    | `GET /api?mode=version\|get_config\|get_cats\|fullstatus\|queue\|history\|pause\|resume`, `POST /api?mode=addfile\|addurl&cat=...`                                                                                                      |
| **System/Ops** | `GET /api/health?mode=ready`, `GET /api/system`, `GET /api/diagnostics`, `POST /api/diagnostics/match-explain`, `GET /api/events` (SSE)                                                                                                 |
| **Sync/UI**    | `GET/POST /api/downloads`, `GET /api/inventory?expiringWithinDays=7`, `POST /api/settings/test-connection`, `GET /api/settings/export`, `POST /api/settings/import`, `POST /api/notifications/test`, `/api/auth/{login,logout,session}` |

## Project Structure

```text
src/
├── metadata/      # Pillar 1: TVDB, TMDB, shows.json & Arr metadata facade
├── inventory/     # Pillar 2: Read-only Arr snapshots & Arr clients
├── catalogue/     # Pillar 3a: Local Filmliste parser, sync & SQLite/PG stores
├── sources/       # Pillar 3b: 7 isolated broadcaster modules (ard, zdf, arte, srf, orf, youtube, generic) + SourceEnrichment
├── matching/      # Pillar 4a: Linear series & movie matching pipeline, rulesets & match debugger
├── protocol/      # Pillar 4b: Newznab XML, NZB releases & SABnzbd API
├── downloads/     # Pillar 4c: Queue, history, categories & job diagnostics services
├── orchestration/ # Pillar 4d: Content search, YouTube orchestration & inventory availability
├── transports/    # Pillar 4e: Protocol transports (mp4, hls, youtube)
├── server/        # Download workers, enrichment worker, subtitles, ffmpeg & yt-dlp binary
├── lib/           # DB client, flat JobSpec, logger, activity ring buffer, SSE, auth & webhooks
└── app/           # Next.js App Router UI & API routes
```

## Documentation & Contributing

- [Architecture Overview (DE)](docs/architecture.md)
- [Database Backends & Migrations (DE)](docs/database.md)
- [Sources, Broadcaster Modules & Arr Integration (DE)](docs/providers.md)
- [CI & Release Policy (DE)](docs/ci-release.md)
- [Brand & Artwork](artwork/README.md)
- [Contributing Guide](CONTRIBUTING.md)

### Verification Commands

```bash
./scripts/pf preflight
./scripts/pf test --tier fast --tier contract --strict
./scripts/pf test --suite database.postgresql --strict   # Disposable PostgreSQL 18 integration suite (Docker)
./scripts/pf build
```

## Origin & Attribution

- [RundfunkArr](https://github.com/rundfunkarr/rundfunkarr) — historical origin; Pingufunk is developed independently.
- [PCJones/MediathekArr](https://github.com/PCJones/MediathekArr) — original .NET inspiration.
- Licensed under the [MIT License](LICENSE).

# Changelog

Alle wesentlichen Änderungen an Pingufunk werden in dieser Datei dokumentiert.
Das Format orientiert sich an [Keep a Changelog](https://keepachangelog.com/de/1.1.0/).

## [Unreleased]

### Added

- **Zentrale Laufzeit- & Fehlerverträge:** Node-freie Env-/Secret-Registry (`src/lib/env.ts`), typisierte Fehlerhierarchie (`PingufunkError`), vereinheitlichter API-Handler (`withApiHandler` über alle internen Web-UI-Routen), `writeTransaction()` für das PG-Checkpoint-Gate und typisierter Frontend-Client (`apiFetch` / `apiFetchResponse` inkl. striktem JSON-Parsing & 401-Login-Redirect).
- **Deklarative Erweiterungspunkte:** Deklarative `SourceModule`-Metadaten (`displayName`, `enrichmentProfile`, `providerCard`, `canaryChannels`), vereinheitlichte `TRANSPORT_REGISTRY` (`mp4`, `hls`, `youtube`) und deklarative `NOTIFICATION_FORMAT_REGISTRY`.
- **Vollständige Test-Pyramide & CI-Guards:** Kausale API-/Transport-/Diagnose-Tests über alle 32 Endpunkte, `happy-dom`-basierte UI-/Hook-Testsuite (`unit-ui`), Null-Schulden-Test-Qualitäts-Ratchet (inkl. leerer Promise-Catches), bidirektionaler `docs.guard`, transitiver `"use client"`-Server-Import-Guard, automatischer `@/lib/db`-/`@/catalogue/store`-CI-Scope-Drift-Guard und verpflichtende V8-Coverage in CI (`quality.coverage`, global + 12 Säulen-Floors).
- **Betriebs- & Sicherheitsartefakte:** 6 HTTP-Security-Header (inkl. `Content-Security-Policy` und konditionalem `Strict-Transport-Security` via `src/proxy.ts`), produktionsfertige Trennung von `docker-compose.yml` und `docker-compose.dev.yml`, vollständige `.env.example`, `SECURITY.md` und `CHANGELOG.md`.

### Changed

- **Produktions-Härtung & Build-Hygiene:** Prozessweites `PrismaClient`-Singleton auch in `NODE_ENV=production` (beseitigt doppelte Pools über Turbopack-Chunks), `createProcessSingleton` für alle In-Memory-Zustände, gestreamtes 2-MiB-Import-Limit, gebundene FFmpeg-/yt-dlp-Timeouts mit Prozessgruppen-Abbruch, Opt-in-only `SHOWS_URL`, `LOG_LEVEL=debug` + YouTube-Negativ-Cache gegen Log-Spam sowie `.next/standalone`-Verkleinerung ohne Tracing-Warnungen.
- **Strikte 4-Säulen-DAG-Architektur:** Alle 15 Schichten ohne Ausnahmen (`ALLOWED_EXACT_PATHS = {}`) und ohne Schicht- oder Dateizyklen; private Sendermodul-Importe hinter `src/sources/registry.ts` gekapselt; strenger Knip-6-Check für `exports` und `types` sowie Oxlint `--deny-warnings`.
- **Datenbank- & Katalog-Parität:** B-Tree-Video-URL-Indizes auf SQLite und PostgreSQL, GIN-vorgefilterte feldgebundene PG-Volltextsuche und prozesssicheres DB-Identitäts-Singleton.
- **Modularisierte Backend- & UI-Komponenten:** Aufspaltung großer Dateien (`sonarr-rss`, `ruleset-generator`, `youtube/registry-store`, `download-transfer`, `sab-api`, `downloads/page.tsx`, `matching-settings-cards.tsx`, `youtube-settings.tsx`) inkl. Client-Validierung in den Allgemeinen Einstellungen.

## [1.3.0] — 2026-12-26 — Produkt- & Betriebsreife

### Added

- 4-Säulen-Architektur (`src/metadata/`, `src/inventory/`, `src/catalogue/` + `src/sources/`, `src/matching/` + `src/protocol/` + `src/downloads/` + `src/orchestration/` + `src/transports/`) bei vollständiger Auflösung von `src/services/`.
- Gleichwertige Dual-Backend-Unterstützung für SQLite und PostgreSQL 18 via Prisma 7 Driver Adapters (`@prisma/adapter-better-sqlite3` & `@prisma/adapter-pg`).
- Lokaler Mediathek-Katalog (`Filmliste-akt.xz` + `Filmliste-diff.xz`), 7 isolierte Sendermodule (`ard`, `zdf`, `arte`, `srf`, `orf`, `youtube`, `generic`) und persistentes `SourceEnrichment`.
- Newznab- und SABnzbd-Schnittstellen, verlustfreies Audio-Sprachtagging (`deu`), TTML/WebVTT-Untertitel (MKV-Mux & MP4-Sidecar), optionales Dual-Audio (ARD, ZDF/3sat, ARTE), Bandbreitensteuerung, Match-Debugger (`/logs`), Ruleset-Editor (`/rulesets`), Ablauf-Radar (`/shows`), Setup-Assistent (`/setup`), Konfigurations-Backup und 6 Webhook-Formate.
- Manueller Sender-Contract-Canary (`./scripts/pf canary-sources`) und 3-stufige Forgejo-CI mit automatischem GitHub-Fast-Forward-Export und GHCR-Veröffentlichung.

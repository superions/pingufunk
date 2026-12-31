# Pingufunk: Voll-Review-Härtung, Architektur-Feinschliff, Produkt- & UX-Ausbau (Phasen-TODOs)

> **Status: AKTIV** (erstellt 2026-12-30 auf Basis eines vollständigen
> 5-Domänen-Voll-Reviews der Codebasis `v1.3.0`, Commit `efe7a53`, zyklisch
> gegen Import-DAG, Bundle-Grenzen, Datenbank-/Migrationsverträge, UI-Tokens
> und Test-Matrix geprüft).
> Alle acht historischen Vorgängerverträge unter `todo/` wurden in Commit
> `efe7a53` als abgeschlossen entfernt und in der Git-Historie archiviert;
> dieses Dokument ist der alleinige aktive Phasenvertrag unter `todo/`.

Dieses Dokument überführt sämtliche belegten Befunde aus dem vollständigen
Code-, Sicherheits-, Datenbank-, Protokoll-, Medien-, Sender-, UI/UX- und
CI/Betriebs-Review von Pingufunk verlustfrei in einen ausführbaren,
codeverankerten Phasenvertrag. Jeder einzelne erkannte Bug, jede Architektur-
und Sicherheitslücke, alle unverdrahteten Backend-Fähigkeiten sowie alle
strategischen Produkt- und UX-Ausbaupunkte sind jeweils genau einem klaren,
einzeln grün baubaren Arbeitspaket zugeordnet.

---

## Gemeinsame Leitlinien, Architekturprinzipien und Abnahmepolitik

- **KISS, Modularität, Wiederverwendbarkeit & Erweiterbarkeit:**
  - **Klare Owner ohne Doppel-Abstraktionen:** Jede Fachaufgabe besitzt genau
    einen Owner innerhalb der 4-Säulen-Architektur. Gemeinsame Infrastruktur
    (z. B. der SSRF-feste & Proxy-fähige Undici-Transport in `R1.1`/`R1.2`,
    das gemeinsame Desktop-UI-Primitiv-Kit unter `src/components/shared/` und
    der geteilte `LiveEventsProvider` in `R6.1a`) wird ausschließlich gemeinsam
    mit ihren realen Consumern eingeführt — keine spekulativen Frameworks ohne
    Abnehmer.
  - **Deklarative Erweiterungspunkte konsequent nutzen:** Neue Settings gehören
    einzig in `SETTING_DEFINITIONS` (`src/lib/settings-schema.ts`), neue
    Env-Vars/Secrets in `RUNTIME_ENV_SPEC` / `SERVER_SECRET_ENVS`
    (`src/lib/env.ts`, `src/lib/settings-redaction.ts`), neue Sendermodule in
    `src/sources/modules.ts` (Rezept 1 in `docs/development/extending.md`),
    neue Transporte in `TRANSPORT_REGISTRY` (`src/transports/dispatch.ts`),
    neue Webhook-Events in `NOTIFICATION_FORMAT_REGISTRY`
    (`src/lib/notification-formats.ts`) und neue UI-APIs hinter `withApiHandler`
    (`src/lib/api-handler.ts`).
  - **Settings-UI-Paritätsregel:** Jedes Paket, das einen neuen schreibbaren
    Key in `SETTING_DEFINITIONS` oder ein neues Server-Secret ergänzt (`R1.2`,
    `R2.1b`, `R2.4a`, `R2.4b`, `R4.1`, `R4.3`, `R4.4a`, `R4.4b`, `R5.2`,
    `R7.2`), verdrahtet im selben Commit das zugehörige Eingabefeld bzw. den
    Status-Badge in der zuständigen Settings-Karte (`src/app/settings/*`),
    sodass niemals „unsichtbare“ Backend-Settings entstehen.
  - **~450-LOC-Richtgrenze & Hotspot-Schnitte (`<= 320 LOC` für UI-Module):**
    Bestehende Backend-Hotspots (`src/sources/canary.ts` 556 LOC,
    `src/sources/zdf/document.ts` 540 LOC, `src/catalogue/sync.ts` 505 LOC,
    `src/transports/hls-downloader.ts` 499 LOC, `src/catalogue/store-pg.ts`
    495 LOC, `src/catalogue/filmliste-parser.ts` 493 LOC,
    `src/sources/batch-enrichment.ts` 464 LOC, `src/server/enrichment-worker.ts`
    464 LOC, `src/inventory/store.ts` 461 LOC, `src/lib/youtube-catalogue.ts`
    445 LOC, `src/sources/enrichment-store.ts` 442 LOC,
    `src/sources/srf/client.ts` 441 LOC, `src/protocol/newznab/item-builder.ts`
    441 LOC, `src/orchestration/episode-availability.ts` 441 LOC,
    `src/sources/zdf/renditions.ts` 437 LOC, `src/lib/mp4-audio-language.ts`
    437 LOC, `src/catalogue/store-sqlite.ts` 434 LOC,
    `src/sources/arte/index.ts` 429 LOC, `src/transports/download-transfer.ts`
    428 LOC, `src/lib/notifications.ts` 426 LOC,
    `src/matching/series-episode-match.ts` 425 LOC, `src/sources/ard/index.ts`
    420 LOC, `src/app/api/newznab/route.ts` 418 LOC, `src/inventory/sync.ts`
    415 LOC, `src/server/worker/job-runner.ts` 410 LOC,
    `src/protocol/sab-api.ts` 407 LOC, `src/matching/series-rulesets.ts`
    407 LOC) sowie UI-Hotspots (`src/app/search/page.tsx` 442 LOC,
    `src/app/settings/page.tsx` 439 LOC, `src/app/shows/page.tsx` 431 LOC,
    `src/app/logs/match-debugger.tsx` 403 LOC,
    `src/app/rulesets/ruleset-editor-dialog.tsx` 402 LOC,
    `src/app/logs/page.tsx` 384 LOC, `src/app/downloads/queue-controls.tsx`
    374 LOC, `src/app/settings/general-settings-cards.tsx` 371 LOC,
    `src/app/settings/youtube-settings.tsx` 366 LOC, `src/app/setup/page.tsx`
    365 LOC) werden beim Ausbau sauber geschnitten. Reine kompakte Datentabellen
    wie `src/lib/languages.ts` bleiben als Datentabellen ehrlich benannt.
- **Unveränderliche Architektur-, Bundle-, Datenbank- & Kompatibilitätsverträge:**
  - **4-Säulen-DAG & Null-Verstoß-Guards:**
    `scripts/tooling/verify-architecture-boundaries.mjs` (`architecture.guard`,
    0 Ausnahmen, 0 Schicht-/Dateizyklen, `src/services/` dauerhaft verboten,
    private `src/sources/*/`-Kapselung, strikte `ALLOWED_TARGETS` auch für
    `import type` — insbesondere `matching` importiert niemals `orchestration`,
    `transports` importiert niemals `server`, `components` importiert niemals
    `sources`/`orchestration`/`downloads`), Knip 6 (`code.dead-code`), Oxlint
    (`--deny-warnings` + `oxlint-tsgolint`), Prettier `3.10`, TypeScript 7
    (`tsgo`), `scripts/tooling/verify-docs-contracts.mjs` (`docs.guard`),
    `scripts/test/audit-test-quality.mjs` (`test.quality-ratchet`, alle 6
    Domänen auf `0`), `scripts/test/verify-matrix-self-check.mjs` und
    `scripts/test/verify-ci-workflows.mjs` bleiben nach **jedem** Paket grün.
  - **Next.js Server-/Client-Bundle-Grenze:** Keine Node-Builtins (`node:fs`,
    `node:crypto`, `node:child_process`, `node:net`, `node:dns`), kein `undici`,
    kein Prisma, kein `logger.ts`, keine Server-Secrets und keine
    `sourceModules` transitiv in `"use client"`-Dateien oder client-importierten
    Shared-Modulen (`src/lib/{env,errors,api-client,settings-schema,settings-redaction,arr-base-url,system-information,download-path-input,download-read,german-date,notification-format-meta,youtube-catalogue,job-diagnostics}.ts`,
    `src/matching/ruleset-eval.ts`, `src/sources/types.ts`).
  - **Geschützte Runtime-Skripte & Bestandsverträge:** Alle 24 Pfade in
    `PROTECTED_RUNTIME_SCRIPTS` (`scripts/tooling/forbid-legacy-tooling.mjs`)
    bleiben erhalten. Ebenso bleiben `adaptLegacyExpectations`, `/api/download`,
    `/api/newznab/fake_nzb_download`, `rundfunkarr.db`-Default, Read-Only-Arr-Prinzip
    (0 schreibende Calls an Sonarr/Radarr), Single-Replica-`WorkerLease`,
    SAB-`history_retention: "-1"` (für Arr-Healthchecks) sowie gleichwertiges
    **SQLite & PostgreSQL 18** ohne stilles Fallback intakt.
  - **Dual-Backend-Migrationen & Schema-Vertragsskripte:** Jede Schema-Änderung
    pflegt synchron `prisma/schema.prisma`, `prisma/legacy/sqlite/schema.prisma`,
    getrennte append-only Migrationen (`prisma/migrations/` &
    `prisma/legacy/sqlite/migrations/`), generierte Clients
    (`./scripts/pf db:generate`) und — je nach Tabellentyp — alle gekoppelten
    Schema-Skripte:
    - bei Spaltenänderungen an **operativen Modellen** (`TvdbSeries`,
      `TvdbEpisode`, `Config`, `Download`, `EnqueueIntent`, `GeneratedRuleset`,
      `TopicCategory`): `scripts/postgresql-preflight.mjs` (`sourceFieldContract`)
      und `scripts/postgresql-row-transform.mjs` (`convertRow`, inkl.
      Defaults für historische SQLite-Snapshots);
    - bei neuen **rekonstruierbaren Tabellen** (z. B. `ActivityEvent`):
      `scripts/sqlite-schema.mjs` (`reconstructibleModelNames`) und
      `scripts/test/run-postgresql-suite.sh` (`GRANT ... ON TABLE ... TO pingufunk_qa_runtime`);
    - bei PG-Expression-/Partial-Indizes: `scripts/check-postgresql-schema.mjs`
      (`declaredExpressionIndexes`);
    - bei jeder neuen Datei, die `@/lib/db` oder `@/catalogue/store` importiert:
      `DB_PATTERNS` in `scripts/ci-detect-scope.mjs`.
  - **Matrix-, Doku- & Workflow-Kopplung (keine Vorab-Doku):** Jedes Paket
    pflegt im selben Commit ausschließlich seine eigenen geänderten Einträge in
    `.env.example`, `docs/operations/configuration.md`,
    `docs/development/api-reference.md`, `test-matrix/domains/*.json`
    (`path_rules` und explizite `.test.ts`-Aufrufe in den Suite-Commands),
    `test-matrix/runtime-budgets.json` und `scripts/ci-detect-scope.mjs`.
- **GUI- & UX-Exzellenzstandard:**
  - Desktop-zentrierte, visuell ruhige, konsistente Oberfläche (1024 px–2560 px
    ohne horizontales Überlaufen, WCAG-AA-Kontraste in Light & Dark Mode,
    `tabular-nums` für Größen/Speeds/ETAs/Zähler, pro Route eigener
    Browser-`<title>`, echte Lade-Skeletons & handlungsorientierte Leerzustände,
    vollständige Tastatur-/ARIA-Semantik, 1 geteilte SSE-Verbindung pro Tab,
    verlustfreies Entwurfs-Handling) mit **obligatorischer Desktop-Visual-QA**
    am tatsächlich ausgelieferten Bundle (`.agents/skills/pingufunk-visual-qa/SKILL.md`,
    ohne Live-Grabs/Downloads).
- **Sicherheits-, Host- & Abnahmepolitik:**
  - **Keine lokalen Container auf macOS** (Nutzerentscheidung 2026-11-01):
    PostgreSQL-18- und Container-Suites laufen ausschließlich auf einem
    freigegebenen Linux-Dev-Host oder in Forgejo CI — niemals Docker/Colima
    lokal auf macOS installieren oder starten.
  - **Prüfartefakte nur vorübergehend** (Nutzerentscheidung 2026-11-16):
    Screenshots, Traces, Logs und temporäre Testdaten nach Abschluss der Prüfung
    restlos entfernen.
  - **Fertige Checkpoints direkt pushen** (Nutzerentscheidung 2026-12-05):
    Verifizierte, kohärente Commits auf `main` direkt nach `origin/main` pushen;
    kein automatisches Produktions-Deployment, kein Live-Library-Grab und kein
    Upstream-PR ohne gesonderte Freigabe.
  - **Kausale Tests:** Jedes Paket enthält kausale Positiv- und Negativ-Tests
    (keine bloßen Status-200- oder Source-String-Assertions). Volle Produkt-Gates
    laufen bei der Umsetzung; beim reinen TODO-Authoring laufen nur lesende
    statische Prüfungen.

---

## Explizite Entscheidungs- & Freigabegates

| Gate   | Betrifft                                             | Entscheidung / Freigabe vor Umsetzung nötig                                                                                                                                                                                                                                                                                                                                                                   |
| ------ | ---------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **G1** | `R1.4a` (Forward-Auth / OIDC)                        | Scope festlegen: (a) Vertrauenswürdige Reverse-Proxy-Forward-Auth (`Remote-User`) strikt hinter einem verifizierten Vertrauensanker (dünner Node-HTTP-Front-Door-Wrapper gegen echte `socket.remoteAddress` bzw. `PINGUFUNK_FORWARD_AUTH_SECRET_FILE` + Loopback-Bind), oder (b) zusätzlich vollständiges OIDC / Multi-User-RBAC? Standard-Empfehlung (KISS): Variante (a); OIDC nur bei expliziter Freigabe. |
| **G2** | `R5.2` (YouTube-Cookies / PO-Token / SponsorBlock)   | Freigabe der strikten Opt-in-Policies: lokale Cookie-Datei (`PINGUFUNK_YOUTUBE_COOKIES_FILE`), PO-Token-Anbindung, Opt-in für FSK-16/18 (`age_limit > 0`) bei ÖR-Kanälen sowie SponsorBlock-Egress (`sponsor.ajay.app`). Standard: alles strikt `false` / Opt-in.                                                                                                                                             |
| **G3** | `R5.3b` (Play Suisse / ServusTV On)                  | Machbarkeits- & DRM-Check vor Implementierung externer Nicht-Filmlisten-Quellen (`Play Suisse`, `ServusTV On`); `Joyn`/`RTL+` bleiben wegen Widevine-DRM & Login dauerhaft ausgeschlossen.                                                                                                                                                                                                                    |
| **G4** | `R6.7` (UI-Internationalisierung DE/EN)              | Entscheidung, ob die Web-UI bewusst deutsch bleibt (mit klarem Hinweis in `README.md`) oder ein schlankes, typsicheres `de`/`en`-Wörterbuch erhält (Standard-Empfehlung: leichtgewichtiges `de`/`en` ohne schweres Framework).                                                                                                                                                                                |
| **G5** | `R8.2b` (Multi-Arch `linux/arm64` in Forgejo CI)     | Prüfung der Runner-Kapazität (QEMU/nativer ARM64-Build inkl. FFmpeg-9.1-APK-Kompilierung) vor Aktivierung in `.forgejo/workflows/ci.yml`.                                                                                                                                                                                                                                                                     |
| **G6** | `R8.2b` (Cosign / Image-Signierung)                  | Freigabe der Schlüssel-/OIDC-Strategie für Cosign-Attestationen; Trivy-CVE-Scan und SBOM laufen unabhängig in `R8.2a`.                                                                                                                                                                                                                                                                                        |
| **G7** | `R8.2b` (CI-Trigger `pull_request` & geplante Läufe) | Explizite Freigabe zur Lockerung des aktuellen `schedule:`-Verbots in `scripts/test/verify-ci-workflows.mjs` für periodische Läufe von `integration.yml` / Dependency-Audits.                                                                                                                                                                                                                                 |

---

## Phasen- und Abhängigkeitsübersicht

| Phase  | Fokus                                                               | Pakete                                                           | Abhängigkeiten                                                                                                                                                                                                                                                                                |
| ------ | ------------------------------------------------------------------- | ---------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **R1** | Sicherheit, SSRF-Transport, Proxy-Architektur, Auth & CSP           | `R1.1`, `R1.2`, `R1.3`, `R1.4a`, `R1.4b`                         | `R1.1` → `R1.2` → `R1.3`; `R1.4a` → `R1.4b` (parallel zu `R1.1`)                                                                                                                                                                                                                              |
| **R2** | Datenbank-Fundament, Katalog-Suchparität, Metadaten & Arr-Inventory | `R2.1a`, `R2.1b`, `R2.2a`, `R2.2b`, `R2.3`, `R2.4a`, `R2.4b`     | `R2.1a` → `R2.1b`, `R2.2a`, `R2.3`, `R2.4a`; `R2.2b` nach `R1.1`+`R2.2a`; `R2.4a` nach `R1.1`+`R2.1a`; `R2.4b` nach `R2.4a`                                                                                                                                                                   |
| **R3** | Matching-Pipeline, Rulesets, Release-Titel, Newznab & SABnzbd       | `R3.1a`, `R3.1b`, `R3.2`, `R3.3`, `R3.4`                         | `R3.1a` sofort startbar; `R3.1b` nach `R3.1a`+`R2.1a`; `R3.2` nach `R2.3`+`R2.4b`+`R3.1a`; `R3.3` nach `R1.3`+`R2.2b`+`R3.2`; `R3.4` nach `R2.1a`                                                                                                                                             |
| **R4** | Disk-Space, Orphan-Cleanup, Worker-Resilienz, Transporte & Medien   | `R4.1`, `R4.2`, `R4.3`, `R4.4a`, `R4.4b`                         | `R4.1` nach `R2.1b`+`R3.4`; `R4.2` nach `R2.1a`; `R4.3` nach `R1.2`+`R1.3`+`R4.1`+`R4.2`; `R4.4a` nach `R4.3`+`R3.3`; `R4.4b` nach `R4.4a`                                                                                                                                                    |
| **R5** | Sendermodule, YouTube-Reife & DACH-Ausbau                           | `R5.1a-1`, `R5.1a-2`, `R5.1b`, `R5.2`, `R5.3a`, `R5.3b`          | `R5.1a-1` nach `R1.1`; `R5.1a-2` nach `R1.1`+`R2.1a`; `R5.1b` nach `R1.2`+`R4.4b`; `R5.2` nach `R1.2`+`R4.4b`; `R5.3a` nach `R5.1a-1`+`R5.1a-2`+`R5.1b`; `R5.3b` nach `R5.3a` (Gate G3)                                                                                                       |
| **R6** | Hochwertige Desktop-UI, UX-Exzellenz & 11 Backend-Features          | `R6.1a`, `R6.1b`, `R6.2`, `R6.3`, `R6.4`, `R6.5`, `R6.6`, `R6.7` | `R6.1a` nach `R1.4b`; `R6.1b` nach `R1.4a`; `R6.2` nach `R3.4`+`R4.1`+`R4.3`+`R6.1a`; `R6.3` nach `R2.2b`+`R2.4b`+`R6.1a`+`R6.1b`; `R6.4` nach `R2.4a`+`R3.1b`+`R6.1a`; `R6.5` nach `R2.1b`+`R2.4a`+`R6.1a`; `R6.6` nach `R1.2`+`R1.4a`+`R2.2b`+`R6.1a`; `R6.7` nach `R6.1a`–`R6.6` (Gate G4) |
| **R7** | Observability, Alerting & Online-Backup                             | `R7.1`, `R7.2`, `R7.3`                                           | `R7.1` nach `R2.1b`+`R6.2`+`R6.5`; `R7.2` nach `R1.4a`+`R4.1`+`R4.2`+`R4.4a`; `R7.3` nach `R2.1a`+`R3.1b`+`R6.1a`                                                                                                                                                                             |
| **R8** | Container-Härtung, CI/Releases & Browser-E2E                        | `R8.1`, `R8.2a`, `R8.2b`, `R8.3`                                 | `R8.1` nach `R1.4b`; `R8.2a` nach `R8.1`; `R8.2b` nach `R8.2a` (Gates G5–G7); `R8.3` nach `R6.1a`–`R6.6`                                                                                                                                                                                      |
| **R9** | Doku-Synchronisation, Gesamtabnahme & Vertragsabschluss             | `R9.1`                                                           | nach Abschluss aller gewählten Pakete `R1.1`–`R8.3`                                                                                                                                                                                                                                           |

---

## Ausführbarer Phasenvertrag

### Phase R1 — Sicherheit, SSRF-Transport, Proxy-Architektur, Auth & CSP

- [x] **R1.1 — Einheitlicher SSRF-fester Undici-HTTP-Transport (DNS-IP-Pinning, Arr-/Webhook-Metadata-Guard & Seed-URL-SSRF)**
  - **Abhängigkeit:** keine — sofort startbar.
  - **Zielowner & Dateien/Symbole:**
    - `package.json`, `yarn.lock` (explizite direkte Abhängigkeit `undici` deklarieren, kein Verlassen auf transitives Next.js-`undici`),
    - Neu: `src/lib/http-transport.ts` (server-only Undici-`Agent`-Factory mit gepinntem DNS-Lookup und expliziter `networkPolicy: "public" | "lan-no-metadata"`),
    - `src/lib/ip-safety.ts` (`assertPublicHostnameResolves`, `assertNotLinkLocalMetadataTarget`),
    - `src/lib/fetch-retry.ts` (`fetchWithRetry`),
    - `src/lib/arr-base-url.ts` (**bleibt strikt Node-frei**, nur reiner IP-Literal-Ausschluss `169.254.*`/`fe80:*`),
    - `src/app/api/settings/route.ts` (serverseitiger DNS-Check via `assertNotLinkLocalMetadataTarget()` beim Speichern von `integration.{sonarr,radarr}.url`),
    - `src/lib/read-only-arr-client.ts` (`fetchArrResponse`), `src/lib/notifications.ts` (LAN-fähige Webhooks wie Ntfy/Gotify mit `networkPolicy: "lan-no-metadata"`),
    - `src/metadata/shows-catalogue.ts` (`SHOWS_URL`), `src/matching/rulesets.ts` (`fetchFromGitHub` / `RULESETS_URL`),
    - `src/transports/download-transfer.ts`, `src/server/subtitles.ts`, `src/server/secondary-audio.ts`, `src/catalogue/sync.ts`, `src/lib/mp4-audio-language.ts`, `src/app/api/settings/test-connection/route.ts`,
    - `test-matrix/domains/matching-protocol.json` (`path_rules` + neue Specs `src/lib/http-transport.test.ts` & `src/lib/ip-safety.test.ts`).
  - **Umsetzung:**
    1. `undici` sauber als direkte Abhängigkeit in `package.json` aufnehmen (`yarn.lock` + `./scripts/pf audit` verifizieren) und in `src/lib/http-transport.ts` eine wiederverwendbare Undici-`Agent`-/`fetch`-Schicht mit benutzerdefiniertem `lookup`-Callback implementieren: prüft `dns.lookup(..., { all: true })` gegen `ip-safety.ts` und pinnt exakt die validierte IP an die TCP-/TLS-Verbindung (schließt das universelle DNS-Rebinding-TOCTOU).
    2. Zwei explizite Policies bereitstellen:
       - `networkPolicy: "public"` (Default): blockiert alle privaten/Loopback-/Link-Local-/Metadata-Adressen; genutzt von `fetchWithRetry` (Standard), `download-transfer`, `subtitles`, `secondary-audio`, `catalogue/sync`, `mp4-audio-language`, `ard`/`zdf`/`arte`/`srf`/`orf` HLS-Fetches, `SHOWS_URL` und `RULESETS_URL` (mit sauber isolierter `isLoopbackTestHttpUrl`-Testausnahme).
       - `networkPolicy: "lan-no-metadata"`: erlaubt RFC-1918-/LAN-/Docker-Bridge-Ziele, blockiert aber DNS-gepinnt strikt Link-Local-Cloud-Metadata (`169.254.0.0/16`, `fe80::/10`); genutzt von `read-only-arr-client.ts` (Sonarr/Radarr) **und** `notifications.ts` (damit selbstgehostete LAN-Ntfy-/Gotify-Webhooks weiterhin funktionieren!).
    3. `assertNotLinkLocalMetadataTarget()` serverseitig in `POST /api/settings` und `read-only-arr-client.ts` erzwingen, ohne `node:dns`/`node:net` in das client-importierte `src/lib/arr-base-url.ts` hineinzuziehen.
  - **Erhaltener Vertrag & Ausschlüsse:** Client-Bundle-Grenze bleibt 100 % Node-frei (`architecture.guard`); selbstgehostete LAN-Arr-Instanzen und LAN-Webhooks bleiben voll funktionsfähig; `redirect: "error"` bleibt überall erhalten.
  - **Binäre Abnahme & Gates:**
    - Kausale Tests (neue `src/lib/http-transport.test.ts` & `src/lib/ip-safety.test.ts`, erweitert in `src/inventory/arr-resilience.test.ts`, `src/lib/notifications.test.ts`, `src/matching/rulesets.test.ts`): DNS-Rebinding-Simulation (2. Lookup liefert `127.0.0.1` / `169.254.169.254`) nutzt gepinnte IP bzw. bricht ab; `integration.sonarr.url = http://169.254.169.254` wird beim Speichern und im Sync abgelehnt; LAN-Ntfy-Webhook (`192.168.1.50`) gelingt, Metadata-Webhook (`169.254.169.254`) wird blockiert; `SHOWS_URL`/`RULESETS_URL` auf private IPs schlagen fehl.
    - Gates: `./scripts/pf check`, `./scripts/pf test --suite protocol.unit --suite transports.unit --suite metadata.unit --suite matrix.self-check --strict` (und `database.postgresql` in CI wegen `yarn.lock`).

- [x] **R1.2 — Einheitliches HTTP- & Pro-Sender-Proxy-Routing (Auth-Proxys, `ProxyAgent` für ORF/SRF/YouTube)**
  - **Abhängigkeit:** `R1.1`.
  - **Zielowner & Dateien/Symbole:**
    - `src/lib/http-transport.ts` (`resolveProxyForScope`, Undici `ProxyAgent`),
    - `src/lib/env.ts` (`RUNTIME_ENV_SPEC`, `SERVER_SECRET_ENVS`), `src/lib/settings-redaction.ts`, `src/lib/credential-settings.ts`, `src/lib/ytdlp-binary.ts` (`getYtdlpProxyUrl`, `testProxy`), `src/lib/logger.ts`,
    - `src/lib/fetch-retry.ts`, `src/transports/{download-transfer,youtube,hls,hls-downloader}.ts`, `src/server/{subtitles,secondary-audio}.ts`,
    - `src/app/api/proxy-test/route.ts`, `src/app/settings/general-settings-cards.tsx` (Proxy-Hinweistext & Scope-Auswahl für Proxy-Test),
    - `.env.example`, `docs/operations/{configuration,troubleshooting}.md`, `docs/development/api-reference.md`.
  - **Umsetzung:**
    1. Zentralen Proxy-Resolver `resolveProxyForScope(scope: "orf" | "srf" | "youtube" | "hls" | "default")` in `src/lib/http-transport.ts` einführen: neue Server-Secrets `PINGUFUNK_PROXY_ORF_URL(_FILE)`, `PINGUFUNK_PROXY_SRF_URL(_FILE)`, `PINGUFUNK_PROXY_YOUTUBE_URL(_FILE)` in `SERVER_SECRET_ENVS` + `RUNTIME_ENV_SPEC` (direkt ohne DB-Legacy-Keys, analog zu `PINGUFUNK_WEBHOOK_URL`) mit Fallback auf `PINGUFUNK_STREAMING_PROXY_URL(_FILE)`; ARD/ZDF/ARTE bleiben standardmäßig direkt.
    2. Authentifizierte `http://`-/`https://`-Proxy-URLs (`user:pass@host:port`) serverseitig zulassen (strict `http:`/`https:` — `socks5(h)://` wird für Undici `ProxyAgent` klar mit validierter Fehlermeldung abgelehnt, da Undici nur HTTP(S)-Proxys trägt), Passwort + Base64-Basic-Auth-Form in `logger.ts` redaktieren und an `yt-dlp` **niemals** per Klartext-`--proxy`-CLI-Arg übergeben (stattdessen über bereinigte Child-Env `HTTPS_PROXY`/`HTTP_PROXY` oder kurzlebige `0600`-Temp-Konfig mit sofortigem `finally`-Unlink).
    3. Undici `ProxyAgent` in `fetchWithRetry` und `downloadFile()` verdrahten:
       - Behebt den **YouTube-Proxy-403-Bug**: `transports/youtube.ts` lädt IP-gebundene `googlevideo.com`-URLs über exakt denselben `youtube`-Proxy wie `yt-dlp`.
       - Schafft die HTTP-Grundlage für geoblocktes ORF-/SRF-Enrichment (`R5.1b`) sowie Untertitel-/Secondary-Audio-Abrufe im selben Scope.
    4. `POST /api/proxy-test` um optionalen `scope` (`default` | `orf` | `srf` | `youtube`) erweitern, die veraltete Proxy-Warnung in `general-settings-cards.tsx` („ohne Zugangsdaten“) aktualisieren und `.env.example` + `docs/operations/configuration.md` im selben Commit pflegen.
  - **Erhaltener Vertrag & Ausschlüsse:** Ohne konfigurierte Proxy-Secrets bleibt jeglicher Traffic direkt; defekte/konfligierende Secret-Dateien schlagen fail-closed fehl.
  - **Binäre Abnahme & Gates:**
    - Kausale Tests (`src/lib/http-transport.test.ts`, `src/lib/env.test.ts` [aktualisierte `SERVER_SECRET_ENVS`-Länge & -Mitgliedschaft], `src/lib/ytdlp.test.ts`, `src/app/api/proxy-test/route.test.ts`, `src/transports/dispatch.test.ts`, `src/app/settings/general-settings-cards.test.tsx`): ORF nutzt AT-Proxy, SRF nutzt CH-Proxy, ARD bleibt direkt; YouTube-Metadata & `downloadFile` teilen denselben Proxy; Proxy-Zugangsdaten leaken weder in Logs noch in `/proc`/argv noch in API-Antworten; `socks5://` wird sauber abgelehnt statt zur Laufzeit zu crashen.
    - Gates: `./scripts/pf check`, `./scripts/pf test --suite protocol.unit --suite transports.unit --suite ui.unit --suite docs.guard --strict`.

- [x] **R1.3 — `yt-dlp`-HLS-Sandbox-Härtung & HMAC-signierte Release-Tokens**
  - **Abhängigkeit:** `R1.1`, `R1.2`.
  - **Zielowner & Dateien/Symbole:**
    - `src/lib/ytdlp-binary.ts` (gemeinsame `buildBaseYtdlpArgs()`-Fabrik), `src/transports/{hls,hls-downloader}.ts`, `src/lib/hls-manifest.ts`,
    - `src/protocol/nzb-release.ts` (`encodeReleaseToken`, `decodeReleaseToken`, `decodeReleaseFromSearchParams`, reine synchrone Signaturprüfung mit injiziertem Schlüssel — kein `@/lib/db`-Import in `nzb-release.ts`!),
    - Neu: `src/lib/release-signing-key.ts` (async Schlüssel-Resolver aus `PINGUFUNK_API_KEY` / optional `PINGUFUNK_TOKEN_SECRET(_FILE)` / `Config["internal.tokenSigningKey.v1"]` / prozess-ephemerem CSPRNG im Read-Only-Modus),
    - `src/protocol/newznab/{serializer,details}.ts`, `src/app/api/newznab/{route,fake_nzb_download/route}.ts`, `src/protocol/sab-request-parsers.ts`, `src/lib/env.ts`, `.env.example`, `docs/operations/configuration.md`, `scripts/ci-detect-scope.mjs`, `test-matrix/domains/matching-protocol.json`.
  - **Umsetzung:**
    1. **Einheitliche `yt-dlp`-Sandbox (`ytdlp-binary.ts`, `hls-downloader.ts`):** Gemeinsame `buildBaseYtdlpArgs()`-Fabrik mit `--ignore-config --no-plugin-dirs --no-remote-components --no-update --no-cache-dir` in `hls-downloader.ts`, `testProxy` und `youtube/metadata.ts` nutzen.
    2. **HLS-Playlist-SSRF-Schutz (`hls.ts`, `hls-manifest.ts`):** Vor Start von `yt-dlp` alle von Pingufunk aufgelösten Varianten-, Segment- und Key-URIs gegen `ip-safety.ts` prüfen und `yt-dlp`-Protokolle auf HTTPS (bzw. kontrollierten Loopback im Test) beschränken, sodass manipulierte `.m3u8`-Playlists keine internen Netzziele oder `file://`-URIs erreichen.
    3. **Lückenlose HMAC-SHA256-Release-Tokens (`v2.<payload>.<sig>`):**
       - Schlüssel-Auflösung über `src/lib/release-signing-key.ts`: (1) `PINGUFUNK_TOKEN_SECRET(_FILE)` falls gesetzt, sonst (2) `PINGUFUNK_API_KEY(_FILE)` falls gesetzt, sonst (3) persistenter Zufallsschlüssel `Config["internal.tokenSigningKey.v1"]` (im Schreibmodus einmalig per CSPRNG erzeugt), sonst (4) im Read-Only-Erststart ohne Env-Key prozess-ephemerer `randomBytes(32)` (niemals aus Default-Konstanten wie `DATABASE_URL` ableiten!).
       - Schlüssel wird in den Route-/Protocol-Einstiegen aufgelöst und synchron an `encodeReleaseToken(release, key)` / `decodeReleaseToken(token, key)` übergeben — `nzb-release.ts` bleibt rein synchron und DB-frei testbar.
       - **Schließt den Legacy-Bypass:** Unsignierte Query-Parameter `encodedUrl`/`encodedTitle`/`encodedExpectations` in `decodeReleaseFromSearchParams()` entfernen (bzw. ablehnen); `/api/newznab/fake_nzb_download` akzeptiert weiterhin signierte `id`/`token`-Parameter.
       - `encodeReleaseToken()` prüft explizit `<= MAX_RELEASE_TOKEN_LENGTH (2048)`: bei Überschreitung ggf. nur optionale Nicht-Identitäts-Metadaten (`category`/`language`) weglassen, niemals `url` oder `mediaExpectations` kürzen — bleibt das Token `> 2048`, deterministisch mit typisiertem Fehler abbrechen.
  - **Erhaltener Vertrag & Ausschlüsse:** Deflate-Bomb-Limits (`2048`/`8192` Bytes), `/api/newznab/fake_nzb_download`-Route und Read-Only-Modus (`PINGUFUNK_WRITES_ENABLED=0`) bleiben intakt; `scripts/ci-detect-scope.mjs` (`DB_PATTERNS`) nimmt `src/lib/release-signing-key.ts` auf.
  - **Binäre Abnahme & Gates:**
    - Kausale Tests (`src/transports/hls.test.ts`, `src/lib/ytdlp.test.ts`, `src/app/api/newznab/route.test.ts`, neue `src/lib/release-signing-key.test.ts`): manipulierte oder unsignierte Tokens und Legacy-`encodedUrl`-Params werden mit `<error code="300"/>` abgewiesen; überlange URLs liefern typisierten Fehler statt unlesbarer Enclosures; Read-Only-Modus startet mit CSPRNG-Schlüssel ohne DB-Schreibversuch; `hls-downloader` setzt alle Sandbox-Flags und lehnt private Segment-/Key-URIs ab.
    - Gates: `./scripts/pf check`, `./scripts/pf test --suite protocol.unit --suite transports.unit --suite ci.workflows --suite docs.guard --suite matrix.self-check --strict`.

- [x] **R1.4a — Web-UI-Auth, Proxy-Vertrauensgrenze, Session-Widerruf, Audit-Log, Gate G1 & `/api/settings`-500-Fix**
  - **Abhängigkeit:** keine — parallel zu `R1.1`–`R1.3` startbar (Forward-Auth/OIDC-Umfang gemäß **Gate G1**).
  - **Zielowner & Dateien/Symbole:**
    - `src/lib/env.ts`, `src/lib/ui-auth.ts`, `src/lib/csrf-guard.ts`, `src/proxy.ts`,
    - `src/app/api/auth/{login,logout,session}/route.ts`, `src/app/api/settings/route.ts`, `src/lib/settings.ts`, `src/lib/logger.ts`,
    - optional bei Gate-G1-Front-Door-Variante: dünner Node-HTTP-Front-Door-Wrapper in `scripts/application-entrypoint.mjs` / `entrypoint.sh` (geschützte Pfade erhalten!),
    - `SECURITY.md`, `docs/operations/{configuration,reverse-proxy}.md`, `.env.example`, `scripts/ci-detect-scope.mjs`.
  - **Umsetzung:**
    1. **Ehrliche Proxy-Vertrauensgrenze für Next.js 16.5:** Da `NextRequest` in Next.js 16.5 keine TCP-`socket.remoteAddress` exponiert und `base-server.js` `x-forwarded-for ??= remoteAddress` setzt (also direkte Clients `X-Forwarded-For` fälschen können):
       - Standardmäßig (ohne explizite Proxy-Vertrauens-Konfiguration) **ignorieren** `ui-auth.ts` (`loginClientKey`, `resolveRequestPublicOrigin`) und `csrf-guard.ts` (`buildAllowedOrigins`) sämtliche `X-Forwarded-*`- und `X-Real-IP`-Header vollständig — kein Rate-Limit-Bypass und keine Host-Injection bei direktem Betrieb!
       - Bei expliziter Reverse-Proxy-Konfiguration: entweder über einen dünnen Node-HTTP-Front-Door-Wrapper (prüft echte `req.socket.remoteAddress` gegen `PINGUFUNK_TRUSTED_PROXIES`-CIDRs und strippt/setzt geprüfte interne Header) **oder** (für Forward-Auth in **Gate G1**) über ein explizites Proxy-Shared-Secret (`PINGUFUNK_FORWARD_AUTH_SECRET_FILE` + empfohlenes Loopback-Bind `127.0.0.1:6767`), niemals blind auf fälschbare `X-Forwarded-For`-Header!
    2. **Serverseitig widerrufbare Sessions & Auth-Audit-Log:**
       - Eindeutiges, KISS-taugliches Revocation-Modell ohne neue DB-Tabelle: `Config["internal.uiSessionEpoch.v1"]` (in `src/lib/ui-auth.ts` kurzzeitig im Prozess gecacht, in `verifyUiSessionToken` gegen Token-Claim `epoch` geprüft; im Schreibmodus erhöht `POST /api/auth/logout` die Epoch bzw. trägt den Session-Nonce in eine zeitbegrenzte Revocation-Liste in `Config` ein, sodass gestohlene Cookies sofort ungültig werden; im Lesemodus sauberer Cookie-Clear + ehrlicher Hinweis). Zusätzlich Idle-Timeout + absolute 7-Tage-TTL.
       - Fehlgeschlagene Logins und `429`-Lockouts strukturiert in `logger` + `activity-log` protokollieren; `SECURITY.md` von der falschen Aussage „globales Login-Rate-Limit“ bereinigen.
    3. **`GET /api/settings`-500-Fix, TMDB-v3-Diagnose & Legacy-Secret-Redaktion:**
       - In `src/app/api/settings/route.ts` `CredentialConfigurationError` einheitlich für **alle** Secrets (TVDB, TMDB, SRG-SSR, Proxy, Arr, API-Key, Webhook) abfangen und als redaktierten Status `"invalid"` melden statt HTTP 500 zu werfen.
       - Nicht-JWT-TMDB-Keys (Legacy-32-Hex) in `/api/settings` als `"invalid"` (mit Hinweis auf TMDB Read Access Token) statt still als `"missing"` melden.
       - Legacy-DB-Fallback-Credentials in `src/lib/settings.ts` beim Lesen via `registerRuntimeSecret()` in `logger.ts` registrieren (inkl. Base64-/URL-kodierter Variante).
  - **Erhaltener Vertrag & Ausschlüsse:** Externe Arr-Routen (`/api`, `/api/download`, `/api/newznab*`, `/api/health`) bleiben von Web-UI-Auth unberührt. Falls `ui-auth.ts` `@/lib/db` nutzt, `scripts/ci-detect-scope.mjs` (`DB_PATTERNS`) aktualisieren (vorzugsweise über einen entkoppelten Epoch-Loader in `src/app/api/auth/*` + `proxy.ts`, damit reine Unit-Tests von `ui-auth.ts` DB-frei bleiben).
  - **Binäre Abnahme & Gates:**
    - Kausale Tests (`src/lib/ui-auth.test.ts`, `src/lib/csrf-guard.test.ts`, `src/proxy.test.ts`, `src/app/api/settings/route.test.ts`): gefälschte `X-Forwarded-For`-/`Remote-User`-Header ohne Vertrauensanker umgehen weder Rate-Limit noch Auth; nach `POST /api/auth/logout` liefert dasselbe Cookie sofort `401`; fehlgeschlagener Login erzeugt Audit-Event; defekte `PINGUFUNK_TMDB_READ_TOKEN_FILE` lässt `GET /api/settings` HTTP 200 mit Status `"invalid"` liefern.
    - Gates: `./scripts/pf check`, `./scripts/pf test --suite protocol.unit --suite ui.unit --suite ci.workflows --suite docs.guard --strict`.

- [x] **R1.4b — Dynamische CSP-Nonces (Next.js 16.5 Standalone) & gehärtete Security-Header**
  - **Abhängigkeit:** `R1.4a`.
  - **Zielowner & Dateien/Symbole:**
    - `src/proxy.ts`, `src/app/layout.tsx`, `next.config.ts`, `docs/operations/reverse-proxy.md`, `SECURITY.md`.
  - **Umsetzung:**
    1. In `src/proxy.ts` pro Request einen kryptografischen Nonce erzeugen, `Content-Security-Policy` mit `'nonce-<...>'` sowohl auf den **weitergeleiteten Request-Headern** (`NextResponse.next({ request: { headers: requestHeaders } })`, zwingend damit Next.js 16.5 den Nonce an eigene Hydration-Scripts heftet!) als auch auf der Response setzen und `'unsafe-inline'` aus `script-src` in Produktion entfernen (`style-src 'self' 'unsafe-inline'` bleibt wegen Tailwind/Radix explizit dokumentiert erhalten).
    2. `RootLayout` (`src/app/layout.tsx`) als `async`-Server-Component umstellen, Nonce über `(await headers()).get("x-nonce")` auslesen und an das Inline-Theme-Script übergeben.
    3. `Cross-Origin-Resource-Policy: same-origin` in `next.config.ts` sowie `Cross-Origin-Opener-Policy: same-origin` konditional nur bei `isHttpsRequest(request)` / `localhost` in `src/proxy.ts` setzen (vermeidet Browser-Console-Warnungen auf reinem LAN-HTTP `http://192.168.x.x:6767`).
  - **Erhaltener Vertrag & Ausschlüsse:** Standalone-Production-Build (`./scripts/pf build`) und Hydration sämtlicher Client-Komponenten arbeiten mit **0 CSP-Verstößen** in der Browser-Konsole.
  - **Binäre Abnahme & Gates:**
    - Kausale Tests (`src/proxy.test.ts`, `src/lib/next-security-headers.test.ts`) + **reale Desktop-Browser-Verifikation gegen das gebaute Standalone-Bundle** (`./scripts/pf build`): Produktions-CSP enthält Nonce und kein `script-src ... 'unsafe-inline'`; 0 CSP- und 0 COOP-Console-Errors auf HTTP-LAN und HTTPS-Origin.
    - Gates: `./scripts/pf check`, `./scripts/pf test --suite protocol.unit --suite ui.unit --strict`, `./scripts/pf build`.

---

### Phase R2 — Datenbank-Fundament, Katalog-Suchparität, Metadaten & Arr-Inventory

- [x] **R2.1a — SQLite-Laufzeit-PRAGMAs, Dual-Backend-Indizes & PG-TLS (`verify-ca`/`verify-full`)**
  - **Abhängigkeit:** keine — sofort startbar.
  - **Zielowner & Dateien/Symbole:**
    - `scripts/create-prisma-client.mjs`, `scripts/database-config.mjs`, `scripts/postgresql-transport.mjs`, `scripts/database-auto-migrate.mjs`, `scripts/postgresql-preflight.mjs`, `scripts/postgresql-row-transform.mjs` (alle `PROTECTED_RUNTIME_SCRIPTS`-Pfade unverändert!),
    - `prisma/schema.prisma`, `prisma/legacy/sqlite/schema.prisma`, neue append-only Migrationen unter `prisma/migrations/` & `prisma/legacy/sqlite/migrations/`,
    - `scripts/check-{sqlite,postgresql}-schema.mjs`, `src/lib/db-schema.test.ts`, `docs/operations/database.md`.
  - **Umsetzung:**
    1. **SQLite-PRAGMAs über `PrismaBetterSqlite3.connect()`-Wrapper (`scripts/create-prisma-client.mjs`):** Da `PrismaBetterSqlite3` keine `onConnect`-Option besitzt, `adapter.connect()` sauber wrappen: pro Verbindung stets `PRAGMA foreign_keys = ON; PRAGMA temp_store = MEMORY; PRAGMA cache_size = -16384;` setzen und schreibende PRAGMAs (`PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;`) strikt hinter Schreibfähigkeit (`PINGUFUNK_WRITES_ENABLED !== "0"` & sauberem `SQLITE_READONLY`-Guard) ausführen, damit Read-Only-Mounts, `check-sqlite-schema.mjs` und WAL-Snapshot-Preflights intakt bleiben.
    2. **Dual-Backend-Schema-Migration (SQLite + PostgreSQL 18):**
       - `@@index([expiresAt])` auf `TvdbSeries`, `TmdbMovie` und `SourceEnrichment`.
       - Zusammengesetzte `Download`-Indizes: `(status, priority, queueOrder, createdAt, id)` für Queue-Polling sowie `(status, completedAt, createdAt)` für History-Pagination & Retention; plus `queueOrder Int @default(0)` für explizite Queue-Sortierung (`R3.4`/`R6.2`).
       - `TopicCategory`: `expiresAt DateTime?` + `@@index([expiresAt])` ergänzen und redundantes `@@index([topic])` entfernen.
       - Clients via `./scripts/pf db:generate` regenerieren sowie `scripts/postgresql-preflight.mjs` (`sourceFieldContract`) und `scripts/postgresql-row-transform.mjs` (`convertRow`, inkl. Default-Backfills für operative Modelle `Download.queueOrder` [Default `0n`] und `TopicCategory.expiresAt` [Default `null`] in historischen SQLite-Snapshots) synchron aktualisieren.
    3. **PG-TLS (`verify-ca`/`verify-full`) & `statement_timeout`:** `scripts/database-config.mjs`, `scripts/postgresql-transport.mjs` und `scripts/database-auto-migrate.mjs` (`buildPostgresqlAutoMigrateClientConfig`, inkl. Durchreichen von `poolConfig.ssl`) auf `sslmode ∈ {disable, prefer, require, verify-ca, verify-full}` (im Migration-Cutover ohne `prefer`) + optionalen `sslrootcert`-Pfad (reguläre Nicht-Symlink-Datei) sowie serverseitiges `statement_timeout` aus `socket_timeout` ausbauen; `connection_limit` bleibt sauber bei `1..20` (dokumentiert in `database.md`).
  - **Erhaltener Vertrag & Ausschlüsse:** Alle 24 `PROTECTED_RUNTIME_SCRIPTS` unverändert; kein stilles Backend-Fallback; historische SQLite-Migrationen niemals ändern.
  - **Binäre Abnahme & Gates:**
    - Kausale Tests (`src/lib/db-schema.test.ts`, `tests/integration/sqlite-runtime.test.ts`, `tests/integration/postgresql-runtime.test.ts`): SQLite-Haupt-DB meldet `journal_mode=wal` (im Schreibmodus) & `foreign_keys=1`; Read-Only-Modus scheitert nicht an `WAL`-PRAGMA; `sslmode=verify-ca`/`verify-full` wird in Config, Transport und Auto-Migrate akzeptiert; SQLite→PG-Preflight & Row-Transform bestehen für historische und neue Snapshots.
    - Gates: `./scripts/pf check`, `./scripts/pf test --suite database.schema --suite database.sqlite --suite docs.guard --strict`, plus `--suite database.postgresql --strict` (CI / PG-Dev-Host).

- [x] **R2.1b — Unabhängiger DB-Wartungs-Scheduler, SQL-History-Retention & leichtgewichtiger Readiness-Check**
  - **Abhängigkeit:** `R2.1a`.
  - **Zielowner & Dateien/Symbole:**
    - Neu: `src/server/db-maintenance.ts` (gestartet & geordnet gestoppt in `src/instrumentation.ts`),
    - `src/lib/cache.ts` (`pruneExpiredDatabaseCaches`), `src/catalogue/sync.ts`,
    - `src/server/history-retention.ts`, `src/lib/settings-schema.ts` (`download.failedRetentionDays`), `src/app/settings/history-retention-card.tsx`,
    - `src/server/runtime-readiness.ts`, `src/app/api/health/route.ts`,
    - `docs/operations/{configuration,troubleshooting}.md`, `scripts/ci-detect-scope.mjs`, `test-matrix/domains/downloads-transports.json`.
  - **Umsetzung:**
    1. **Unabhängiger DB-Wartungs-Scheduler (`src/server/db-maintenance.ts`):** `pruneExpiredDatabaseCaches()` (inkl. abgelaufener `TopicCategory`-Zeilen) aus dem täglichen Filmlisten-Full-Sync lösen und periodisch (z. B. alle 6 h) eigenständig ausführen; auf SQLite zusätzlich `PRAGMA optimize` + nicht-blockierendes `PRAGMA wal_checkpoint(PASSIVE)` fahren.
    2. **SQL-seitige History-Retention (`src/server/history-retention.ts`):** `maxEntries`-Pruning per SQL-`OFFSET`/Cursor-Deletion statt Voll-Load aller beendeten Zeilen in den Node-RAM umbauen; separates Setting `download.failedRetentionDays` (Default `0`, `0..365` Tage) inkl. Feld in `HistoryRetentionCard` ergänzen. **SAB-`history_retention` in `src/downloads/categories.ts` bleibt verbindlich `"-1"`**, damit Sonarr/Radarr Completed Download Handling niemals Healthcheck-Fehler meldet!
    3. **Leichtgewichtiger Readiness-Check (`src/server/runtime-readiness.ts`):** Den 10-Sekunden-Node-Subprozess-Spawn (`scripts/check-database-schema.mjs`) im laufenden `/api/health?mode=ready` entfernen: volle Schema-Prüfung einmal beim Boot (und bei DB-Identitätswechsel) cachen; laufende Readiness-Probes führen nur noch eine zeitgebundene DB-Abfrage durch.
    4. `src/server/db-maintenance.ts` in `DB_PATTERNS` (`scripts/ci-detect-scope.mjs`) und `test-matrix/domains/downloads-transports.json` eintragen.
  - **Erhaltener Vertrag & Ausschlüsse:** `PINGUFUNK_WRITES_ENABLED=0` startet weder Wartungstimer noch schreibt es in die DB; SAB `get_config` behält `history_retention: "-1"`.
  - **Binäre Abnahme & Gates:**
    - Kausale Tests (`src/app/api/health/route.test.ts`, neue `src/server/db-maintenance.test.ts`, `tests/integration/sqlite-runtime.test.ts`): abgelaufene Caches werden ohne Katalog-Sync bereinigt; `pruneDownloadHistory` prunt ohne `findMany`-Vollscan und respektiert `failedRetentionDays`; wiederholte `/api/health?mode=ready`-Calls spawnen 0 Child-Prozesse.
    - Gates: `./scripts/pf check`, `./scripts/pf test --suite transports.unit --suite workers.sqlite --suite database.sqlite --suite ui.unit --suite ci.workflows --suite docs.guard --suite matrix.self-check --strict`, plus `--suite database.postgresql --strict`.

- [x] **R2.2a — Katalog-Suchparität (PG-Stopword-Fix ohne Extensions, `ß`/Akzente/Umlaute, Komposita & `description`-Suche)**
  - **Abhängigkeit:** `R2.1a`.
  - **Zielowner & Dateien/Symbole:**
    - `src/catalogue/types.ts` (`foldCatalogueSearchText` & Subtoken-Generator),
    - `src/catalogue/store-sqlite-schema.ts`, `src/catalogue/store-sqlite.ts`,
    - `src/catalogue/store-pg.ts` (495 LOC → schneiden in `store-pg.ts` + `store-pg-query.ts`),
    - `prisma/schema.prisma`, neue append-only PG-Migration (`prisma/migrations/`), `scripts/check-postgresql-schema.mjs` (`declaredExpressionIndexes`),
    - `scripts/ci-detect-scope.mjs` (`DB_PATTERNS` für `store-pg-query.ts`), `tests/integration/catalogue-runtime.test.ts`, `test-matrix/domains/catalogue-sources.json`.
  - **Umsetzung:**
    1. **100 % Extension-freie PG- & SQLite-Suchparität (kein `pg_trgm`, da `NOSUPERUSER` + custom `?schema=`):**
       - Einheitliches `foldCatalogueSearchText()` in `src/catalogue/types.ts`: `ß → ss`, NFD-Akzent-Entfernung (`é/è/ç/ñ/š → e/c/n/s`), Umlaut- & Digraph-Faltung (`ä/ö/ü` ↔ `ae/oe/ue`), interpunktionsfreie Zweittokens (`heute-show` ↔ `heuteshow`, `M.A.S.H.` ↔ `mash`) sowie kompakte deutsche Komposita-Suffix-Subtokens (_Tatortreiniger_ → _reiniger_).
       - **PostgreSQL (`store-pg.ts` + `CatalogueItem`):** Stopwort-freie `'simple'`-GIN-Indexierung über die normalisierte Suchspalte `searchText` (kein `CREATE EXTENSION`, funktioniert mit `NOSUPERUSER` und jedem `?schema=`, `declaredExpressionIndexes` in `scripts/check-postgresql-schema.mjs` synchronisieren!), sodass Stopwort-only-Titel (_„Es“_, _„Wir“_, _„Unter uns“_, _„Ohne dich“_, _„Für immer“_) und Mehrklausel-Suchen niemals die Text-`WHERE`-Klausel verlieren.
       - **SQLite (`store-sqlite-schema.ts`):** FTS5-Tabelle über denselben vor-normalisierten Suchtext (`foldCatalogueSearchText`) befüllen, sodass `ß ↔ ss`, `é/ç` und `ae/oe/ue` identisch zu PG matchen.
    2. **Kurze Titel & `description`-Feldsuche:**
       - Relevanz-bewusste Sortierung (exakter Titel-/Topic-Treffer vor Präfix-Treffern, dann `broadcastAt DESC`), damit kurze Titel (_„M“_, _„24“_) nicht durch `fetchLimit` abgeschnitten werden.
       - Queries mit `fields: ["description"]` niemals fälschlich in den `title/topic/channel`-FTS-Vorfilter drücken, sondern über dedizierten `description`-Index/Filter auswerten.
    3. `store-pg.ts` sauber in `store-pg.ts` + `store-pg-query.ts` schneiden und `store-pg-query.ts` in `DB_PATTERNS` eintragen.
  - **Erhaltener Vertrag & Ausschlüsse:** Kein `CREATE EXTENSION` auf PG; lockfreier `syncGeneration`-Swap, `fillfactor = 80` HOT-Updates und partielle `md5()`-Video-URL-Indizes bleiben erhalten.
  - **Binäre Abnahme & Gates:**
    - Identische Dual-Backend-Paritätstests in `tests/integration/catalogue-runtime.test.ts` (SQLite + PostgreSQL): `"strasse"` findet `"Die Straße nach München"`; `"Cafe"`/`"Amelie"` findet `"Café"`/`"Amélie"`; `"Muenchen"` findet `"München"`; `"Unter uns"`, `"Es"`, `"Wir"` finden Einträge jenseits der neuesten 600 Zeilen; `"heuteshow"` findet `"heute-show"`; `"Reiniger"` findet `"Der Tatortreiniger"`; `"24"`/`"M"` gehen nicht im `fetchLimit` unter; `fields: ["description"]` liefert echte Treffer.
    - Gates: `./scripts/pf check`, `./scripts/pf test --suite database.schema --suite catalogue.sqlite --suite database.sqlite --suite ci.workflows --suite matrix.self-check --strict`, plus `--suite database.postgresql --strict`.

- [x] **R2.2b — Filmliste-Parser, `Geo`-Ingestion, Sync-Timeouts & `catalogueUpdatedAt`-Parität**
  - **Abhängigkeit:** `R1.1`, `R2.2a`.
  - **Zielowner & Dateien/Symbole:**
    - `src/catalogue/filmliste-parser.ts` (493 LOC → inkl. `filmliste-row.ts`), `src/catalogue/types.ts`, `src/catalogue/sync.ts` (505 LOC → inkl. `sync-http.ts` / `sync-scheduler.ts`),
    - `src/catalogue/store-sqlite-schema.ts`, `src/catalogue/store-sqlite.ts`, `src/catalogue/store-pg.ts`,
    - `prisma/schema.prisma`, neue PG-Migration (`CatalogueItem.geo String @default("")`),
    - `src/app/api/settings/route.ts` (Auto-Resync bei `POST` **und** `DELETE` von `catalogue.minDurationSeconds`),
    - `scripts/ci-detect-scope.mjs`, `test-matrix/domains/catalogue-sources.json`.
  - **Umsetzung:**
    1. **Filmliste-`Geo`-Spalte (`fields[18]`) einlesen & persistieren** (`DE`, `AT`, `CH`, `DE-AT-CH`, `EU`) in SQLite & PG `CatalogueItem` und in `ApiResultItem.geo` verfügbar machen.
    2. **Parser- & Sync-Bugs beheben:**
       - Zeitzonen-Fix: Header-UTC-Zeitstempel `currentArray[1]` statt CET/CEST `currentArray[0]` nutzen; Fallback `parseBroadcastDate` als `Europe/Berlin` statt `Date.UTC` parsen.
       - `catalogueEntryId` (`types.ts`): `urlVideoLow` als Fallback in den Hash aufnehmen.
       - HTTP-Fetch-Timeout (3 Min) sauber von Dekompressions-/DB-Ingest-Timeout (10 Min) trennen, damit langsame NAS-/PG-Full-Syncs nicht mitten im Upsert abbrechen.
       - Geplanter Daily-Full-Sync behält konditionales GET (`If-None-Match` / `If-Modified-Since`); nur explizites manuelles `forceFull: true` umgeht Conditional-GET.
    3. **`catalogueUpdatedAt`-Parität:** SQLite `replaceAll` behält (analog zu PG) für unveränderte Zeilen den bisherigen `catalogueUpdatedAt`-Wert, sodass `recent({ sortBy: "catalogueUpdatedAt" })` auf beiden Backends identisch sortiert.
    4. **Reaktion auf `catalogue.minDurationSeconds`:** Sowohl bei `POST /api/settings` als auch bei `DELETE /api/settings?key=catalogue.minDurationSeconds` (im Schreibmodus) asynchronen Katalog-Full-Sync anstoßen.
    5. Alle neuen `src/catalogue/*`-Dateien mit `@/catalogue/store`-/`@/lib/db`-Import in `DB_PATTERNS` (`scripts/ci-detect-scope.mjs`) und `test-matrix/domains/catalogue-sources.json` aufnehmen.
  - **Erhaltener Vertrag & Ausschlüsse:** O(1)-Heap-Streaming und Empty-Payload-Schutz bleiben intakt.
  - **Binäre Abnahme & Gates:**
    - Kausale Tests (`src/catalogue/filmliste-parser.test.ts`, `tests/integration/catalogue-runtime.test.ts`, `src/app/api/settings/route.test.ts`): `Geo` aus Spalte 18 landet in SQLite & PG; CET/CEST-Datum ohne 1–2-h-Drift; zwei unterschiedliche `urlVideoLow`-only-Zeilen erhalten getrennte IDs; geplanter Daily-Full-Sync sendet `If-None-Match`; SQLite & PG liefern identische `catalogueUpdatedAt`-Sortierung; `POST` & `DELETE` auf `catalogue.minDurationSeconds` triggern Sync.
    - Gates: `./scripts/pf check`, `./scripts/pf test --suite database.schema --suite catalogue.sqlite --suite sources.unit --suite protocol.unit --suite ci.workflows --suite matrix.self-check --strict`, plus `--suite database.postgresql --strict`.

- [x] **R2.3 — Metadaten-Schicht: TVDB-v4-Lokalisierung, TMDB-Langläufer-Batching, Specials, Movie-Aliases & `TopicCategory`-TTL**
  - **Abhängigkeit:** `R2.1a`.
  - **Zielowner & Dateien/Symbole:**
    - `prisma/schema.prisma`, `prisma/legacy/sqlite/schema.prisma` + Dual-Backend-Migration (`TvdbEpisode.absoluteNumber Int?`),
    - `scripts/postgresql-preflight.mjs`, `scripts/postgresql-row-transform.mjs` (für operatives Modell `TvdbEpisode`!),
    - `src/metadata/{tvdb,series,movies,category}.ts`, `src/metadata/tmdb/{client,series,movies,search}.ts`,
    - `src/lib/youtube-mapping.ts` (Season-0-Prüfung),
    - `test-matrix/domains/metadata-inventory.json` (neue Specs `src/metadata/tvdb.test.ts`, `src/metadata/category.test.ts`).
  - **Umsetzung:**
    1. **TVDB v4 Lokalisierung & Pagination (`src/metadata/tvdb.ts`):** Deutschen Serientitel über `/series/{id}/translations/deu` abrufen (statt das `nameTranslations`-String-Array als Map zu lesen); Episoden paginiert inkl. deutscher Übersetzungen (`/episodes/default/deu` mit Fallback) laden und `absoluteNumber` in `TvdbEpisode.absoluteNumber` persistieren.
    2. **Kein TVDB-Shadowing (`src/metadata/series.ts`):** Wenn TVDB nur englische Serien-/Episodentitel liefert und TMDB konfiguriert ist, gezielt deutsche Titel & DACH-Aliase aus TMDB `de-DE` ergänzen.
    3. **TMDB-Langläufer & Specials (`src/metadata/tmdb/series.ts`):** Staffeln gebündelt via `append_to_response=season/1,…,season/20` (bis 20 Staffeln/Request) + begrenzte Parallelität + fehlertolerante Einzelstaffel-Isolation abrufen, sodass 55+-Staffel-Serien (_Tatort_, _Polizeiruf 110_, _Der Alte_, _SOKO_) zuverlässig im Budget bleiben. **Season 0 (Specials)** einbeziehen statt zu überspringen.
    4. **TMDB-Filme & Radarr-Lokalisierung (`tmdb/movies.ts`, `metadata/movies.ts`):** `append_to_response=alternative_titles` abrufen und in `TmdbMovie.aliasesJson` speichern; bei englischem `ArrMovie`-Eintrag fehlenden `germanTitle` aus TMDB ergänzen.
    5. **`TopicCategory` gegen dauerhafte `"unknown"`-Vergiftung härten (`metadata/category.ts`, `tmdb/search.ts`):** Kurzlebige Negativ-TTL (1 h für `"unknown"`, bei unkonfiguriertem TMDB-Key gar nicht dauerhaft schreiben), 30-Tage-TTL für bestätigte `"movie"`/`"tv"`, race-freies `upsert`, begrenztes Budget/Concurrency in `getCategoriesForTopics()` und `readBoundedProviderJson` + Zod in `searchMulti()`.
  - **Erhaltener Vertrag & Ausschlüsse:** Pillar 1 (`src/metadata/`) importiert weiterhin niemals Pillar 2 (`src/inventory/`). Ohne TVDB-/TMDB-Keys greift der saubere Arr-Snapshot- + `data/shows.json`-Fallback.
  - **Binäre Abnahme & Gates:**
    - Kausale Tests (`src/metadata/tmdb/{series,movies,search}.test.ts`, neue `src/metadata/{tvdb,category}.test.ts`): 55-Staffel-TMDB-Serie läuft in `<= 4` Requests inkl. Season 0; TVDB v4 liest `deu` aus `/translations/deu` & speichert `absoluteNumber`; englischer TVDB-Stand blockiert TMDB-`de-DE`-Ergänzung nicht; TMDB-Film füllt `aliasesJson`; fehlender TMDB-Key vergiftet `TopicCategory` nicht dauerhaft.
    - Gates: `./scripts/pf check`, `./scripts/pf test --suite database.schema --suite metadata.unit --suite inventory.sqlite --suite database.sqlite --suite matrix.self-check --strict`, plus `--suite database.postgresql --strict`.

- [x] **R2.4a — Arr-Inventory-Skalierung, Delta-Upsert, leichtgewichtige Ziel-API & Availability-Performance**
  - **Abhängigkeit:** `R1.1`, `R2.1a`.
  - **Zielowner & Dateien/Symbole:**
    - `src/inventory/{sonarr-provider,radarr-provider,sync,store}.ts` (`store.ts` 461 LOC & `sync.ts` 415 LOC modular schneiden),
    - `src/lib/settings-schema.ts` (`integration.sonarr.inventoryMaxMiB`), `src/app/settings/arr-integration-card.tsx` (generalisieren für mehrere Felder je Arr-Karte + neues Sonarr-MiB-Feld),
    - `src/orchestration/{availability,episode-availability}.ts` (`episode-availability.ts` 441 LOC schneiden), `src/app/api/inventory/route.ts`,
    - `docs/operations/configuration.md`, `docs/development/api-reference.md`, `scripts/ci-detect-scope.mjs` (`DB_PATTERNS`, falls geschnittene Teilmodule von `inventory/{store,sync}.ts` `@/lib/db` importieren).
  - **Umsetzung:**
    1. **Große Sonarr-Bibliotheken (>1.000 Serien / >50.000 Episoden):**
       - Neues Setting `integration.sonarr.inventoryMaxMiB` (Default `16`, `1..64` MiB, analog zu Radarr) samt Eingabefeld in `ArrIntegrationCard` (beseitigt die 5-MiB-Decke auf `api/v3/series`).
       - Episoden-Abruf für `monitored === false`-Serien überspringen; aktive Serien mit begrenzter Parallelität (4–6) statt seriell N+1 laden; doppeltes `structuredClone`-Cache-Thrashing in `sonarr-provider.ts` abstellen.
       - Atomares Voll-Delete+Reinsert in einer 60-s-Transaktion durch deterministisches **Per-Series-/Per-Movie-Delta-Upsert** (inkl. Streaming-Hash statt Gesamt-JSON im Node-Heap) ersetzen.
    2. **`computeInventoryAvailability()`-Query-Sturm & Summary-Parität beheben:**
       - Sequentielle `await store.search()`-Schleife (1.500+ sequentielle DB-Queries bei großen Bibliotheken!) in `availability.ts` durch gebatchte/begrenzt parallele Katalog-Lookups ersetzen und Summary-Zähler `available` an die Filtersemantik (`available` inkl. `ad_or_ov_only` bzw. getrennte Zähler inkl. `matchBlockedCount`) angleichen.
       - Leichtgewichtigen Modus `GET /api/inventory?mode=targets` einführen (liefert nur `ArrSeries`/`ArrMovie`-IDs & Titel ohne Katalog-Matching), damit `MatchDebugger` und `/rulesets`-Autocomplete beim Öffnen niemals eine teure Gesamt-Verfügbarkeitsberechnung auslösen!
  - **Erhaltener Vertrag & Ausschlüsse:** Strikt Read-Only gegen Sonarr/Radarr, versionsgate-frei (Sonarr v3–v5+, Radarr v3–v7+) mit Per-Row-Fehlerisolation.
  - **Binäre Abnahme & Gates:**
    - Kausale Tests (`src/inventory/{arr-resilience,radarr-provider}.test.ts`, `tests/integration/metadata-inventory-runtime.test.ts`, `src/app/shows/page.test.tsx`): >5-MiB-Sonarr-Antwort mit erhöhtem `inventoryMaxMiB` gelingt; unüberwachte Serien lösen 0 Episoden-Calls aus; 1 geänderte Serie schreibt nur diese Serie; `?mode=targets` führt 0 Katalog-Queries aus; `summary.matchBlockedCount` stimmt exakt mit den Zeilen überein.
    - Gates: `./scripts/pf check`, `./scripts/pf test --suite metadata.unit --suite inventory.sqlite --suite ui.unit --suite ci.workflows --suite docs.guard --strict`, plus `--suite database.postgresql --strict`.

- [x] **R2.4b — Cutoff-/Upgrade-Tracking & Arr-Profil-/Tag-Bewusstsein**
  - **Abhängigkeit:** `R2.4a`.
  - **Zielowner & Dateien/Symbole:**
    - `prisma/schema.prisma`, `prisma/legacy/sqlite/schema.prisma` + Dual-Backend-Migration (`ArrSeries`, `ArrEpisode`, `ArrMovie`: `tagsJson`, `qualityProfileId`, `languageProfileId`, `minimumAvailability`, `isAvailable`, `absoluteEpisodeNumber`, `sceneSeasonNumber`, `sceneEpisodeNumber`, `sceneAbsoluteEpisodeNumber`, `cutoffUnmet`, `currentQuality`, `currentLanguagesJson`),
    - `src/inventory/{sonarr-provider,radarr-provider,sync,store,types}.ts`, `src/metadata/sonarr-metadata.ts`,
    - `src/lib/settings-schema.ts` (`integration.sonarr.tagFilter`, `integration.radarr.tagFilter`, `inventory.includeCutoffUnmet`), `src/app/settings/arr-integration-card.tsx`,
    - `src/orchestration/{availability,episode-availability,movie-availability,sonarr-rss-inventory}.ts`, `src/server/enrichment-worker.ts` (464 LOC modular schneiden),
    - `docs/operations/configuration.md`, `scripts/ci-detect-scope.mjs`.
  - **Umsetzung:**
    1. Aus Sonarr/Radarr API v3 zusätzlich `tags`, `qualityProfileId`, `languageProfileId`, `seasons[].monitored`, `minimumAvailability`/`isAvailable`, `absoluteEpisodeNumber` + `scene*`-Nummern sowie `api/v3/wanted/cutoff` (`cutoffUnmet` + aktuelle Datei-Qualität/-Sprache) einlesen.
    2. Optionale Tag-Filterung (`integration.{sonarr,radarr}.tagFilter`) und Opt-in `inventory.includeCutoffUnmet` (Default `false`, schaltbar für 720p→1080p- / EN→DE-Upgrades) in Inventory-Abfragen, RSS-Sync, Enrichment-Warmup und `/api/inventory` verdrahten und in `ArrIntegrationCard` bedienbar machen; unveröffentlichte Radarr-Filme (`!isAvailable`) sauber kennzeichnen/aussparen.
  - **Erhaltener Vertrag & Ausschlüsse:** Bei `inventory.includeCutoffUnmet = false` und leerem `tagFilter` bleibt das bestehende Verhalten zu 100 % unverändert. Sonarr/Radarr bleiben strikt Read-Only.
  - **Binäre Abnahme & Gates:**
    - Kausale Tests (`src/inventory/arr-resilience.test.ts`, `tests/integration/metadata-inventory-runtime.test.ts`): `cutoffUnmet`-Einträge erscheinen bei aktiviertem Flag im Wanted-Snapshot, RSS und Warmup, bei `false` nicht; Tag-Filter schließt ungetaggte Serien/Filme aus; `absoluteEpisodeNumber` und `scene*`-Nummern werden persistiert.
    - Gates: `./scripts/pf check`, `./scripts/pf test --suite database.schema --suite metadata.unit --suite inventory.sqlite --suite database.sqlite --suite ui.unit --suite ci.workflows --suite docs.guard --strict`, plus `--suite database.postgresql --strict`.

---

### Phase R3 — Matching-Pipeline, Ruleset-Engine, Release-Titel & Newznab-/SABnzbd-Protokolle

- [x] **R3.1a — Sofort-Fix aller 110 Bundled-Rulesets & Ruleset-Evaluator-/Generator-Bugs**
  - **Abhängigkeit:** keine — sofort startbar (reiner Bugfix ohne Schema-Migration!).
  - **Zielowner & Dateien/Symbole:**
    - `src/matching/{series-rulesets,rulesets,ruleset-eval,ruleset-generator,ruleset-pattern-analyzer}.ts`,
    - `src/app/rulesets/ruleset-json-help.tsx`.
  - **Umsetzung:**
    1. **110/110 Bundled-Rulesets reparieren:** In `src/matching/series-rulesets.ts` statt `ruleset.mediaId` die kanonische TVDB-ID `const tvdbId = ruleset.media?.media_tvdbId ?? ruleset.mediaId` verwenden (und in `rulesets.ts` beim Laden konsistent normalisieren), damit `tvdbCache` und `getBaseSeriesMetadata()` für alle 110 Einträge in `data/rulesets.json` korrekt treffen.
    2. **Evaluator-Bugs beheben (`ruleset-eval.ts`, `series-rulesets.ts`):**
       - `"LowerThan"` aus `data/rulesets.json` (_Doctor Who_) in `filterMatches` / beim Laden sauber auf `"LessThan"` normalisieren.
       - Faktor `* 60` in `GreaterThan`/`LessThan` **ausschließlich** für `filter.attribute === "duration"` anwenden (`size` und `timestamp` direkt numerisch vergleichen).
       - `ItemTitleExact` (strikter normalisierter Exaktvergleich) und `ItemTitleIncludes` (echter Teilstring-/Token-Abgleich) sauber trennen.
       - Topic-Lookup in `rulesets.ts` über normalisierten Schlüssel (`normalizeMatchText`) statt exakt case-sensitivem `Map.get(topic)`.
    3. **Generator- & Hilfe-Bugs ohne DAG-Verstoß beheben:**
       - `ruleset-pattern-analyzer.ts`: das ungültige Feld `value: ""` aus `{ type: "regex", ... }` entfernen (besteht dann `.strict()`-Zod beim UI-Save/Dry-Run); fehlende Muster `Staffel X ... Episode Y` und `\d{1,2}\. \w+ \d{4}` ergänzen.
       - `ruleset-generator.ts`: Da `matching -> orchestration` laut `ALLOWED_TARGETS` verboten ist (`queryContent` liegt in `orchestration`), `searchContent` entweder über einen lokalen `@/catalogue/store`-Adapter (`matching -> catalogue` ist zulässig!) oder als Pflicht-Parameter ohne `queryMediathekView`-Default auflösen; Mindestdauer aus bekannter Episodenlaufzeit ableiten statt pauschal `15` min hart einzutragen.
       - `ruleset-json-help.tsx` an das reale Zod-Schema angleichen (ungültige `StartsWith`/`EndsWith`/`replacement`-Beispiele entfernen).
  - **Erhaltener Vertrag & Ausschlüsse:** `src/matching/ruleset-eval.ts` bleibt 100 % Node-frei (client-importiert in `/rulesets`); `data/rulesets.json` bleibt ohne destruktive Umschreibung kompatibel; ReDoS-Prüfung (`safe-regex.ts`) bleibt aktiv.
  - **Binäre Abnahme & Gates:**
    - Kausale Regressionstests (`src/matching/{rulesets,ruleset-generator,ruleset-pattern-analyzer,pipeline}.test.ts`): reale Bundled-Fixture (`mediaId: 2, media_tvdbId: 329324` + _Doctor Who_ `LowerThan`) matcht korrekt gegen TVDB `329324`; `size GreaterThan 1000` multipliziert nicht mit 60; `ItemTitleExact` lehnt Teilstring ab, den `ItemTitleIncludes` akzeptiert; auto-generiertes Ruleset besteht `rulesetSaveSchema.parse()`.
    - Gates: `./scripts/pf check`, `./scripts/pf test --suite protocol.unit --suite data.validate --strict`.

- [x] **R3.1b — Ruleset-Power-Features (Negativ-Filter, Offsets, Priorität, Bundled-API & `/api/rulesets/suggest`)**
  - **Abhängigkeit:** `R3.1a`, `R2.1a`.
  - **Zielowner & Dateien/Symbole:**
    - `prisma/schema.prisma`, `prisma/legacy/sqlite/schema.prisma` + Dual-Backend-Migration (`GeneratedRuleset`: Ablösen des starren `@@unique([tvdbId, topic])` zugunsten mehrerer Rulesets pro Show/Topic, plus `priority Int @default(0)`, `seasonOffset Int @default(0)`, `episodeOffset Int @default(0)`, `staticSeason Int?`, `seasonMapJson String @default("{}")`, `extractField String @default("title")`),
    - `scripts/postgresql-preflight.mjs`, `scripts/postgresql-row-transform.mjs` (für operatives Modell `GeneratedRuleset`!),
    - `src/matching/{ruleset-eval,rulesets,series-rulesets,ruleset-generator,ruleset-pattern-analyzer}.ts`,
    - `src/lib/config-backup.ts`, `src/app/api/settings/{import,export}/route.ts` (vollständiger Umbau weg von `where: { tvdbId_topic }`, deterministische Inhalts-/ID-Matching-Identität + ReDoS-Check auch für `NotRegex` & `replace`),
    - `src/app/api/rulesets/route.ts`, `src/app/api/rulesets/test/route.ts`, neu `src/app/api/rulesets/suggest/route.ts`,
    - `tests/integration/{postgresql-rule-identity,postgresql-schema-catalog,sqlite-runtime}.test.ts`,
    - `docs/development/api-reference.md`, `scripts/ci-detect-scope.mjs`, `test-matrix/domains/matching-protocol.json`.
  - **Umsetzung:**
    1. **Filter- & Transform-Ausbau (strikt Node-frei in `ruleset-eval.ts`):** Negative Operatoren (`NotExactMatch`, `NotContains`, `NotRegex`), optionales `caseInsensitive?: boolean` auf Regex-Filtern, auswählbares Quellfeld (`title` | `description` | `topic` | `url_website`) für `seasonRegex`/`episodeRegex`, sowie `{ type: "replace", field, pattern, replacement }` in `titleRegexRules` (ReDoS-geprüft via `safe-regex.ts`).
    2. **Koordinaten-Mapping & Priorität:** `seasonOffset`, `episodeOffset`, `staticSeason`, `seasonMap` (`{"2024": 8}`) und `priority` in Evaluator, `series-rulesets.ts` und `rulesets.ts` (`loadGeneratedRulesets()` nach `priority` sortieren; `addGeneratedRuleset()` nur nach `entry.id` deduplizieren statt Geschwister-Rulesets mit gleicher `tvdbId` zu löschen; `ruleset-generator.ts` von `findUnique({ tvdbId_topic })` auf `findFirst` + Transaktions-Guard umstellen).
    3. **Config-Backup & Import/Export sauber nachziehen:** `settings/export/route.ts` projiziert alle neuen Felder; `config-backup.ts` + `settings/import/route.ts` nutzen eine stabile natürliche Identität (z. B. normalisierte Signatur `(tvdbId, topic, priority, matchingStrategy, filters)` bzw. erhaltene `id`) für mehrere Rulesets je `(tvdbId, topic)`, bleiben rückwärtskompatibel zu alten `pingufunk_config_v1`-Backups und prüfen `NotRegex` & `replace.pattern` auf ReDoS.
    4. **Bundled-Einsicht, Episoden-Dry-Run & Auto-Suggest-API:**
       - `GET /api/rulesets?includeBundled=1` liefert zusätzlich schreibgeschützte gebündelte Rulesets (`source: "bundled" | "user"`).
       - `POST /api/rulesets/test` löst bei übergebener `tvdbId` gegen `resolveSeries` + Stage-3-Laufzeit-Guard bis zur konkreten Ziel-Episode auf.
       - Neuer schreibfreier Endpunkt `POST /api/rulesets/suggest` (`withApiHandler({ csrf: true, requireWrites: false })`) schlägt per `ruleset-pattern-analyzer.ts` gegen den lokalen Katalog einen getesteten Entwurf vor.
  - **Erhaltener Vertrag & Ausschlüsse:** Rulesets bleiben bewusst **TVDB-Serien-only** (Filme laufen über TMDB/Radarr in `R3.2`); `data/shows.json` bleibt statischer/Opt-in-Seed ohne DB-CRUD; `src/matching/ruleset-eval.ts` bleibt 100 % Node-frei; `POST /api/rulesets/suggest` schreibt 0 Zeilen in die DB.
  - **Binäre Abnahme & Gates:**
    - Kausale Tests (`src/matching/rulesets.test.ts`, `src/lib/config-backup.test.ts`, neue API-Specs für `/api/rulesets/suggest` & `/api/rulesets/test`, aktualisierte Integrationstests `postgresql-rule-identity`, `postgresql-schema-catalog`, `sqlite-runtime`): `NotContains` schließt `"Making of"` aus; `seasonMap` mappt `S2024E01 → S08E01`; `replace`-Regel bereinigt Titel; zwei Rulesets auf gleichem `(tvdbId, topic)` koexistieren inkl. Config-Backup-Export/Import; `POST /api/rulesets/suggest` funktioniert unter `PINGUFUNK_WRITES_ENABLED=0`.
    - Gates: `./scripts/pf check`, `./scripts/pf test --suite database.schema --suite protocol.unit --suite protocol.sqlite --suite database.sqlite --suite ci.workflows --suite docs.guard --suite matrix.self-check --strict`, plus `--suite database.postgresql --strict`.

- [x] **R3.2 — Matching-Pipeline-Präzision: Konfliktschutz, Multi-Episode, Daily, Anime, Filme & PAL-Toleranz**
  - **Abhängigkeit:** `R2.3`, `R2.4b`, `R3.1a`.
  - **Zielowner & Dateien/Symbole:**
    - `src/matching/{series-episode-match,series-rulesets,series-candidates,series-programme,movies,title-normalize,release-title}.ts`,
    - `src/lib/{german-date,verified-duration,ruleset-identity,newznab-taxonomy}.ts`, `src/types/index.ts` (`findEpisodeByAirDate`, `pairedEpisodes`),
    - `src/protocol/newznab/item-builder.ts` (Übergabe von `isDocumentary` an `resolveMediaCategories`).
  - **Umsetzung:**
    1. **Stufe-2-Titelkonflikt-Schutz (`series-episode-match.ts`):** Wenn Kandidat und Metadaten-Episode beide konkrete, nicht-platzhalterhafte Titel besitzen, die sich klar widersprechen, überschreibt `coordinateMatches` (S/E + Laufzeit) den Titelkonflikt nicht länger — sauber als `alias_conflict` abweisen.
    2. **Multi-Episode-Matching in Stufe 2 (`S01E01E02`, `S01E01-E02`):** Von `parseEpisodeFromTitle` geparste konsekutive Doppelfolgen (und erweiterbar `pairedEpisodes: TvdbEpisode[]` in `src/types/index.ts`, sauber geprüft gegen Summenlaufzeit) direkt in Stufe 2 matchen, statt `sourceEpisodes.length !== 1` pauschal zu verwerfen.
    3. **Natives Stufe-2-Daily-Matching & Datum-/Zeitzonen-Fixes:**
       - Daily-Serien (`seriesType === "daily"` oder `seasonNumber > 1950`) direkt in Stufe 2 über Titeldatum oder `contentDates.broadcastAt` matchen; auch in Stufe 3 (`ItemTitleEqualsAirdate`) `contentDates.broadcastAt` statt `filmlisteTimestamp` als Fallback nutzen.
       - `parseGermanDate` (`src/lib/german-date.ts`, client-sicher Node-frei!) um einstellige Tage/Monate (`7.6.2024`) und UTC-sichere Datumsbildung erweitern; `findEpisodeByAirDate` auf UTC-Datumsschlüssel vereinheitlichen; `generateTitle` stempelt bei `episode.aired === null` niemals `new Date()` auf.
    4. **Echtes Anime-Absolute-Numbering & Koordinaten-Parser:**
       - Persistiertes `absoluteEpisodeNumber` (aus `R2.3`/`R2.4b`) in `getDesiredEpisodes` und `ByAbsoluteEpisodeNumber` bevorzugen (Fallback auf sortierte Position nur bei fehlendem Feld).
       - `parseEpisodeFromTitle` erweitern um `1x02`, `S01 E02`, `S01 / E02`, Entfernen von `Teil 1 von 6` aus `episodeName`, Leerzeichen in `(1 / 6)` sowie konfliktfreie Kombinationen wie `"Folge 1 (1/6)"`.
    5. **Film-Matching & Remake-Sicherheit (`movies.ts`, `title-normalize.ts`):**
       - `item.productionYear` / `sourceProductionYear(item)` aus Beschreibungen auswerten, wenn `(YYYY)` im Titel fehlt; exakte Titel mit klarem `year_conflict` oder Laufzeitverstoß in ID-basierten Filmsuchen nicht als generische RSS-Treffer durchreichen.
       - In `normalizeMovieTitle` `ä/ö/ü/ß → ae/oe/ue/ss` + Diakritika (`Amélie` ↔ `Amelie`, `Grosse` ↔ `Große`) falten; in `stripMovieSuffixesAndYear` `(klare Sprache)`, `(Gebärdensprache)`, `(DGS)`, `(ÖGS)`, `(OmdU)`, `(Originalton)` entfernen.
    6. **PAL-25fps-Toleranz, Ausreißer-resistenter Staffel-Median & Dokus:**
       - 25fps-PAL-Speedup (~4,17 %) bei Laufzeitprüfungen sauber berücksichtigen und in `buildSeasonConsistentRuntimes` einen ausreißer-resistenten getrimmten Median nutzen (1 langes Finale deaktiviert nicht die ganze Staffel); Kurzepisoden mit bekannter positiver Episodenlaufzeit nicht vor Stufe 3 durch `shouldSkipItem` blockieren.
       - Dokumentations-Sammelsendungen (`ZDFinfo Doku`, `Terra X`, `ARTE Reportage`, `37 Grad`, `NDR Story`) in `ruleset-identity.ts` berücksichtigen und `isDocumentary` (`5080`) in `item-builder.ts` an `resolveMediaCategories` übergeben.
    7. Hotspots `series-episode-match.ts` (425 LOC) und `series-rulesets.ts` (407 LOC) modular schneiden.
  - **Erhaltener Vertrag & Ausschlüsse:** Lineare 4-Stufen-Präzedenz, Sequel-Schutz (`movie-sequel.ts`), Bestandsparität (`/shows` = Newznab) und Verzicht auf versteckte Titelwort-Blacklists bleiben unverändert.
  - **Binäre Abnahme & Gates:**
    - Kausale Tests (`src/matching/{sonarr-matcher,movie-matcher,pipeline,stability-fixes}.test.ts`): `(S01/E01)` mit gegensätzlichem konkreten Episodentitel wird abgewiesen; `S01E01E02`-Doppelfolge matcht ohne `shows.json`; `"7.6.2024"` matcht in Stufe 2 zeitzonensicher in `Europe/Berlin`; `Dune (2021)` taucht bei `tmdbid`-Suche nach `Dune (1984)` nicht auf; `"Grosse Freiheit"` und `"Film (klare Sprache)"` matchen exakt; Anime nutzt echtes `absoluteEpisodeNumber`; 45-min-Film im 25fps-PAL-Tempo (43 min) wird akzeptiert.
    - Gates: `./scripts/pf check`, `./scripts/pf test --suite protocol.unit --suite protocol.sqlite --strict`.

- [x] **R3.3 — Release-Titel (`GERMAN.DL`, OV-Sprachen, Video-/Audio-Tag-Hooks) & Newznab-Protokoll-Politur**
  - **Abhängigkeit:** `R1.3`, `R2.2b`, `R3.2`.
  - **Zielowner & Dateien/Symbole:**
    - `src/matching/{release-title,explain-common}.ts`, `src/lib/{language-editions,newznab-taxonomy}.ts`,
    - `src/protocol/newznab/{serializer,item-builder,details,rss-sync,tv-search-orchestrator,movie-search-orchestrator}.ts`,
    - `src/app/api/newznab/route.ts`, `src/orchestration/content-search.ts`, `src/metadata/series.ts` (`resolveTvdbIdFromExternalIds`).
  - **Umsetzung:**
    1. **Dual-Audio- & Sprach-/Codec-Tagging für Sonarr/Radarr & TRaSH Custom Formats:**
       - `classifyLanguageEdition` (`language-editions.ts`): bei aktiviertem `download.includeOriginalAudio` **und** nachgewiesener nicht-deutscher Originalspur in `item.sourceAudioTracks` `.GERMAN.DL.` emittieren.
       - Bei `audioEvidence === "other"` + `originalVersion === true` den konkreten Sprach-Tag beibehalten (`.ENGLISH.OV.`, `.FRENCH.OV.` statt nur `.OV.`).
       - Vorhandene YouTube-Codecs (`vcodec`/`acodec`) sowie ein sauberer optionaler Codec-/Kanal-Hook (den `R4.4a` für MP4/HLS `HEVC`/`DD5.1`/`EAC3` nahtlos speist — keine Rückwärtsabhängigkeit!) in Release-Titel & `<newznab:attr name="video|audio">` ausgeben.
       - `formatTitle` bereinigen (deutsche `&`-Titel sauber behandeln, typografische Anführungszeichen `„“”‘’` strippen), doppelte Topic-Präfixe in `createGenericRssItem` abstellen und Match-Debugger `previewReleaseTitle` (`explain-common.ts`) direkt aus dem echten Release-Title-Builder speisen (0 Drift).
    2. **Newznab-Protokoll-Fixes:**
       - `pubDate` aus `contentDates.broadcastAt ?? filmlisteTimestamp` speisen (behebt RSS-Sortierkollaps nach Full-Sync).
       - Validation-RSS-Fallback für leeres `t=movie`-RSS bei `offset === 0` (mit Film-Titel & `Movies > HD`, sodass Radarr-Setup-Test vor Radarr-Config besteht).
       - `<caps>` ehrlich bereinigen: nur real produzierte Domänen `2000` (Movies) & `5000` (TV) mit befüllten Subkategorien ausgeben (kein `1000 Console` / `6000 XXX` / `7000 Books`); `genre` entweder sauber umsetzen oder ehrlich aus `supportedParams` entfernen; `<server url="..."/>` aus Request-/Public-URL befüllen; `rageid=` als Alias für `rid=` zulassen; `t=movie&cat=5000` Fast-Path-Leerantwort ergänzen.
       - Externe TV-IDs (`imdbid`, `tmdbid`, `tvmazeid`, `rid`) in `resolveTvdbIdFromExternalIds` über TMDB/TVDB auflösen, auch ohne Sonarr-Bestand.
       - `t=details` (`details.ts`): echten `pubDate`, echte GUID, `url_website` in `comments` sowie zentrale Newznab-Attribute (`tvdbid`/`tmdbid`/`imdbid`/`season`/`episode`/`resolution`/`video`/`audio`) über das signierte Release-Token mitführen.
       - RSS-Budgets (`rss-sync.ts`) entzerren (getrennte Budgets für TV- und Film-RSS in Mixed-RSS statt 10 geteilter Versuche), Kurzzeit-Snapshots für Movie-/TV-String-/Mixed-Pagination ergänzen und `queryContent`-In-Flight-Coalescing auch bei gesetztem `requestBudget` aktivieren.
    3. Hotspots `src/protocol/newznab/item-builder.ts` (441 LOC) und `src/app/api/newznab/route.ts` (418 LOC) modular schneiden.
  - **Erhaltener Vertrag & Ausschlüsse:** Stabile GUIDs, keine falschen `SUBBED`-Tags für weiche Untertitel, `UNKNOWN`-Auflösung bleibt ohne `.WEB`, `<error code="100..300"/>` bleibt HTTP 200 vs. `900` = HTTP 503.
  - **Binäre Abnahme & Gates:**
    - Kausale Tests (`src/app/api/newznab/route.test.ts`, `src/protocol/newznab/{tv-search-orchestrator,mediathek-rss-pagination}.test.ts`, `src/lib/newznab-taxonomy.test.ts`): Dual-Audio-Release trägt `GERMAN.DL`; ARTE-OV trägt `FRENCH.OV`/`ENGLISH.OV`; `t=movie`-Leer-RSS liefert Film-Validation-Item bei `offset=0`; `<caps>` listet weder `6000` noch totes `genre`; `tvsearch?imdbid=...` funktioniert ohne Sonarr; RSS sortiert nach `broadcastAt`; `previewReleaseTitle` stimmt 1:1 mit `generateTitle` überein.
    - Gates: `./scripts/pf check`, `./scripts/pf test --suite protocol.unit --suite protocol.sqlite --strict`.

- [x] **R3.4 — SABnzbd-Protokoll-Parität, `sizeBytes`-Durchreichung, Paused-Diagnose-Fix & UI-Download-APIs**
  - **Abhängigkeit:** `R2.1a`.
  - **Zielowner & Dateien/Symbole:**
    - `src/protocol/{sab-api,sab-request-parsers,nzb-release,ui-nzb}.ts`,
    - `src/downloads/{queue-read,queue-mutations,history,categories,sab-status,job-diagnostics}.ts`,
    - `src/lib/{download-read,bandwidth-policy,job-diagnostics}.ts`,
    - `src/app/api/downloads/route.ts`, `src/app/api/system/route.ts`, `src/server/worker/supervisor.ts`,
    - `docs/development/api-reference.md`, `scripts/ci-detect-scope.mjs` (`DB_PATTERNS`, falls geschnittene Teilmodule von `sab-api.ts` `@/lib/db` importieren).
  - **Umsetzung:**
    1. **`sizeBytes` durchgängig bis `Download.totalSize` durchreichen:**
       - `generateFakeNzb()` (`nzb-release.ts`): `<meta type="pingufunk-size">` und `<segment bytes="${sizeBytes || 1024}">` schreiben; `parseNzbContent()` parst `sizeBytes` zurück.
       - `createUiNzbDownloads()` (`ui-nzb.ts`), `sab-api.ts` (`addfile`/`addurl`), `POST /api/downloads` (`enqueue`) und `retryDownload()` (`history.ts`) reichen `sizeBytes` in `addToQueue()` → `Download.totalSize` durch (wartende SAB-Jobs zeigen sofort realistische `mb`/`mbleft` und speisen `R4.1`!).
    2. **Bestätigte Live-Bugs im Download-/Status-Vertrag beheben:**
       - **`paused`-Diagnose-500-Crash (`src/lib/job-diagnostics.ts`):** `"paused"` (und Legacy `"processing"`) in `jobDiagnosisSchema` aufnehmen, damit „Diagnose lesen“ auf pausierten Jobs nicht mehr mit HTTP 500 abstürzt.
       - **`/api/system` Queue-Zähler (`src/app/api/system/route.ts`):** `"paused"` in `inQueue`-Count einbeziehen.
       - **`Force`-Wakeup:** `setQueuePriority()` (`queue-mutations.ts`) ruft bei `priority >= 2` `triggerDownloadProcessing()` auf, und `supervisor.ts` startet `Force`-Jobs auch bei global pausierter Queue.
    3. **SABnzbd-Kompatibilitätslücken schließen:**
       - `cat=*` in `src/lib/download-read.ts` als ungefiltert („alle Kategorien“) statt `category === "default"` werten; leere Filterparameter (`cat=`, `category=`, `status=`, `nzo_ids=`) ohne HTTP 400 als ungesetzt behandeln.
       - Arr-Duplikaterkennung bei `mode=addfile`/`addurl` gegen aktive Queue + frisch abgeschlossene History (verhindert Doppeldownloads bei Retries).
       - `parseSabIdList` um `"failed"` und `"completed"` für History-Delete erweitern; Queue-/History-Mutationen auch per `POST` akzeptieren; `diskspace1` (temp/incomplete) und `diskspace2` (complete) korrekt nach SAB-Spec ausgeben; `mode=warnings` implementieren + `have_warnings` wahrheitsgemäß melden.
       - `get_config`: `complete_dir` & Kategorie-`dir` konsistent zu `DOWNLOAD_FOLDER_PATH_MAPPING` liefern (und `history_retention: "-1"` erhalten!); `set_speedlimit` um Prozentwerte (`"50%"`) und `mode=config&name=set_pause` (zeitbegrenzte Pause) erweitern; `mode=switch` + `queueOrder`-Reihenfolge innerhalb gleicher Priorität unterstützen; individuelles `pauseQueueItems([activeId])` bricht laufende Jobs sauber ab und setzt sie auf `"paused"`; `mode=addurl` erkennt auch interne Container-Origins sicher in-process.
    4. **UI-Download-API für `R6.2` komplettieren (`src/app/api/downloads/route.ts`):** `GET /api/downloads` liefert zusätzlich `lanes` (MP4/HLS/YouTube aktiv vs. konfiguriert) sowie `speedlimit`/`speedlimit_abs`; `POST /api/downloads` ergänzt `action: "reorder"` und `action: "speedlimit"`.
    5. Hotspot `src/protocol/sab-api.ts` (407 LOC) modular schneiden.
  - **Erhaltener Vertrag & Ausschlüsse:** Idempotentes `delete`, `H:MM:SS`-`timeleft`, `Serializable`-Pagination, per-Job-Ordner in `storage` und CSRF-Schutz bleiben unverändert.
  - **Binäre Abnahme & Gates:**
    - Kausale Tests (`src/protocol/sab-api.test.ts`, `src/downloads/sab-status.test.ts`, `src/app/api/downloads/route.test.ts`, `tests/integration/source-workers-runtime.test.ts`): `addfile` + UI-Enqueue speichern `totalSize > 0`; `GET /api/downloads/[pausedId]/diagnostics` liefert 200; `/api/system` zählt pausierte Jobs mit; `cat=*` liefert `sonarr`+`radarr`; doppeltes `addfile` legt keinen 2. Job an; `Force` startet trotz globaler Pause; Pause auf laufendem Job stoppt Transfer; `diskspace1` = Temp, `diskspace2` = Complete; `reorder` & `speedlimit` funktionieren über `/api/downloads`.
    - Gates: `./scripts/pf check`, `./scripts/pf test --suite protocol.unit --suite transports.unit --suite workers.sqlite --suite ci.workflows --suite docs.guard --strict`.

---

### Phase R4 — Disk-Space, Orphan-Cleanup, Worker-Resilienz, Transporte & Medienverarbeitung

- [x] **R4.1 — Disk-Space-Guard-Reparatur, atomares Cross-FS-Move & Orphan-Scanner-Fix**
  - **Abhängigkeit:** `R2.1b`, `R3.4`.
  - **Zielowner & Dateien/Symbole:**
    - `src/server/disk-space.ts`, `src/types/provider.ts` (`TransferContext.reserveDiskSpace`-Callback — **kein `transports -> server`-Import!**),
    - `src/server/worker/job-runner.ts`, `src/server/download-completion.ts` (`moveIntoJobDir`),
    - `src/transports/{download-transfer,youtube}.ts` (nutzen den injizierten `reserveDiskSpace`-Callback),
    - `src/server/{orphan-paths,orphan-scanner,db-maintenance}.ts`, `src/downloads/history.ts`,
    - `src/lib/settings-schema.ts` (`download.autoCleanOrphans`), `src/app/settings/orphan-files-card.tsx`, `docs/operations/configuration.md`,
    - `test-matrix/domains/downloads-transports.json` (neue Spec `src/server/disk-space.test.ts`).
  - **Umsetzung:**
    1. **Echter mehrstufiger Disk-Space-Guard (`disk-space.ts`, `job-runner.ts`):**
       - Nutzt persistiertes `Download.totalSize` beim Start, ruft über den per `TransferContext` injizierten `reserveDiskSpace(bytes)`-Callback (wahrt `ALLOWED_TARGETS.transports`!) sofort nach `Content-Length` bzw. `resolveYoutubeMedia().size` eine Nachprüfung + prozessweite Bytes-Reservierung über alle parallelen Downloads auf (mit garantiertem `finally`-Release), prüft 2× freien Puffer vor FFmpeg-Remux / Cross-FS-Copy und schlägt bei `statfs`-Fehler ehrlich fail-closed fehl (kein stilles `catch { continue; }`).
    2. **Atomares Cross-FS-Move (`src/server/download-completion.ts`):** Bei `EXDEV`/`EOPNOTSUPP` nicht direkt in den finalen Dateinamen kopieren, sondern nach `.tmp-<uid>` im `jobDir` kopieren, im `catch` aufräumen und danach atomar per `fs.rename()` umbenennen (verhindert korrupte Teil-Dateien bei `ENOSPC`/Abbruch).
    3. **Orphan-Scanner & Resume-Koordination (`orphan-paths.ts`, `orphan-scanner.ts`, `history.ts`):**
       - `buildOrphanReferenceIndex()` schützt `tempRoot/<jobDir>` für aktive/pausierte Status (`queued`, `paused`, `downloading`, `converting`) **sowie** ausdrücklich für `failed`-Jobs mit gültigem, nicht abgelaufenem `.resume.json` (`<= 24 h`, koordiniert mit `R4.3`!) — alle übrigen `failed`/`completed`-Temp-Reste werden endlich als verwaist gemeldet!
       - `deleteHistoryItems(..., delFiles=true)` bereinigt bei `failed`-Jobs auch deren `tempJobDir`.
       - Leere Verzeichnisse unter `<completeRoot>/<category>/` (nach Arr-Import) und entfernte Custom-Kategorie-Unterordner erkennen & bereinigen; deterministische Sortierung vor `MAX_SCAN_RESULTS`; `O(files + rows)`-Index statt `O(files * rows)`.
       - Opt-in `download.autoCleanOrphans` (Default `false`) in `db-maintenance.ts` + Schalter in `OrphanFilesCard` verdrahten.
  - **Erhaltener Vertrag & Ausschlüsse:** Aktive Downloads, gültige Resume-Staging-Dateien und fremde Dateien außerhalb des Pingufunk-Wurzelpfads bleiben unberührt; Symlink-/Root-Escape-Prüfungen bleiben unverändert.
  - **Binäre Abnahme & Gates:**
    - Kausale Tests (neue `src/server/disk-space.test.ts`, `src/server/orphan-scanner.test.ts`, `tests/integration/source-workers-runtime.test.ts`): 5-GB-Download bei 1 GB frei bricht bei `Content-Length` ab; 2 parallele 400-MB-Jobs bei 700 MB frei überbuchen nicht; `statfs`-Fehler schlägt fail-closed fehl; Cross-FS-Copy hinterlässt bei Fehler keine korrupte Zieldatei; `failed`-Temp ohne gültiges `.resume.json` erscheint im Orphan-Scan, `failed`-Temp mit frischem `.resume.json` bleibt geschützt; leere Ordner und entfernte Kategorie-Ordner werden erkannt.
    - Gates: `./scripts/pf check`, `./scripts/pf test --suite transports.unit --suite workers.sqlite --suite ui.unit --suite docs.guard --suite matrix.self-check --strict`.

- [x] **R4.2 — Worker-Lease-Resilienz, Boot-Recovery bei Pause & Dead-State-Bereinigung**
  - **Abhängigkeit:** `R2.1a`.
  - **Zielowner & Dateien/Symbole:**
    - `src/server/worker-lease.ts`, `src/server/download-worker-state.ts`,
    - `src/server/worker/{supervisor,recovery,job-runner}.ts`,
    - `src/downloads/queue-mutations.ts` (`cleanupJobStagingDirectory`),
    - `test-matrix/domains/downloads-transports.json` (neue Spec `src/server/worker-lease.test.ts`).
  - **Umsetzung:**
    1. **Blast-Radius in `worker-lease.ts` begrenzen:**
       - `lease.mutate()` ruft `this.lose()` ausschließlich bei echten Eigentums- oder Wartungsfehlern (`WorkerOwnershipError`, `MaintenanceModeError`) auf — ein transienter DB-Fehler oder `P2025` eines einzelnen Jobs darf niemals alle parallelen Downloads aller Lanes abbrechen.
       - Heartbeat-Erneuerung toleriert einzelne transiente DB-Hickups innerhalb der verbleibenden TTL-Marge (mit kurzem Retry), bevor `this.lose()` auslöst.
       - Gedrosselte Progress-Writes aus der globalen `Config`-CAS-Serialisierung lösen (monotonic-watchdog-geprüftes `updateMany` auf `Download` statt exklusiver `Config`-CAS-Transaktion je Tick).
    2. **Boot-Recovery, Notifications & Cleanup (`supervisor.ts`, `recovery.ts`, `queue-mutations.ts`):**
       - `recoverInterruptedDownloads(lease)` beim Boot **auch bei `queuePaused === true`** ausführen, SSE-Update emittieren und die bereits vorhandene `notifyDownloadFailed()`-Funktion aufrufen; Staging-Verzeichnisse werden beim Boot-Recovery zunächst unverändert belassen (Orphan-Cleanup über `R4.1`, optionale Steuerung über `download.resumeAcrossRestarts` folgt in `R4.3`).
       - Rekursives Cleanup in `cleanupCancelledStagingDir` (`recovery.ts`) und `cleanupJobStagingDirectory` (`queue-mutations.ts`) für verschachtelte Temp-Unterordner (`.audio-language-*`, kein `ENOTEMPTY`).
       - Cursor-Pagination-Race in `processQueue()` schließen (`id: { notIn: activeIds }`) und tote `Semaphore`-/`runtime.directWork`-Reste aus `download-worker-state.ts` entfernen.
  - **Erhaltener Vertrag & Ausschlüsse:** Exklusives DB-Fencing (authoritative DB-Zeit + Watchdog) und `SIGUSR2`-Graceful-Drain bleiben vollständig erhalten.
  - **Binäre Abnahme & Gates:**
    - Kausale Tests (neue `src/server/worker-lease.test.ts`, `tests/integration/worker-lease-runtime.test.ts`, `tests/integration/source-workers-runtime.test.ts`): `P2025`/transienter Fehler in Job A killt parallelen Job B nicht; einzelner Heartbeat-Aussetzer innerhalb TTL killt keine Transfers, echter Lease-Verlust schon; Boot mit `queuePaused=true` erholt unterbrochene `downloading`-Zeilen inkl. SSE & Notification; verschachtelte Temp-Unterordner werden bei Cancel sauber entfernt.
    - Gates: `./scripts/pf check`, `./scripts/pf test --suite transports.unit --suite workers.sqlite --suite database.sqlite --suite matrix.self-check --strict`, plus `--suite database.postgresql --strict`.

- [x] **R4.3 — Einheitliches Bandbreiten-Pacing, Cross-Restart-Resume, Job-Auto-Retry & Transport-Fixes**
  - **Abhängigkeit:** `R1.2`, `R1.3`, `R4.1`, `R4.2`.
  - **Zielowner & Dateien/Symbole:**
    - `prisma/schema.prisma`, `prisma/legacy/sqlite/schema.prisma` + Dual-Backend-Migration (`Download.retryCount Int @default(0)`, `Download.nextRetryAt DateTime?`), `scripts/postgresql-{preflight,row-transform}.mjs` (operatives Modell `Download`!),
    - `src/lib/{bandwidth-pacer,bandwidth-policy,settings-schema}.ts` (`download.autoRetryMaxAttempts`, `download.resumeAcrossRestarts`; aktives Slot-Accounting strikt in `src/lib/bandwidth-pacer.ts`, **kein `transports -> server`-Import!**),
    - `src/transports/{download-transfer,transfer-retry,transfer-resume,hls,hls-downloader,youtube,ffmpeg}.ts`,
    - `src/server/{secondary-audio,worker/job-runner,worker/recovery,worker/supervisor}.ts`,
    - `src/app/settings/general-settings-cards.tsx`, `docs/operations/configuration.md`, `scripts/ci-detect-scope.mjs`.
  - **Umsetzung:**
    1. **Einheitliches Bandbreiten-Pacing über alle 3 Lanes:**
       - Aktive Transfers aller Lanes im prozessweiten `bandwidth-pacer.ts` erfassen, sodass MP4 + HLS zusammen das globale Limit nicht auf ~2× überschreiten; per-Slot-Limit nach **tatsächlich aktiven** statt maximal konfigurierten HLS-Slots berechnen und laufende Zeitfenster-/Limit-Wechsel zeitnah wirksam machen.
    2. **Job-Auto-Retry & Cross-Restart-Resume:**
       - Begrenztes Job-Auto-Retry (`download.autoRetryMaxAttempts`, Default `2`, `0..5`) mit exponentiellem Backoff (`Download.retryCount`/`nextRetryAt`, in `supervisor.ts` abgearbeitet) ausschließlich für transiente Fehler (Netzwerk, 429/5xx, Stall — niemals 404/403/SSRF/`ENOSPC`).
       - Cross-Restart-/Cross-Retry-Resume (`download.resumeAcrossRestarts`, Default `true`): in `job-runner.ts` und `recovery.ts` verdrahten — bei `true` und retry-fähigem Fehler partielle Staging-Datei + `.resume.json` erhalten (geschützt von `R4.1`!) und beim Retry per validiertem `Range`/`If-Range` fortsetzen (bei YouTube abgelaufene signierte URLs vor Resume frisch auflösen); bei `false` Staging-Verzeichnis beim Abbruch/Recovery sofort bereinigen. Beide Settings in `GeneralSettingsCards` verdrahten.
    3. **Konkrete Transport-Bugs beheben:**
       - Deterministische HTTP-3xx-Redirects in `download-transfer.ts` / `transfer-retry.ts` explizit als nicht-retrybar klassifizieren.
       - `"yt-dlp exceeded maximum 4-hour transfer duration"` in `hls.ts` `streamErrors` aufnehmen statt zu `"HLS download failed"` zu maskieren.
       - HLS-Doppeldownload (`hls-downloader.ts`) bei gemuxten Streams / fehlendem `selectedAudio` (z. B. SRF) beseitigen und Pingufunks Sprach-/AD-Filter konsequent anwenden.
       - `secondary-audio.ts`: Timeout dynamisch aus Dateigröße + aktivem Bandbreitenlimit berechnen statt fixem 120-s-Limit.
       - Live-FFmpeg-Fortschritt (`convertMp4ToMkv` `onProgress`) verdrahten, HLS-/YouTube-Muxing auf DB-Status `"converting"` setzen und YouTube-Fortschritt byte-gewichtet statt 50/50 berechnen.
    4. Hotspots `hls-downloader.ts` (499 LOC), `download-transfer.ts` (428 LOC) und `job-runner.ts` (410 LOC) modular schneiden.
  - **Erhaltener Vertrag & Ausschlüsse:** Permanente Fehler werden 0× automatisch wiederholt; atomarer Abschluss (`moveIntoJobDir`) bleibt unverändert.
  - **Binäre Abnahme & Gates:**
    - Kausale Tests (`src/transports/{download-transfer,transfer-resume,hls,ffmpeg,dispatch}.test.ts`, `src/lib/bandwidth-policy.test.ts`, `tests/integration/source-workers-runtime.test.ts`): 302-Redirect schlägt nach 1 Versuch fehl; 4h-HLS-Timeout bleibt sichtbar; gemuxter HLS-Stream startet nur 1 `yt-dlp`-Transfer; transienter 503-Job führt bounded Auto-Retry + `Range`-Resume über Restart aus; 404 führt 0 Retries aus; YouTube-Progress ist byte-gewichtet.
    - Gates: `./scripts/pf check`, `./scripts/pf test --suite database.schema --suite transports.unit --suite workers.sqlite --suite database.sqlite --suite ui.unit --suite ci.workflows --suite docs.guard --strict`, plus `--suite database.postgresql --strict`.

- [x] **R4.4a — Single-Pass-FFmpeg, All-Language-Audio-Tagging, 5.1-/Codec-Erkennung & Multi-Track-Audio**
  - **Abhängigkeit:** `R4.3`, `R3.3`.
  - **Zielowner & Dateien/Symbole:**
    - `src/types/source-media.ts` (`SourceAudioTrack` um `codec?: string`, `channels?: number` erweitern),
    - `src/lib/{hls-manifest,mp4-audio-language,settings-schema}.ts` (neue Settings: `download.preferSurroundAudio`, `download.includeAdditionalAudioTracks`),
    - `src/server/{audio-language,secondary-audio,worker/job-runner}.ts`,
    - `src/transports/{ffmpeg,ffmpeg-args,hls,youtube}.ts`,
    - `src/matching/release-title.ts`, `src/protocol/newznab/serializer.ts` (Anbindung der erkannten MP4-/HLS-Codecs & `DD5.1` an den `R3.3`-Hook),
    - `src/app/settings/general-settings-cards.tsx`, `docs/operations/configuration.md`.
  - **Umsetzung:**
    1. **Single-Pass-FFmpeg-Muxing & All-Language-Tagging:** Primär-Audio-Sprachtag (`deu`, `eng`, `fra`, … — beseitigt die Deutsch-only-Grenze in `audio-language.ts`!), Track-Titel, `default`/`forced`-Dispositionen, optionale Zusatz-Tonspuren und bereits gestagte Untertitel in **einem einzigen verlustfreien FFmpeg-Durchlauf** muxen (spart 50–66 % Disk-I/O gegenüber 2–3× Vollkopie!).
    2. **5.1-Surround- & Codec-Erkennung:** RFC-8216-`CHANNELS` in `src/lib/hls-manifest.ts` sowie Audio-/Video-Codec & Kanalzahl im ISO-BMFF-`stsd`-Box-Header (`src/lib/mp4-audio-language.ts`) auslesen, in `SourceAudioTrack` / `SourceEnrichment` speichern und über `R3.3`s Release-Tag-Hook (`HEVC`, `DD5.1`/`EAC3`) an Newznab weiterreichen.
    3. **Multi-Track-Audio:** Optionale Unterstützung für `> 2` Tonspuren (z. B. `Deutsch` + `Originalton` + optionale `AD` mit `visual_impaired`-Disposition / `Klare Sprache`, gesteuert über `download.preferSurroundAudio` und `download.includeAdditionalAudioTracks`, beide Default `false` + UI-Schalter in `GeneralSettingsCards`), sowie Dual-Audio-Basis auch für SRF/ORF/ARTE-MP4/YouTube-Mehrspur.
  - **Erhaltener Vertrag & Ausschlüsse:** Verlustfreier Stream-Copy (`-c copy`, kein Re-Encoding); optionale Zusatzspur-Fehler brechen niemals einen Primär-Download ab.
  - **Binäre Abnahme & Gates:**
    - Kausale Tests (`src/lib/hls-manifest.test.ts`, `src/transports/ffmpeg.test.ts`, `src/server/audio-language.test.ts`, `src/app/api/newznab/route.test.ts`): Single-Pass-MP4→MKV mit Deutsch + Subs ruft FFmpeg exakt 1× auf; nicht-deutsches `und`-MP4 (`eng`) erhält `eng`-Tag; HLS `CHANNELS="6"` wird erkannt und als `DD5.1` getaggt; optionale 3. AD-Tonspur erhält `visual_impaired`-Disposition.
    - Gates: `./scripts/pf check`, `./scripts/pf test --suite transports.unit --suite sources.unit --suite protocol.unit --suite ui.unit --suite docs.guard --strict`.

- [x] **R4.4b — HLS-`.m3u8`-Untertitel, frische YouTube-Subs, TTML/VTT-Fixes, Container-Metadaten & optionales NFO**
  - **Abhängigkeit:** `R4.4a`.
  - **Zielowner & Dateien/Symbole:**
    - `src/types/provider.ts` (`TransferResult.subtitleTracks?: SourceSubtitleTrack[]` — **wahrt `ALLOWED_TARGETS.transports` ohne `transports -> server`-Import!**),
    - `src/transports/{hls,youtube,ffmpeg-args}.ts` (liefern `subtitleTracks` im `TransferResult` zurück),
    - Neu: `src/server/hls-subtitles.ts` (SSRF-fester `.m3u8`-WebVTT-Stitcher) und `src/server/media-nfo.ts` (optionaler Kodi/Jellyfin/Plex-NFO-Writer),
    - `src/server/{subtitles,worker/job-runner,download-completion}.ts`, `src/lib/{subtitle-convert,settings-schema}.ts` (`download.writeNfo`, `download.embedCoverArt`),
    - `src/app/settings/general-settings-cards.tsx`, `docs/operations/configuration.md`, `test-matrix/domains/downloads-transports.json`.
  - **Umsetzung:**
    1. **HLS-`.m3u8`-Untertitel & frische YouTube-Untertitel (DAG-konform):**
       - `hls.ts` und `youtube.ts` geben aufgelöste `subtitleTracks` sauber im `TransferResult` an `job-runner.ts` (`server`) zurück; `src/server/subtitles.ts` delegiert `.m3u8`-Tracks an `src/server/hls-subtitles.ts` (SSRF-geprüfte Segment-Abrufe, `X-TIMESTAMP-MAP`, Cue-Deduplizierung → SRT) — schaltet **ARTEs mehrsprachige HLS-Untertitel (DE/FR/EN/ES/IT/PL)** frei und beendet bei YouTube die Abhängigkeit von bis zu 6 h alten `timedtext`-Cache-URLs!
       - Begrenzte sichere Redirects + 1 Retry für Untertitel; TTML `tickRate`/Frame-Offsets/vererbtes `<div>`-Timing und `<i>`-Erhalt ohne Korruption von literalem `< ... >` in `subtitle-convert.ts`; Index-Bug in `buildMuxSubtitlesIntoMkvArgs` (`ffmpeg-args.ts`) beheben (neue Untertitel-Metadaten hinter bestehenden `0:s`-Spuren ansetzen).
    2. **Reiche Container-Metadaten, Kapitel, optionales Cover-Art & NFO:**
       - Vollständige Metadaten-Tags (Show, Staffel, Episode, Titel, Ausstrahlungsdatum, Beschreibung, Sender) in **MKV und MP4** schreiben (inkl. YouTube `upload_date`/`description`/`channel`), plus Kapitelmarker wo von Quelle geliefert.
       - Opt-in `download.embedCoverArt` (Default `false`, SSRF-geprüfter Bild-Abruf mit 5-MiB-Limit + Image-MIME-Prüfung) und Opt-in `download.writeNfo` (Default `false`, Sidecar-`.nfo` atomar mit verschoben) inkl. Schaltern in `GeneralSettingsCards`.
  - **Erhaltener Vertrag & Ausschlüsse:** Bei `download.convertToMkv = false` bleiben Arr-kompatible Sidecar-`.srt`-Dateien erhalten; optionale Untertitel-/Cover-/NFO-Fehler lassen niemals einen Video-Download scheitern; 0 `transports -> server`-Imports (`architecture.guard`).
  - **Binäre Abnahme & Gates:**
    - Kausale Tests (`src/lib/subtitle-convert.test.ts`, `src/transports/ffmpeg.test.ts`, neue Specs für `hls-subtitles.ts` & `media-nfo.ts`, `tests/integration/source-workers-runtime.test.ts`): segmentierte `.m3u8`-WebVTT-Playlist (inkl. `X-TIMESTAMP-MAP` & überlappender Cues) wird korrekt nach SRT gemuxt; YouTube-Download nutzt frische `TransferResult.subtitleTracks` statt leerem/altem Cache; MKV mit bestehender Untertitelspur überschreibt Track-0-Metadaten nicht; NFO & Cover-Art respektieren Opt-in & SSRF-Schutz.
    - Gates: `./scripts/pf check`, `./scripts/pf test --suite transports.unit --suite workers.sqlite --suite ui.unit --suite docs.guard --suite matrix.self-check --strict`.

---

### Phase R5 — Sendermodule, YouTube-Reife & DACH-Quellen-Ausbau

- [x] **R5.1a-1 — ARD-Regional-URLs, erweiterte CDN-Allowlist & Generic-Upgrade**
  - **Abhängigkeit:** `R1.1`.
  - **Zielowner & Dateien/Symbole:**
    - `src/sources/ard/{index,page-gateway,media,hls,live-fallback}.ts` (`ard/index.ts` 420 LOC schneiden),
    - `src/sources/generic/index.ts`,
    - `src/lib/mp4-audio-language.ts` (437 LOC in Box-Parser + Host-Policy schneiden), `test-matrix/domains/matching-protocol.json` (`path_rules` für die geschnittenen `src/lib/mp4-audio-language*`-Teilmodule erweitern).
  - **Umsetzung:**
    1. **ARD:** `ardVideoId()` um query-string-bereinigte ARD-URLs (`?utm_*`) und kanonische Regional-URLs (`br.de`, `ndr.de`, `wdr.de`, `swr.de`, `mdr.de`, `rbb-online.de`, `hr-fernsehen.de`, `sr.de`, `daserste.de`, `tagesschau.de`, `sportschau.de`) erweitern; `extractArdOriginalAudioTrack()` auf ISO-639-2 (`"eng"`) vereinheitlichen; `live-fallback.ts` für `sign_language`-Fassungen öffnen, sofern Policy dies erlaubt.
    2. **Erweiterte CDN-Allowlist (`mp4-audio-language.ts`):** `isProbeableMp4()` von 3 fixen Hostnamen auf eine gepflegte, SSRF-sichere ÖR-CDN-Allowlist (ARD-Regional-CDNs, KiKA, Phoenix, Funk, DW, ORF-MP4s) erweitern.
    3. **Generic (`generic/index.ts`):** Filmliste-`url_subtitle` erhalten, titelbasierte AD/DGS/KS/OV-Klassifikation ergänzen, optionales HLS-Enrichment und Multi-Slot-Probing aktivieren.
  - **Erhaltener Vertrag & Ausschlüsse:** Strikt hinter `src/sources/registry.ts` gekapselt (`architecture.guard`), gepinnter SSRF-Transport aus `R1.1`.
  - **Binäre Abnahme & Gates:**
    - Kausale Tests (`src/sources/ard/ard-cdn-evidence.test.ts`, `src/sources/sources.test.ts`): ARD-URL mit `?utm_source=x` und regionale ARD-CDN-MP4s werden angereichert; `extractArdOriginalAudioTrack` liefert `"eng"`; `genericSource` übernimmt `url_subtitle` und erkennt `(Audiodeskription)`/`(DGS)`.
    - Gates: `./scripts/pf check`, `./scripts/pf test --suite sources.unit --suite matrix.self-check --strict`.

- [x] **R5.1a-2 — ZDF/3sat-Härtung, FSK-Zeitfenster (ARD & ZDF) & Enrichment-Hotspot-Schnitt**
  - **Abhängigkeit:** `R1.1`, `R2.1a`.
  - **Zielowner & Dateien/Symbole:**
    - `src/sources/zdf/{index,document,ptmd,renditions,hls,urls}.ts` (`document.ts` 540 LOC & `renditions.ts` 437 LOC schneiden),
    - `src/sources/ard/page-gateway.ts` (FSK-Status-Parität),
    - `src/sources/{batch-enrichment,enrichment-store}.ts` (`batch-enrichment.ts` 464 LOC & `enrichment-store.ts` 442 LOC schneiden),
    - `scripts/ci-detect-scope.mjs` (`DB_PATTERNS` für alle geschnittenen `enrichment-store`-Teilmodule!), `test-matrix/domains/catalogue-sources.json`.
  - **Umsetzung:**
    1. **ZDF/3sat:** Starre 21-Segmente-Liste `RECOGNIZED_ZDF_SECTIONS` (`urls.ts`) durch robuste URL-/Pfad-Normalisierung (inkl. Nicht-Video-Ausschluss) ersetzen; HTML-/RSC-PTMD-Extraktion (`document.ts`) modularisieren und Wasserfall-Latenz innerhalb des 8-s-Budgets durch parallele Slot-Probes senken.
    2. **FSK-Zeitfenster-Erkennung (ARD & ZDF):** Zeitgebundene FSK-16/18-Sperren (`blockedByFsk`, abends 20/22–06 Uhr) von dauerhaftem `unavailable` trennen (kürzerer Cooldown bis zum nächsten FSK-Fenster + transparenter Status `fsk_time_gated`).
    3. `batch-enrichment.ts` und `enrichment-store.ts` sauber unter ~350 LOC schneiden und alle `@/lib/db`-importierenden Teilmodule in `DB_PATTERNS` eintragen.
  - **Erhaltener Vertrag & Ausschlüsse:** Dreistufige Graceful-Degradation ohne fest einkodierte ZDF-Secrets und Negativ-Cache-Schutz (`>= 60 s`) bleiben intakt.
  - **Binäre Abnahme & Gates:**
    - Kausale Tests (`src/sources/zdf/zdf.test.ts`, `tests/integration/sources-enrichment-runtime.test.ts`): neue ZDF-Route außerhalb der alten 21 Segmente löst PTMD auf; `blockedByFsk` setzt begrenztes Cooldown bis Abendfenster statt 24h-Sperre; `verify-ci-workflows.mjs` prüft alle geschnittenen DB-Module.
    - Gates: `./scripts/pf check`, `./scripts/pf test --suite sources.unit --suite catalogue.sqlite --suite ci.workflows --suite matrix.self-check --strict`, plus `--suite database.postgresql --strict`.

- [x] **R5.1b — Sendermodule ARTE, SRF & ORF härten (Proxy-Verdrahtung, DRM-/Geoblock-Korrektur & Mehrspur-Treue)**
  - **Abhängigkeit:** `R1.2`, `R4.4b`.
  - **Zielowner & Dateien/Symbole:**
    - `src/sources/arte/{index,hls,player}.ts` (`arte/index.ts` 429 LOC schneiden),
    - `src/sources/srf/{index,public-il,client}.ts` (`srf/client.ts` 441 LOC schneiden),
    - `src/sources/orf/{index,media}.ts`.
  - **Umsetzung:**
    1. **ARTE:** Progressive ARTE-MP4s über `fetchArteRightsAvailability()` anreichern (`availableUntil`, Geoblock, Untertitel) und Multi-Slot-MP4s in `enrichRenditions()` trennen; geparste HLS-`subtitleTracks` in `SourceFacts` behalten; `resolveStream()` für nicht-deutsche Fassungen (`VOF`, `VO`, `OmU`) gemäß aktiver Sprachpolitik öffnen; Player-v2-Locale dynamisch aus URL (`/de/`, `/fr/`, `/en/`, `/es/`, `/it/`, `/pl/`) ableiten; `geoblocking.restrictedArea` + 404/410 → `unavailable` im Fallback prüfen; Gebärdensprache & erweiterte Editions-Codes erkennen.
    2. **SRF:** Pro-Sender-Proxy (`resolveProxyForScope("srf")` aus `R1.2`) in `fetchPublicSrfComposition()`, `inspectSrfHls()` und `resolveStream()` verdrahten (löst Geo-Block-Catch-22!); reine DRM-Videos (`drmList.length > 0` auf allen Ressourcen) ehrlich als `status: "unavailable"` (`drm`) statt `"ok"` melden; `resolveStream()` um `maxHeight`, `audioUrl`, `secondaryAudio` und `subtitleTracks` ausbauen; `DSGS` erkennen, `srfUrnFromWebsite()` für `/play/tv/...`-Slugs & RTS/RSI/RTR öffnen, `searchSrfItems()` mehrklausel-/paginierungsfähig machen und `getStatus()` cachen (kein Live-OAuth je Status-Read).
    3. **ORF:** Pro-Sender-Proxy (`resolveProxyForScope("orf")` aus `R1.2`) in `enrich()` und `resolveStream()` verdrahten (löst AT-403-Catch-22!); **False-Positive-DRM-Regex (`orf/media.ts`)** strikt auf das JSON-Objekt des Zielvideos begrenzen statt das gesamte 2-MiB-HTML zu scannen; progressive ORF-MP4s ehrlich per MP4-Probing anreichern; `inspectOrfHls()` um `DEFAULT`/`AUTOSELECT`/`audioGroupId`-Ranking sowie `subtitleTracks` & `secondaryAudio` in `resolveStream()` erweitern.
  - **Erhaltener Vertrag & Ausschlüsse:** Salzfreies ORF-Enrichment und Zero-Credential-SRF-Public-IL bleiben voll erhalten.
  - **Binäre Abnahme & Gates:**
    - Kausale Tests (`src/sources/arte/arte-consumer.test.ts`, `src/sources/srf/{srf,client}.test.ts`, `src/sources/orf/orf.test.ts`): ORF/SRF-Enrichment nutzt konfigurierten Sender-Proxy; ORF-Seite mit DRM-Teaser neben freiem Hauptvideo bleibt verfügbar; SRF-DRM-only liefert `unavailable`; SRF `resolveStream` liefert Audio/Subs & respektiert `maxHeight`; ARTE-MP4 setzt `availableUntil`, ARTE-HLS behält alle Untertitel-Sprachen und `resolveStream` erlaubt `VOF`/`VO` bei entsprechender Policy.
    - Gates: `./scripts/pf check`, `./scripts/pf test --suite sources.unit --suite matrix.self-check --strict`.

- [x] **R5.2 — YouTube-Sendermodul produktionstauglich ausbauen (Cookies/PO-Token, Age-Gate, SponsorBlock, Pacing & Dual-Audio)**
  - **Abhängigkeit:** `R1.2`, `R4.4b` sowie Freigabe von **Gate G2**.
  - **Zielowner & Dateien/Symbole:**
    - `src/sources/youtube/{index,metadata,resolve,audio,catalogue}.ts`, `src/lib/youtube-catalogue.ts` (445 LOC modular schneiden — **bleibt strikt Node-frei, da client-importiert!**),
    - `src/lib/{env,settings-schema,ytdlp-binary}.ts`, `src/transports/youtube.ts`,
    - `src/app/settings/youtube-settings.tsx`, `.env.example`, `docs/operations/configuration.md`.
  - **Umsetzung:**
    1. **Cookie-Datei & PO-Token (Gate G2, Opt-in):** `PINGUFUNK_YOUTUBE_COOKIES_FILE` als pfad-only Eintrag in `RUNTIME_ENV_SPEC` deklarieren (**nicht** in `SERVER_SECRET_ENVS`, damit `docs.guard` kein absurdes `*_FILE_FILE` fordert!), `O_RDONLY | O_NOFOLLOW`-Prüfung und optionale PO-Token-Konfiguration an `yt-dlp` übergeben.
    2. **Age-Gate, Unlisted & SponsorBlock (Gate G2, Opt-in):** Settings `youtube.allowAgeRestricted` (Default `false`), `youtube.sponsorblock.mode` (`off` | `chapters` | `remove`, Default `off`) und `youtube.maxEntriesPerSource` (`100..5000`, Default `1000`) in `SETTING_DEFINITIONS` + `YoutubeSettings`-UI anlegen; `unlisted` in explizit gebundenen Playlists zulassen.
    3. **Pacing, Robustheit & Mehrspur/Untertitel:** Request-Pacing (`--sleep-requests` + 429-Backoff), >10 private Videos je Playlist isoliert überspringen statt Scan abzubrechen, Dual-Audio-Auswahl (Deutsch + optionale OV-Zweitspur) und nicht-VTT-redaktionelle Untertitel (TTML/SRT via `subtitle-convert.ts`, niemals `automatic_captions`).
  - **Erhaltener Vertrag & Ausschlüsse:** 0 `yt-dlp`-Spawns bei Cache-Hits, max. 8 uncached synchron, `automatic_captions` bleiben ausgeschlossen, `src/lib/youtube-catalogue.ts` bleibt client-sicher Node-frei.
  - **Binäre Abnahme & Gates:**
    - Kausale Tests (`src/sources/youtube/{resolve,catalogue}.test.ts`, `src/lib/ytdlp.test.ts`): Symlink auf `PINGUFUNK_YOUTUBE_COOKIES_FILE` schlägt fail-closed fehl; `age_limit: 16` wird bei `false` verworfen und bei `true` zugelassen; >10 private Videos brechen Scan nicht ab; redaktionelle TTML-Subs werden übernommen, `automatic_captions` verworfen; 429 triggert Backoff.
    - Gates: `./scripts/pf check`, `./scripts/pf test --suite sources.unit --suite transports.unit --suite ui.unit --suite docs.guard --strict`.

- [x] **R5.3a — DACH-Filmlisten-Sendermodule (KiKA, Phoenix, SRG-SSR RTS/RSI/RTR, optional Funk/DW) & Canary-Modularisierung**
  - **Abhängigkeit:** `R5.1a-1`, `R5.1a-2`, `R5.1b`.
  - **Zielowner & Dateien/Symbole:**
    - `src/sources/types.ts` (`SOURCE_MODULE_IDS`, `SOURCE_MODULE_DISPLAY_NAMES`, strikt Node-frei!), `src/sources/modules.ts`,
    - Neue isolierte Module gemäß Rezept 1 (`docs/development/extending.md`): `src/sources/kika/index.ts`, `src/sources/phoenix/index.ts`, SRG-SSR-Multi-Unit-Abdeckung (`RTS`, `RSI`, `RTR`) in `src/sources/srf/`, sowie `src/sources/funk/index.ts` & `src/sources/dw/index.ts` **nur soweit** stabile, secret-freie öffentliche JSON-Endpunkte bestehen (sonst über das aufgewertete `genericSource` + CDN-Allowlist aus `R5.1a-1`, kein fragiles HTML-Scraping!),
    - `src/sources/canary.ts` (556 LOC in Evaluator + Provider-Adapter aufteilen), `scripts/tooling/canary-sources.mjs`,
    - `test-matrix/domains/catalogue-sources.json`, `docs/development/{providers,architecture}.md`, `AGENTS.md`.
  - **Umsetzung:**
    1. Kompakte, fehlertolerante `SourceModule`-Adapter für **KiKA**, **Phoenix** und **SRG-SSR (RTS/RSI/RTR)** (sowie nach JSON-Endpoint-Check **Funk/DW**) implementieren (`availableUntil`, Untertitel, HD-MP4/HLS, AD/DGS/DSGS).
    2. `canary.ts` modular schneiden, neue Module im manuellen Canary registrieren und `docs/development/providers.md` + `architecture.md` + `AGENTS.md` („7 isolierte Sendermodule“ → realer Stand) aktualisieren.
  - **Erhaltener Vertrag & Ausschlüsse:** Dynamische Einkapselung über `architecture.guard`, Fehler-Firewall, kein automatischer Canary-Lauf in Push-CI (`ci.yml`).
  - **Binäre Abnahme & Gates:**
    - Synthetische Unit-Tests je neuem Modul + `src/sources/canary.test.ts` + Offline-Fixture-Canary (`./scripts/pf canary-sources --fixture ... --strict`).
    - Gates: `./scripts/pf check`, `./scripts/pf test --suite sources.unit --suite architecture.guard --suite docs.guard --suite matrix.self-check --strict`.

- [x] **R5.3b — Optional: Externe Nicht-Filmlisten-Quellen (Play Suisse / ServusTV On — Gate G3)** _(Gate G3 abgelehnt & in `docs/development/{providers,decisions}.md` dokumentiert)_
  - **Abhängigkeit:** `R5.3a` sowie explizite Freigabe in **Gate G3**.
  - **Zielowner & Dateien/Symbole:**
    - Nur bei positivem Gate-G3-Bescheid: deklarative Opt-in-Module unter `src/sources/{playsuisse,servustv}/index.ts`, `src/lib/settings-schema.ts` (`provider.*.enabled`, Default `false`), `src/sources/modules.ts`, `test-matrix/domains/catalogue-sources.json`, `docs/development/providers.md`, `docs/operations/configuration.md`.
  - **Umsetzung:**
    1. Gate G3 auswerten (öffentliche unauthentifizierte API-Stabilität, DRM-Quote, Secret-Freiheit). Bei positivem Ergebnis als strikt optionale, standardmäßig deaktivierte Module hinter Fehler-Firewall & Pro-Sender-Proxy anbinden; bei negativem Ergebnis dokumentiert ablehnen und Checkbox schließen (`Joyn`/`RTL+` bleiben wegen Widevine-DRM dauerhaft ausgeschlossen).
  - **Erhaltener Vertrag & Ausschlüsse:** Keine fest einkodierten API-Secrets, kein DRM-Bypass, kein Einfluss auf Standard-Installationen bei `enabled = false`.
  - **Binäre Abnahme & Gates:**
    - Dokumentierter Gate-G3-Entscheid; bei Umsetzung synthetische Unit-Tests + `docs.guard` + `architecture.guard` + `matrix.self-check` grün.

---

### Phase R6 — Hochwertige Desktop-UI, UX-Exzellenz & Freischaltung aller Backend-Features

- [x] **R6.1a — Design-System-Exzellenz, Kontrast-Tokens, Theme-Switcher, Shared-UI-Primitive, 1-Stream-SSE & Login-Politur**
  - **Abhängigkeit:** `R1.4b`.
  - **Zielowner & Dateien/Symbole:**
    - `src/app/globals.css`, `src/app/layout.tsx`, `src/components/layout/sidebar.tsx`,
    - `src/components/ui/{button,badge,card,input}.tsx`, neu `src/components/ui/select.tsx`,
    - `src/components/shared/status-badge.tsx`,
    - Neu (wiederverwendbares Primitiv-Kit, `<= 320 LOC` je Datei, 0 neue schwere UI-Frameworks):
      - `src/contexts/{theme-context,live-events-context}.tsx` (`LiveEventsProvider`: **1 geteilte SSE-Verbindung pro Browser-Tab** für Sidebar + aktive Seite, statt doppelter `EventSource` gegen das 32-Client-Limit!),
      - `src/components/shared/{theme-toggle,toast-provider,page-header,empty-state,skeletons,filter-pill-group,progress-bar,copy-button,searchable-combobox,confirm-dialog,sticky-save-bar}.tsx`,
      - `src/components/layout/maintenance-banner.tsx`,
    - `src/hooks/use-live-events.ts`, `src/app/login/page.tsx`.
  - **Umsetzung:**
    1. **Design-Tokens & WCAG-AA-Kontraste reparieren (`globals.css`, `status-badge.tsx`):**
       - Fehlendes `--color-destructive-foreground` / `--destructive-foreground` definieren (repariert `button.tsx` & `badge.tsx`!) sowie semantische Status-Tokens (`--status-{success,warning,info,error}` + `-foreground`/`-surface`) für Light & Dark Mode.
       - `status-badge.tsx` auf semantische Tokens umstellen (behebt schwarzen Text auf farbigem Badge im Dark Mode) und `"converting"` neben `"extracting"` ergänzen.
       - Desktop-Layout-Grundhygiene: `min-w-0` im Hauptcontainer von `layout.tsx` (kein horizontales Überlaufen bei 1024–1280 px), pro Route sprechender Browser-`<title>` über `title: { default: PRODUCT_NAME, template: "%s — Pingufunk" }` in `src/app/layout.tsx` plus schlanke Server-Component-Route-`layout.tsx`-Dateien (da die `page.tsx`-Routen `"use client"` sind und kein `export const metadata` unterstützen), `tabular-nums`-Standard für Bytes/Speeds/ETAs/Zähler, `aria-[invalid=true]:border-destructive` auf `Input`, neues einheitliches `<Select>`-Primitiv.
    2. **Light / Dark / System Theme-Switcher:** Umschalter in der Sidebar, `localStorage`-Persistenz, reaktiver `matchMedia('(prefers-color-scheme: dark)').addEventListener('change', …)`-Listener und Nonce-kompatibles Initial-Script ohne FOUC.
    3. **Geteilter `LiveEventsProvider`, Toast-System & globales Maintenance-Banner:**
       - `LiveEventsProvider` im `RootLayout` teilt genau 1 `EventSource("/api/events")` pro Tab mit klarem Status (`Verbunden` | `Verbinde…` | `Limit erreicht (503)` | `Polling-Fallback`) und exponentiellem Backoff bei 503.
       - Barrierefreie Toast-Region (`aria-live="polite"`) und globales Wartungsmodus-Banner (`writesEnabled === false`) auf allen Routen.
    4. **Wiederverwendbare UI-Bausteine & Sidebar-/A11y-Feinschliff:**
       - Kompakte Desktop-Sidebar (`<1024 px`): Hover-Layout-Shift durch expliziten Ein-/Ausklapp-Button + `focus-within` + Tooltips ersetzen; Live-Badges (aktive Downloads, bald ablaufende Titel) über den geteilten `LiveEventsProvider` speisen; `aria-current="page"` und Skip-to-Content-Link in `layout.tsx`.
       - Semantik: `CardTitle` mit Heading-Prop (`h2`/`h3`), `Badge` als `<span>`, Tastaturkürzel (`/` fokussiert Suche, `Esc` schließt Dialoge/Filter).
       - Gemeinsame Bausteine (`PageHeader`, `EmptyState`, `TableSkeleton`/`CardSkeleton`, `FilterPillGroup`, `ProgressBar`, `CopyButton`, `SearchableCombobox`, `ConfirmDialog`, `StickySaveBar`) für `R6.2`–`R6.6` bereitstellen.
    5. **Login (`/login`):** Passwort-Sichtbarkeits-Toggle, Live-`Retry-After`-Countdown (aus `ApiClientError.headers`) bei `429`, Session-Hinweis und Beseitigung des deaktivierten Formular-Flackerns bei ausgeschalteter Auth.
  - **Erhaltener Vertrag & Ausschlüsse:** Desktop-only-Verifikation (kein Mobile-Scope), 0 neue schwere UI-Libraries, strikte Client-Bundle-Freiheit (`architecture.guard`).
  - **Binäre Abnahme & Gates:**
    - Kausale UI-Tests (`src/components/shared/status-badge.test.tsx`, `src/app/login/page.test.tsx`, `src/hooks/use-live-events.test.tsx`, neue Specs für Theme-Toggle, `LiveEventsProvider`, Toast & Sidebar-A11y) + Desktop-Visual-QA (Light + Dark Mode, 1024 px & 1440 px, 0 Console-/CSP-Errors).
    - Gates: `./scripts/pf check`, `./scripts/pf test --suite ui.unit --strict`, `./scripts/pf build`.

- [x] **R6.1b — Einheitliche deutsche UI-API-Fehlermeldungen (ohne Protokoll-Drift)**
  - **Abhängigkeit:** `R1.4a`.
  - **Zielowner & Dateien/Symbole:**
    - `src/app/api/{proxy-test,search,cache,inventory/sync,downloads/[id]/diagnostics,auth/session,system,providers}/route.ts`,
    - `src/orchestration/ui-search.ts` (`"Query too short"`, `"Invalid search parameters"`, `"Provider search failed"`),
    - zugehörige Unit-Specs (`src/orchestration/ui-search.test.ts`, `src/app/api/proxy-test/route.test.ts` usw.).
  - **Umsetzung:**
    1. Alle internen, ausschließlich von der Web-UI konsumierten API-Routen und `src/orchestration/ui-search.ts` von versprengten englischen Fehlermeldungen auf konsistentes, präzises Deutsch vereinheitlichen (externe Newznab- und SABnzbd-Protokoll-Endpunkte `/api`, `/api/download`, `/api/newznab*` behalten verbindlich ihre englischen Standard-Protokolltexte!).
  - **Erhaltener Vertrag & Ausschlüsse:** HTTP-Statuscodes, Fehler-Redaktion und externe Arr-Protokolle bleiben unverändert.
  - **Binäre Abnahme & Gates:**
    - Kausale Tests (`src/orchestration/ui-search.test.ts`, `src/app/api/proxy-test/route.test.ts`, `src/app/api/downloads/route.test.ts`): alle UI-Fehlerpfade liefern deutsche Meldungen; Newznab/SAB behalten englische Standardmeldungen.
    - Gates: `./scripts/pf check`, `./scripts/pf test --suite protocol.unit --suite transports.unit --suite ui.unit --strict`.

- [x] **R6.2 — Dashboard (`/`) & Downloads (`/downloads`) auf Power-User-Niveau heben**
  - **Abhängigkeit:** `R3.4`, `R4.1`, `R4.3`, `R6.1a`.
  - **Zielowner & Dateien/Symbole:**
    - `src/app/page.tsx`, `src/lib/system-information.ts` (Allein-Owner für `enrichment` + `publicUrl`!),
    - Neu (unter `src/app/`, wahrt `ALLOWED_TARGETS.components`!): `src/app/_components/ops-health-panel.tsx`,
    - `src/app/downloads/page.tsx`, `src/app/downloads/use-downloads.ts` (exakter Dateiname `.ts`!), `src/app/downloads/{queue-controls,history-controls}.tsx` (beide `<= 320 LOC` schneiden),
    - Neu (`<= 320 LOC`): `src/app/downloads/{bulk-action-bar,lane-status-strip}.tsx`,
    - `src/components/job-diagnosis.tsx` (`"paused"`-Anzeige ergänzen).
  - **Umsetzung:**
    1. **Dashboard (`/`):**
       - Darstellungsbug `"- 0:00:00 verbleibend"` und `"0.00 MB"` auf wartenden/pausierten Jobs ohne Größe beheben; visuelle `<ProgressBar>` + Quick-Aktionen (Pause/Resume/Abbruch) auf aktiven Downloads sowie SSE-Status über `LiveEventsProvider` ergänzen.
       - Bisher verdeckte Betriebsdaten in `src/app/_components/ops-health-panel.tsx` sichtbar machen: `systemInfo.catalogue.lastError`, `inventory.{sonarr,radarr}.stale`, **Enrichment-Worker-Status** (`enrichment` + `publicUrl` in `parseSystemInformation()` erhalten!) und **Sendermodul-Status** via `GET /api/providers`.
       - Geführten Erststart-Hinweis anzeigen, solange `system.setupComplete === false`; Ablauf-Radar bei deaktiviertem Sonarr & Radarr sauber einklappt/mit Setup-CTA statt leerer Karte darstellen; „Letzte Aktivitäten → Alle anzeigen“ auf `/downloads?tab=history` verlinken.
    2. **Downloads (`/downloads`):**
       - Alle bereits gebauten + in `R3.4` erweiterten Bulk-/Steuer-APIs freischalten: Mehrfachauswahl-Checkboxen in Queue & History (`pause`, `resume`, `priority`, `change_cat`, `delete`), `Fehlgeschlagene leeren` (`ids: "failed"`), `Gesamte History leeren` (`ids: "all"`), Queue-Reihenfolge (`reorder` hoch/runter innerhalb gleicher Priorität), aktives **Speed-Limit & Quick-Throttle** (`speedlimit`), sowie **Transport-Lane-Leiste** (MP4/HLS/YouTube aktiv vs. konfiguriert).
       - Per-Row-Pause auch auf laufenden `downloading`-Jobs aktivieren (passend zu `R3.4`); visuelle `<ProgressBar>` je Zeile (inkl. `"converting"`-Phase); `QueueStatusHeader` nach `R3.4`-Swap sowohl **Zielspeicher (`diskspace2`)** als auch (bei abweichendem Volume) **Temp-Speicher (`diskspace1`)** zeigen lassen, doppeltes Wartungs-Banner entfernen (kommt global aus `R6.1a`) und interaktiven `<Button>` aus `<output>` lösen.
       - Inline-`<JobDiagnosis />` aus vollgestopften Tabellenzellen in ein sauberes aufklappbares Zeilen-Detail verlagern; Kategorie-Filter als `<Select>`, unangewandten Filter-Entwurf klar kennzeichnen, `0:00:00`-ETA bei wartenden/pausierten Zeilen durch `—` ersetzen, `01.01.1970`-Bug bei `completed === 0` fixen, History um `Kategorie`, `Zielpfad` (`storage`) und redaktierte Kurz-Fehlermeldung (`fail_message`) ergänzen, fehlendes `aria-label` am Retry-Button nachziehen, `?tab=queue|history` in die URL syncen, SSR-`new Date()`/`suppressHydrationWarning` sauber durch `Date | null` ersetzen und doppelte `overflow-x-auto`-Wrapper entfernen.
  - **Erhaltener Vertrag & Ausschlüsse:** Idempotente Aktionen, `<ConfirmDialog>` mit `delFiles`-Option und `JobDiagnosis` (inkl. Arr-Importprüfung) bleiben erhalten.
  - **Binäre Abnahme & Gates:**
    - Kausale UI-Tests (`src/app/page.test.tsx`, `src/app/downloads/{use-downloads,history-controls}.test.tsx`, neue Queue-Bulk-Specs) + Desktop-Visual-QA (`/`, `/downloads` in Light & Dark Mode).
    - Gates: `./scripts/pf check`, `./scripts/pf test --suite ui.unit --strict`, `./scripts/pf build`.

- [x] **R6.3 — Bestand (`/shows`) & Suche (`/search`) voll aktionsfähig, schnell & präzise machen**
  - **Abhängigkeit:** `R2.2b`, `R2.4b`, `R6.1a`, `R6.1b`.
  - **Zielowner & Dateien/Symbole:**
    - `src/app/api/inventory/route.ts`, `src/orchestration/{availability,episode-availability,movie-availability}.ts` (erlauben `availability=match_blocked` + `cutoffUnmet`, liefern optionales Best-Candidate-`enqueue`-Payload via `createUiNzbDownloads` sowie `suggestedTopic`/`suggestedChannel` für Ruleset-Sprung),
    - `src/app/shows/{page,wanted-series-table,wanted-movies-table}.tsx` (modular `<= 320 LOC`),
    - `src/orchestration/ui-search.ts`, `src/lib/{rendition-quality,ui-enqueue}.ts`, `src/hooks/use-content-search.ts`,
    - `src/app/search/page.tsx` (442 LOC in Filterleiste + Ergebniskarte + Batch-Leiste `<= 320 LOC` schneiden).
  - **Umsetzung:**
    1. **Bestand (`/shows`):**
       - Filter-Lücke schließen (`api/inventory/route.ts` + `availability.ts` + UI): eigenen Filter-Tab `Match blockiert` + Cutoff-/Upgrade-Badge & -Filter ergänzen.
       - Textsuche auf Tab 1 („Gesuchter Bestand“), Sender-Filter, Sortierung (Ablaufdatum, fehlende Episoden, Titel, Jahr), Direkt-Sync-Buttons (Arr + Katalog), 1-Klick-**Direkt-Enqueue** auf verfügbaren Episoden/Filmen, Direkt-`Suchen`-Link auf aufgeklappten Episoden, direkter **Ruleset-Editor**-Sprung bei `match_blocked`-Serien, klickbare Gesamtzeile + „Alle auf-/zuklappen“, Lazy-Load von `/api/shows` erst beim Öffnen von Tab 2 (inkl. Suche nach `tvdbId`) sowie vollständiger URL-Sync (`?tab=...&availability=...&kind=...&sort=...&q=...`).
    2. **Suche (`/search`):**
       - **Backend-No-Op `type=series` beheben (`ui-search.ts`):** Serien sauber von Filmen trennen — auch ohne TMDB-Key (über Serien-Koordinaten/Rulesets/Dauer-Heuristik, mit transparentem Hinweis statt stiller Identität zu `"Alle"`!).
       - 1-Zeichen-Suchen (z. B. _„M“_ aus `R2.2a`) in `use-content-search.ts` und `ui-search.ts` sauber unterstützen (oder exaktes Mindestlängen-Verhalten konsistent abstimmen).
       - `formatSearchResult()` um `renditionDetails` (reale Pixelmaße je Qualität → menschenlesbares Dropdown `1080p HD (1920×1080)` statt rohem `hd`/`sd`/`low`), `geo` (`DE`/`AT`/`CH`-Badge), `sortBy`/`sortOrder` und `offset`/Pagination bis Limit 100 erweitern.
       - Externen **Mediathek-Vorschau-Link (`result.url_website`, `rel="noopener noreferrer"`)**, Provider-Filter & Trefferzähler (`provider` + `providers=true`), Fassungs-/Qualitätsfilter (AD/DGS/OV ausblenden, nur HD, Mindestdauer), **Batch-Auswahl & Batch-Enqueue** (mit gemeinsamem Kategorie-/Qualitäts-Selector), „Eingereiht“-Status direkt auf jeder Karte, `title`-Tooltips auf gekürzten Titeln, aufklappbare Beschreibungen und hilfreichen Zero-Query-Startzustand einbauen.
       - **`UiEnqueueError.uncertain`-Fix (`src/lib/ui-enqueue.ts`):** Deterministische `400`/`403`/`503` (Wartungsmodus!) löschen den Enqueue-Key und zeigen niemals den irreführenden `<UncertainEnqueue>`-Dialog; Enqueue-Buttons bei `writesEnabled === false` deaktivieren; `/search` liest Kategorien leichtgewichtig (nicht mehr per `/api/downloads?queueLimit=1&historyLimit=1` inkl. `statfs`!).
  - **Erhaltener Vertrag & Ausschlüsse:** Echte unsichere Netzwerkfehler (Timeout/502) zeigen weiterhin `<UncertainEnqueue>`; `/movies`-Redirect auf `/search?type=movies` bleibt intakt.
  - **Binäre Abnahme & Gates:**
    - Kausale Tests (`src/orchestration/ui-search.test.ts`, `src/lib/ui-enqueue.test.tsx`, `src/hooks/use-content-search.test.tsx`, `src/app/shows/page.test.tsx`, neue Search-UI-Specs): `type=series` filtert real; `availability=match_blocked` funktioniert durchgängig API → UI; 403/503 Wartungsfehler triggern niemals `UncertainEnqueue`; Mediathek-Link, Geo-Badge & Pixelmaß-Labels rendern; Batch-Enqueue nutzt getrennte Idempotenz-Keys. Desktop-Visual-QA auf `/shows` & `/search`.
    - Gates: `./scripts/pf check`, `./scripts/pf test --suite protocol.unit --suite ui.unit --strict`, `./scripts/pf build`.

- [x] **R6.4 — Rulesets (`/rulesets`): Visueller Builder, 110 Bundled-Rulesets, Auto-Suggest & Import/Export**
  - **Abhängigkeit:** `R2.4a`, `R3.1b`, `R6.1a`.
  - **Zielowner & Dateien/Symbole:**
    - `src/app/rulesets/{page,ruleset-editor-dialog,ruleset-json-help}.tsx` (`ruleset-editor-dialog.tsx` 402 LOC schneiden `<= 320 LOC`),
    - Neu (`<= 320 LOC`): `src/app/rulesets/{visual-filter-builder,visual-title-rules-builder,bundled-rulesets-panel}.tsx`.
  - **Umsetzung:**
    1. **Visueller Rule-Builder (+ optionaler JSON-Expertenmodus):** Strukturierte Zeilen-Editoren für Filter (Attribut, Operator inkl. Negativ-Operatoren, Wert, Case-Sensitivity) und Titel-Regeln (`static` / `regex` / `replace`), plus Felder für `seasonOffset`, `episodeOffset`, `staticSeason`, `seasonMap`, `extractField` und `priority` im breiteren `max-w-4xl`-Dialog mit sticky Header/Footer und Bestätigung bei ungespeicherten Änderungen vor `Esc`/Schließen.
    2. **110 Bundled-Rulesets sichtbar & klonbar:** Zweiter Tab „Gebündelte Rulesets (110)“ via `GET /api/rulesets?includeBundled=1` mit Suche, Dry-Run und 1-Klick-„Als eigenes Ruleset übernehmen“.
    3. **Komfort & Korrektheit:** `<SearchableCombobox>` (via `/api/inventory?mode=targets`) als TVDB-/Arr-Picker, Button **„Muster automatisch vorschlagen“** (`POST /api/rulesets/suggest`), `tvdbId` im Dry-Run (`handleDryRun`) mitgeben + aufgelöste Ziel-Episode anzeigen, Suche nach `tvdbId` + Strategie-Filter, Duplizieren, Einzel-JSON-Export/-Import, Doppelklick-Schutz beim Löschen, Toast-Feedback, und Schreib-Buttons bei `writesEnabled === false` deaktivieren (Dry-Run & Suggest bleiben aktiv!).
  - **Erhaltener Vertrag & Ausschlüsse:** Nativer `<dialog showModal()>`-Fokus-Trap, ReDoS-Prüfung und `?draft=1`-Deep-Link bleiben erhalten.
  - **Binäre Abnahme & Gates:**
    - Kausale UI-Tests (`src/app/rulesets/ruleset-editor-dialog.test.tsx`, neue Builder-/Bundled-Specs): Erstellen/Testen rein über den visuellen Builder; Klonen eines gebündelten Rulesets; Auto-Suggest befüllt Strategie & Regex; Dry-Run sendet `tvdbId`; `writesEnabled=false` sperrt Save/Delete, erlaubt Dry-Run. Desktop-Visual-QA auf `/rulesets`.
    - Gates: `./scripts/pf check`, `./scripts/pf test --suite ui.unit --strict`, `./scripts/pf build`.

- [x] **R6.5 — Diagnose & Logs (`/logs`): Persistentes Audit-Log, `Sync`-Filter, Suche/Export & Match-Debugger-Ausbau**
  - **Abhängigkeit:** `R2.1b`, `R2.4a`, `R6.1a`.
  - **Zielowner & Dateien/Symbole:**
    - `prisma/schema.prisma`, `prisma/legacy/sqlite/schema.prisma` + Dual-Backend-Migration (rekonstruierbare Tabelle `ActivityEvent` mit `id String @id @default(cuid())` — ausdrücklich **kein** `@default(autoincrement())`, damit `postgresql-verify.mjs` `synchronizeOwnedSequences` nicht fehlschlägt — und Retention-Cap 2.000–5.000 Zeilen),
    - `scripts/sqlite-schema.mjs` (`reconstructibleModelNames` um `"ActivityEvent"` ergänzen!), `src/lib/db-schema.test.ts` (Modellzähler SQLite `12→13` / PG `15→16`), `tests/integration/postgresql-schema-catalog.test.ts` (`"ActivityEvent"`),
    - `scripts/test/run-postgresql-suite.sh` und `scripts/postgresql-container-smoke.sh` (`GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE ... "ActivityEvent"`!),
    - `src/lib/activity-log.ts` (**bleibt DB-frei & synchron für reine Unit-Tests!** Exponiert registrierbaren Persistence-Sink),
    - Neu: `src/server/activity-store.ts` (gebundene asynchrone Write-Queue, No-Op bei `!writesEnabled()` & Unit-Tests, `flushActivityPersistence()` bei Shutdown, Retention-Hook in `db-maintenance.ts`), verdrahtet in `src/instrumentation.ts`,
    - `src/app/api/diagnostics/route.ts` (Server-Pagination `limit`/`offset`, `q`-Suche & `filter=sync`),
    - `src/app/logs/{page,match-debugger}.tsx` (beide `<= 320 LOC` schneiden),
    - `scripts/ci-detect-scope.mjs` (`DB_PATTERNS`: `src/server/activity-store.ts`, `src/app/api/diagnostics/route.ts`), `docs/development/api-reference.md`, `test-matrix/domains/downloads-transports.json`.
  - **Umsetzung:**
    1. **Sauber entkoppeltes, persistentes Audit-Log:** `src/server/activity-store.ts` registriert beim Server-Boot einen gebundenen asynchronen Schreib-Sink auf `activity-log.ts` (vermeidet Prisma-Initialisierung und unawaited Promises in DB-losen Unit-Tests); im Lesemodus strikt RAM-only.
    2. **Logs-UI (`/logs`):** Fehlenden **`Sync`-Filter** (`filter=sync`) einbauen; Volltextsuche, Datums-+Zeitstempel, **Live-Stream pausieren/fortsetzen**, JSON-/CSV-Export, Puffer-/Filter-Reset, veralteten Untertitel („Ringpuffer der letzten 100“) aktualisieren und gemeinsame `<Table>`-Komponente statt rohem `<table>` nutzen.
    3. **Match-Debugger aufwerten (`match-debugger.tsx`):** `<SearchableCombobox>` gespeist aus leichtgewichtigem `/api/inventory?mode=targets`, `AbortController` auf `executeExplain`, URL-synchronisierte bookmarkbare Suchläufe, Filter/Collapse für `Gematcht` vs. `Abgelehnt`, `title`-Tooltips & `<CopyButton>` auf `releaseTitle`, Auto-Load der Tab-Diagnose beim Mount, Direkt-Enqueue auf gematchten Treffern, und `Ruleset-Entwurf erstellen` auch bei 0 Treffern oder anderen Ablehnungsstufen zulassen.
  - **Erhaltener Vertrag & Ausschlüsse:** Redaktion aller Secrets/URLs vor DB-Write bleibt garantiert; DB-Fehler im Audit-Sink brechen niemals Suche oder Download ab.
  - **Binäre Abnahme & Gates:**
    - Kausale Tests (`src/lib/observability.test.ts`, `src/app/logs/page.test.tsx`, `tests/integration/{sqlite,postgresql}-runtime.test.ts`): Events überleben Restart; `filter=sync` & Volltextsuche funktionieren; pausierter Stream hält Tabelle stabil; CSV/JSON-Export enthält 0 Secrets; `PINGUFUNK_WRITES_ENABLED=0` schreibt 0 Zeilen; `database.postgresql` CI läuft mit `"ActivityEvent"`-Grants grün. Desktop-Visual-QA auf `/logs`.
    - Gates: `./scripts/pf check`, `./scripts/pf test --suite database.schema --suite transports.unit --suite ui.unit --suite database.sqlite --suite ci.workflows --suite docs.guard --suite matrix.self-check --strict`, plus `--suite database.postgresql --strict`.

- [x] **R6.6 — Einstellungen (`/settings`) & Setup-Assistent (`/setup`): State-Loss-Fixes, Ergonomie & einheitliche Secret-Übersicht**
  - **Abhängigkeit:** `R1.2`, `R1.4a`, `R2.2b`, `R6.1a`.
  - **Zielowner & Dateien/Symbole:**
    - `src/hooks/use-settings-form.ts`, `src/contexts/settings-context.tsx` (`resetSetting(key)` über `SettingsResponseOrder`),
    - `src/app/api/settings/route.ts` (deklarative Secret-Status-Map aus `SERVER_SECRET_ENVS`/`CREDENTIAL_ENV` statt verstreuter Ad-hoc-Header),
    - `src/app/settings/{page,general-settings-cards,api-keys-card,arr-integration-card,bandwidth-settings-card,matching-settings-cards,sync-status-card,youtube-settings,config-backup-card,system-info-card}.tsx` (Hotspots `<= 320 LOC` schneiden),
    - Neu (`<= 320 LOC`): `src/app/settings/secrets-overview-card.tsx`,
    - `src/app/setup/{page,arr-setup-tabs,setup-validation-step}.tsx` (`setup/page.tsx` 365 LOC schneiden).
  - **Umsetzung:**
    1. **State-Loss-Bugs & Race-Conditions beheben:**
       - `useSettingsForm` um `resetDraft()` erweitern und an `Gespeicherten Stand neu laden` hängen; `resetSetting(key)` in `SettingsContext` durch `SettingsResponseOrder` schleusen (verhindert Races zwischen `DELETE` & `POST`).
       - `<YoutubeSettings />` beim Tab-Wechsel nicht länger ungemountet verwerfen + `beforeunload`- & Tab-Wechsel-Warnung bei ungespeicherten Entwürfen.
    2. **Settings-Ergonomie & Optik massiv aufwerten:**
       - Doppeltes äußeres `<Card>` um `<Tabs>` entfernen, Container auf `max-w-5xl`/`max-w-6xl` verbreitern (Tabellen klippen nicht mehr!), aktiven Tab in die URL syncen (`?tab=matching`, tiefverlinkt von `/shows`), `text-green-500`-/`bg-green-500`-Kontraste in `SystemInfoCard` & `SetupValidationStep` auf semantische Status-Tokens aus `R6.1a` umstellen.
       - Sichtbare Dirty-Indikatoren auf Karten & Tabs + globale `<StickySaveBar>` („Alle Änderungen speichern“ / „Verwerfen“); schnelle Einstellungs-Suche; durchgängige `normalizeSetting()`- + `aria-invalid`-Validierung auch auf `matching.threshold`, `matching.minDuration`, `cache.ttl.metadata` und `ArrIntegrationCard`; Schedule-Eingaben in `BandwidthSettingsCard` bei deaktiviertem Zeitplan klar dimmen/einklappen; Schreib-/Sync-Buttons bei `writesEnabled === false` deaktivieren.
       - Unverdrahtete Backend-Funktionen freischalten: Einzel-Reset **„Auf Standard zurücksetzen“** (`DELETE /api/settings?key=…`), expliziter **„Voll-Sync erzwingen“** (`mode: "full"`) in `SyncStatusCard`, Schalter für `provider.mediathekview.enabled`, Icon am `YouTube`-Tab, konsistente Karten-Optik für den ORF-Schalter, Toast statt `clearResult`-Modal, fehlerbehandelte Blob-Downloads statt rohem `<a href="/api/settings/export" download>`, und **einheitliche Übersicht aller Server-Secrets** (`SecretsOverviewCard`, inkl. TVDB PIN, Webhook-Token, Sonarr/Radarr, Pro-Sender-Proxys & Live-Statusbadges) gespeist aus einer einzigen deklarativen Status-Map (dedupliziert auch `ConfigBackupCard.collectPendingSecrets`).
    3. **Setup-Assistent (`/setup`) abrunden:**
       - Schritt-Indikatoren direkt klickbar machen; `download.path` sofort auf Schritt 1 speichern; doppelte Verbindungstest-UI aus Schritt 2 & 3 zusammenführen; `<CopyButton>` (mit `aria-label`) für Port, Kategorie und API-Key-Hinweis in `ArrSetupTabs`; Port-Fallback (`6767` vs. `3000` + Docker-Hinweis) & Schutz gegen `isLoading`-Wipe beim Reload; Reverse-Arr-Inventory- & Reverse-Proxy-Hinweise integrieren.
  - **Erhaltener Vertrag & Ausschlüsse:** 0 Klartext-Secrets in UI/DB; geordnete Schreib-Queue (`SettingsResponseOrder`) bleibt intakt.
  - **Binäre Abnahme & Gates:**
    - Kausale UI-Tests (`src/hooks/use-settings-form.test.tsx`, `src/contexts/settings-context.test.tsx`, `src/app/settings/{api-keys-card,general-settings-cards,config-backup-card}.test.tsx`, `src/app/setup/setup-page.test.tsx`): `Neu laden` setzt Entwürfe zurück; Tab-Wechsel weg von `YouTube` behält Änderungen; Einzel-Reset ruft `DELETE /api/settings?key=…` geordnet auf; Voll-Sync sendet `{ mode: "full" }`; ungültiges `matching.threshold` setzt `aria-invalid`; Export-Fehler zeigt Toast statt Fehler-JSON-Download. Desktop-Visual-QA auf `/settings` (alle 6 Tabs) & `/setup`.
    - Gates: `./scripts/pf check`, `./scripts/pf test --suite ui.unit --strict`, `./scripts/pf build`.

- [x] **R6.7 — Optional: Zweitsprache Englisch für die Web-UI (`i18n` DE/EN — Gate G4)**
  - **Abhängigkeit:** `R6.1a`–`R6.6` sowie expliziter Beschluss in **Gate G4**.
  - **Zielowner & Dateien/Symbole:**
    - Bei Freigabe „DE/EN“: Neu `src/lib/i18n/{index,de,en}.ts` (Node-frei, typsicheres Wörterbuch ohne externes i18n-Framework), `test-matrix/domains/ui.json` (`path_rules` für `src/lib/i18n/**`), Sprach-Umschalter in Sidebar/Settings;
    - Bei Beschluss „Deutsch-only“: expliziter Hinweis in `README.md` + Abschluss dieser Checkbox ohne Code-Ballast.
  - **Umsetzung:**
    1. Falls Gate G4 „DE/EN“ freigibt: typgeprüfte Schlüssel (`t("...")`) mit 100 % Parität zwischen `de.ts` und `en.ts`, Sprach-Persistenz in `localStorage` (Default `de`), sowie sprachabhängige Datums-/Zahlenformatierung (`de-DE` / `en-US`).
  - **Erhaltener Vertrag & Ausschlüsse:** Externe Newznab-/SAB-Protokolle bleiben unverändert englisch; kein schweres Drittanbieter-i18n-Framework.
  - **Binäre Abnahme & Gates:**
    - TypeScript 7 garantiert 100 % Schlüsselparität; UI-Tests prüfen Sprachwechsel + Persistenz; Desktop-Visual-QA in DE & EN.
    - Gates: `./scripts/pf check`, `./scripts/pf test --suite ui.unit --suite matrix.self-check --strict`, `./scripts/pf build`.

---

### Phase R7 — Observability, Alerting & Online-Backup

- [x] **R7.1 — Prometheus-`/api/metrics`, `X-Pingufunk-Diagnostic-Id`-Abruf & Request-Korrelations-Logs**
  - **Abhängigkeit:** `R2.1b`, `R6.2`, `R6.5`.
  - **Zielowner & Dateien/Symbole:**
    - Neu: `src/lib/metrics.ts` (schlanke, abhängigkeitsfreie Prometheus-Text-Format-Registry, Process-Singleton),
    - Neu: `src/app/api/metrics/route.ts`, neu: `src/app/api/diagnostics/decisions/[id]/route.ts`,
    - `src/proxy.ts` (`/api/metrics` in `EXEMPT_EXACT_PATHS`, damit Prometheus-Scraper mit `PINGUFUNK_API_KEY` nicht vor der Route an Web-UI-Auth 401 scheitern!),
    - `src/lib/decision-diagnostics-runtime.ts`, `src/lib/logger.ts`, `src/app/logs/page.tsx` (Link/Abruf per `X-Pingufunk-Diagnostic-Id`),
    - `docs/development/api-reference.md`, `docs/operations/troubleshooting.md`, `scripts/ci-detect-scope.mjs` (`DB_PATTERNS` für `/api/metrics`), `test-matrix/domains/matching-protocol.json` (`path_rules` + neue Specs `src/lib/metrics.test.ts` & API-Specs).
  - **Umsetzung:**
    1. **Prometheus `/api/metrics`:** Exakter Auth-Vertrag direkt in der Route: zulässig bei gültigem `PINGUFUNK_API_KEY` **oder** gültiger UI-Session **oder** wenn weder API-Key noch UI-Auth konfiguriert sind (sonst `401`, bei fehlkonfigurierten Secrets fail-closed `503`). Exportiert HTTP-/Newznab-/SAB-Zähler & Latenz-Histogramme, Katalog-Größe/-Alter/-Fehler, aktive Downloads je Transport-Lane, Worker-Lease-Status, Cache-Hit/Miss-Raten, Enrichment-Gesundheit je Sender, DB-Pool-Kennzahlen und freien Speicherplatz.
    2. **Diagnostic-ID-Endpunkt:** `GET /api/diagnostics/decisions/[id]` (UI-Auth-geschützt via `withApiHandler`) liefert den gespeicherten, redaktierten `DecisionReport` aus `readDecisionReport(id)` (`404` bei unbekannt/abgelaufen) und ist direkt in `/logs` abrufbar.
    3. **Request-Korrelation:** Optionale `requestId`/`correlationId` via `AsyncLocalStorage` an `LOG_FORMAT=json`-Logs heften.
  - **Erhaltener Vertrag & Ausschlüsse:** 0 neue schwere Telemetry-Dependencies; 0 Secrets in Metriken/Labels; `parseSystemInformation()` bleibt alleiniger Owner von `R6.2`.
  - **Binäre Abnahme & Gates:**
    - Kausale Tests (neue `src/lib/metrics.test.ts`, API-Specs für `/api/metrics` & `/api/diagnostics/decisions/[id]`, `src/proxy.test.ts`, `src/app/logs/page.test.tsx`): gültiges Prometheus-Textformat (`# TYPE`); Prometheus-Scrape mit `X-Api-Key` gelingt trotz aktivem `PINGUFUNK_UI_PASSWORD`, ohne Key/Session liefert er `401`; korrelierte `X-Pingufunk-Diagnostic-Id` aus `/api/newznab` lässt sich exakt abrufen.
    - Gates: `./scripts/pf check`, `./scripts/pf test --suite protocol.unit --suite ui.unit --suite ci.workflows --suite docs.guard --suite matrix.self-check --strict`.

- [x] **R7.2 — Umfassendes Operational Alerting & Webhook-Retries**
  - **Abhängigkeit:** `R1.4a`, `R4.1`, `R4.2`, `R4.4a`.
  - **Zielowner & Dateien/Symbole:**
    - `src/lib/notifications.ts` (426 LOC in Transport/Retry + Event-Dispatcher schneiden), `src/lib/{notification-formats,notification-dedup,settings-schema}.ts`,
    - Neue Opt-in-Settings: `notifications.onDownloadCompleted`, `notifications.onWorkerAlert`, `notifications.onDiskLow`, `notifications.onAuthLockout`, `notifications.diskLowThresholdMiB`,
    - `src/server/{worker-lease,disk-space,db-maintenance,enrichment-worker,worker/job-runner}.ts`, `src/orchestration/youtube/registry-refresh.ts`, `src/app/api/auth/login/route.ts`,
    - `src/app/settings/notifications-settings-card.tsx`, `docs/operations/configuration.md`.
  - **Umsetzung:**
    1. **Begrenztes Retry & Format-Parität:** Transiente Webhook-Zustellfehler (Netzwerk/5xx/429) in `notifications.ts` mit begrenztem Backoff (3 Versuche: 2 s, 8 s, 20 s) non-blocking wiederholen; dauerhafte Fehler in `activity-log` protokollieren; `NotificationPayload["event"]` und Format-Adapter (inkl. `ntfy`-Tags, Discord-Farben, Pushover-Prioritäten) in `src/lib/notification-formats.ts` für alle neuen Events konsistent ergänzen.
    2. **Bisher stille Betriebsfehler anbinden (alle Opt-in + DB-Dedup):** `download.completed`, Worker-Lease-Verlust, YouTube-Registry-Refresh-Fehler (inkl. `recordActivity`), Enrichment-/API-Key-Degradation, proaktive Speicherplatz-Warnung (`disk.lowSpace` im Wartungs-Scheduler gegen `notifications.diskLowThresholdMiB`) sowie Login-Lockouts (`429`); alle neuen Schalter in `NotificationsSettingsCard` verdrahten. (`recoverInterruptedDownloads` nutzt bereits ab `R4.2` `notifyDownloadFailed()`.)
  - **Erhaltener Vertrag & Ausschlüsse:** Alle 6 Webhook-Formate, LAN-fähiger Metadata-geschützter Transport (`R1.1`, `redirect: "error"`) und DB-Dedup bleiben intakt.
  - **Binäre Abnahme & Gates:**
    - Kausale Tests (`src/lib/notifications.test.ts`, neue `src/app/settings/notifications-settings-card.test.tsx`): 503 → 200-Retry liefert aus; 400 wird nicht retried; jedes neue Event respektiert Opt-in, Dedup und alle 6 Payload-Formate; 0 Secret-Leaks.
    - Gates: `./scripts/pf check`, `./scripts/pf test --suite protocol.unit --suite ui.unit --suite docs.guard --strict`.

- [x] **R7.3 — Online-SQLite-Backup & `replace`-Modus für Config-Import**
  - **Abhängigkeit:** `R2.1a`, `R3.1b`, `R6.1a`.
  - **Zielowner & Dateien/Symbole:**
    - Neu: `src/server/sqlite-backup.ts`, neu: `src/app/api/system/backup/route.ts`,
    - `src/lib/config-backup.ts`, `src/app/api/settings/import/route.ts`, `src/app/settings/config-backup-card.tsx`,
    - `docs/operations/database.md`, `docs/development/api-reference.md`, `scripts/ci-detect-scope.mjs` (`DB_PATTERNS`), `test-matrix/domains/database.json` (`path_rules` + neue dual-backend Integrations-Spec `tests/integration/sqlite-backup-runtime.test.ts` im `database.sqlite`-Command).
  - **Umsetzung:**
    1. **Konsistentes Online-SQLite-Backup (`GET /api/system/backup`):** Erzeugt über `better-sqlite3` `.backup()` / `VACUUM INTO` in einem beschreibbaren Temp-Verzeichnis (`os.tmpdir()` / `DOWNLOAD_TEMP_PATH`, kompatibel mit `read_only: true` in `R8.1`!) eine transaktionssichere Online-Kopie von `rundfunkarr.db` (ohne rekonstruierbare `catalogue.sqlite`), prüft `PRAGMA quick_check`, streamt mit `Cache-Control: no-store` und bindet das Löschen der temporären Datei sauber an den **Stream-Lifecycle (`close`/`end`/`cancel`/`error`)** plus Fehler-Cleanup vor `return NextResponse` (niemals im Handler-`finally` vor Stream-Ende!). Auf PostgreSQL liefert der Endpunkt ehrlich `400` mit Verweis auf `pg_dump`; UI-Button in `ConfigBackupCard` lädt per fehlerbehandeltem Blob-Download (Toast bei Fehler).
    2. **Konfigurations-Import `mode=merge|replace`:** `POST /api/settings/import` um `mode` erweitern (Default `merge` für 100 % Abwärtskompatibilität; `replace` entfernt zusätzlich Settings/Rulesets außerhalb des Backups anhand der stabilen Ruleset-Identität aus `R3.1b` und weist alle Löschungen vorab im `?dryRun=1`-Diff + `<ConfirmDialog>` aus).
  - **Erhaltener Vertrag & Ausschlüsse:** Strikt UI-Auth-geschützt; JSON-Backups enthalten niemals Server-Secrets (`*_FILE`).
  - **Binäre Abnahme & Gates:**
    - Kausale Tests (`src/lib/config-backup.test.ts`, neue `tests/integration/sqlite-backup-runtime.test.ts` [SQLite-Backup-Roundtrip + PG HTTP 400]): gestreamtes SQLite-Backup ist vollständig, öffnungsfähig und besteht `PRAGMA quick_check`; Temp-Datei existiert bis Stream-Ende und wird nach Abschluss sowie bei Client-Abort gelöscht; PG liefert `400`; `import?mode=replace&dryRun=1` listet Löschungen ohne Write, `mode=replace` löscht atomar.
    - Gates: `./scripts/pf check`, `./scripts/pf test --suite protocol.unit --suite database.sqlite --suite ui.unit --suite ci.workflows --suite docs.guard --suite matrix.self-check --strict`, plus `--suite database.postgresql --strict`.

---

### Phase R8 — Container-Härtung, CI/Releases & Browser-E2E

- [x] **R8.1 — Container-Sicherheit, `read_only: true`-Kompatibilität & Compose-Härtung**
  - **Abhängigkeit:** `R1.4b`.
  - **Zielowner & Dateien/Symbole:**
    - `Dockerfile`, `entrypoint.sh`, `docker-compose.yml`, `docker-compose.postgresql.yml`,
    - `docs/operations/deployment.md`, `scripts/ci-fast-container-smoke.sh`, `scripts/run-integration-suites.sh`.
  - **Umsetzung:**
    1. **Image-Hygiene (`Dockerfile`):** Ungenutztes `shadow` (beseitigt unnötige setuid-Binaries `su`/`passwd`/`chsh`/`gpasswd`) und ungenutztes `tar` aus dem `runner`-Stage entfernen; Basis-Images (`node:26-alpine3.25@sha256:…`, `alpine:3.25@sha256:…`) verbindlich auf **Multi-Arch-OCI-Index-Digests** pinnen (damit `R8.2b` `linux/arm64` nicht bricht).
    2. **`read_only: true`-Kompatibilität (`entrypoint.sh`):** Statt `/etc/passwd` & `/etc/group` per `adduser`/`addgroup` zu beschreiben, direkt mit numerischem `su-exec "$PUID:$PGID"` (sowie direktem Non-Root-`--user`-Startpfad) ausführen, explizit `HOME=/tmp` & `TMPDIR=/tmp` exportieren (damit `yt-dlp`/Python nicht auf unlesbares `/root` zugreifen) und `tmpfs: [/tmp:exec]` dokumentieren.
    3. **Compose-Härtung & Smoke:** Empfohlene Sicherheitsdefaults (`cap_drop: [ALL]`, `security_opt: [no-new-privileges:true]`, `pids_limit`, Speicherlimits, `127.0.0.1:6767:6767`-Hinweis) in `docker-compose.yml` pflegen; in `scripts/ci-fast-container-smoke.sh` (bzw. separatem Read-Only-Smoke ohne Rootfs-Schreibzugriff auf `/app/public/...`) einen echten `--read-only --tmpfs /tmp:exec`-Containerstart sowie Abwesenheit von `shadow`/setuid-Binaries prüfen.
  - **Erhaltener Vertrag & Ausschlüsse:** `PUID`/`PGID`, nicht-destruktive Volume-Rechte (`download-directories.mjs`), `DATABASE_URL_FILE`-Auflösung und `SIGTERM (143)` bleiben intakt; **niemals lokale Container auf macOS starten (`2026-11-01`)**.
  - **Binäre Abnahme & Gates:**
    - `bash -n entrypoint.sh scripts/ci-fast-container-smoke.sh`, erfolgreicher Container-Smoke (inkl. `--read-only`) in Forgejo CI / freigegebenem Linux-Dev-Host.
    - Gates: `./scripts/pf check`, `./scripts/pf test --suite ci.workflows --suite docs.guard --strict`.

- [x] **R8.2a — `migrator`-GHCR-Publish, SemVer-Releases & Trivy-/SBOM-Pipeline (ungated)**
  - **Abhängigkeit:** `R8.1`.
  - **Zielowner & Dateien/Symbole:**
    - `.forgejo/workflows/ci.yml`, `scripts/ci-publish-ghcr.sh`, `scripts/ci-ghcr-manifest.mjs`, `scripts/test/verify-ci-workflows.mjs`,
    - `docs/development/testing-and-ci.md`, `docs/operations/deployment.md`.
  - **Umsetzung:**
    1. **`migrator`-Image auf GHCR veröffentlichen:** Das geprüfte One-Shot-Target `migrator` ebenfalls (analog zum Zero-Rebuild-`runner`) auf GHCR publizieren, damit PG-Betreiber Migrationen ohne lokalen Repo-Checkout ausführen können.
    2. **SemVer-Release-Flow (`v*.*.*`) & CVE-/SBOM-Scan:** Bei SemVer-Tag-Push `vX.Y.Z` geprüfte Tags (`:vX.Y.Z`, `:vX.Y`, `:latest` neben `:sha-<commit>`) publizieren und Release-Notes aus `CHANGELOG.md` ableiten; Trivy-CVE-Scan + SPDX/CycloneDX-SBOM im Container-Job integrieren.
  - **Erhaltener Vertrag & Ausschlüsse:** Zero-Rebuild der getesteten Image-ID auf `main`, kein automatischer Produktions-Rollout, kein `canary-sources` in Standard-CI.
  - **Binäre Abnahme & Gates:**
    - `scripts/test/verify-ci-workflows.mjs` aktualisiert & grün; Workflow-Validierung in Forgejo CI.
    - Gates: `./scripts/pf check`, `./scripts/pf test --suite ci.workflows --suite matrix.self-check --strict`.

- [x] **R8.2b — Optional: Multi-Arch (`linux/arm64`), Cosign-Signierung & geplante CI-Läufe (Gates G5, G6, G7)**
  - **Gate-Entscheid (2026-12-31):** G5 (`linux/arm64` vorerst zurückgestellt, Base-Images & `yt-dlp` bereits Multi-Arch-ready), G6 (Cosign vorerst deaktiviert, Trivy + CycloneDX/SPDX SBOM aus `R8.2a` aktiv), G7 (`pull_request`-Trigger in `ci.yml` aktiviert, `schedule:`-Verbot beibehalten).
  - **Abhängigkeit:** `R8.2a` sowie die jeweiligen expliziten Freigaben (**Gate G5** Multi-Arch, **Gate G6** Cosign, **Gate G7** PR-/Schedule-Trigger).
  - **Zielowner & Dateien/Symbole:**
    - `.forgejo/workflows/{ci,integration}.yml`, `scripts/ci-publish-ghcr.sh`, `scripts/test/verify-ci-workflows.mjs`, `docs/development/testing-and-ci.md`.
  - **Umsetzung:**
    1. **Gate G5:** Multi-Arch Buildx-Manifest (`linux/amd64` + `linux/arm64`) nach Prüfung der Runner-Bauzeiten aktivieren.
    2. **Gate G6:** Cosign-Image-Signierung / Attestation gemäß freigegebener Schlüssel-/OIDC-Strategie ergänzen.
    3. **Gate G7:** `pull_request`-Trigger in `ci.yml` sowie wöchentlichen/nächtlichen Schedule für `integration.yml` & Dependency-Audit nach bewusster Anpassung des `schedule:`-Verbots in `verify-ci-workflows.mjs` aktivieren.
  - **Erhaltener Vertrag & Ausschlüsse:** Nicht freigegebene Teil-Gates bleiben deaktiviert und dokumentiert; kein ungefragter Produktions-Rollout.
  - **Binäre Abnahme & Gates:**
    - `verify-ci-workflows.mjs` grün; verifizierter Lauf der freigegebenen Teil-Gates in Forgejo CI.
    - Gates: `./scripts/pf check`, `./scripts/pf test --suite ci.workflows --suite matrix.self-check --strict`.

- [x] **R8.3 — Echte Desktop-Browser-E2E-Tests (Playwright) & geschärfte Coverage-Floors**
  - **Abhängigkeit:** `R6.1a`–`R6.6`.
  - **Zielowner & Dateien/Symbole:**
    - `package.json`, `yarn.lock`, `knip.json` (Playwright-Config & E2E-Specs eintragen, sonst scheitert `code.dead-code`!),
    - Neu: `playwright.config.ts`, `tests/e2e/*.spec.ts`,
    - `vitest.config.mts`, `test-matrix/domains/ui.json` (neue Suite `ui.e2e` im Integration-Tier + `path_rules` für `tests/e2e/**`), `test-matrix/domains/quality.json` (`quality.test-files` um `"tests/**/*.spec.ts"` erweitern!), `test-matrix/runtime-budgets.json`,
    - `scripts/test/audit-test-quality.mjs` (`.spec.ts`-Support unter Domäne `"ui"`!), `scripts/test/verify-matrix-self-check.mjs`,
    - `scripts/test/run-postgresql-suite.sh`, `.forgejo/workflows/{ci,integration}.yml`.
  - **Umsetzung:**
    1. **Playwright-Desktop-E2E-Suite (`ui.e2e`):** Deterministische Desktop-E2E-Tests (Chromium Desktop-Viewport, kein Mobile) gegen ein echtes gebautes Next.js-Standalone-Bundle mit wegwerfbarer SQLite-DB & lokalem Mock-Provider (0 externe Live-Calls, 0 Docker) für Kernreisen: Login & Session-Widerruf, Setup-Assistent, `/search` → Enqueue → `/downloads` (SSE-Update + Bulk-Aktion + History-Delete), `/shows` → Match-Debugger → `/rulesets` (visueller Builder + Dry-Run + Save), `/settings` (Dirty-State + Reload + Theme-Toggle + 0 CSP-Errors).
    2. **Coverage-Lücken schließen:** V8-Coverage-Floors in `vitest.config.mts` um UI-Seiten (`src/app/**/*.tsx`), `src/components/**`, `src/hooks/**`, `src/contexts/**` und `src/proxy.ts` ergänzen; PostgreSQL-Pfad-Coverage im `database.postgresql`-Lauf (`run-postgresql-suite.sh` + `ci.yml`) erfassen.
    3. Alle temporären E2E-Traces/Screenshots nach Abschluss automatisch bereinigen (`2026-11-16`).
  - **Erhaltener Vertrag & Ausschlüsse:** 0-Schulden-Test-Qualitäts-Ratchet gilt auch für `.spec.ts`; schnelle Push-CI (`ci.yml`) bleibt durch Integration-Tier-Zuordnung von `ui.e2e` schnell.
  - **Binäre Abnahme & Gates:**
    - Alle E2E-Specs laufen deterministisch grün gegen das gebaute Bundle mit 0 Console-/Page-Errors; neue Coverage-Floors & Knip 6 bestehen strikt.
    - Gates: `./scripts/pf check`, `./scripts/pf test --tier fast --tier contract --strict`, `./scripts/pf test --suite quality.coverage --suite ui.e2e --suite ci.workflows --suite matrix.self-check --strict`.

---

### Phase R9 — Dokumentations-Synchronisation, Gesamtabnahme & Vertragsabschluss

- [ ] **R9.1 — Vollständige Doku-Synchronisation, Drift-Bereinigung, Abschluss-Gates & Vertrags-Closeout**
  - **Abhängigkeit:** alle umgesetzten Pakete `R1.1`–`R8.3`.
  - **Zielowner & Dateien/Symbole:**
    - `docs/README.md` (inkl. Korrektur der veralteten Zahl „45 DB-Settings“ auf den tatsächlichen Stand),
    - `docs/operations/{configuration,database,deployment,reverse-proxy,troubleshooting}.md`,
    - `docs/development/{api-reference,architecture,decisions,extending,providers,testing-and-ci}.md`,
    - `README.md`, `README.de.md`, `CHANGELOG.md`, `SECURITY.md`, `.env.example`, `AGENTS.md`,
    - `todo/platform-hardening-and-product-evolution.md` (Status-Banner `AKTIV` → `ABGESCHLOSSEN` und gemäß `AGENTS.md`-Konvention nach Abschluss sauber in Git-Historie archivieren).
  - **Umsetzung:**
    1. Vollständigen Drift-Abgleich aller Betriebs- und Entwicklungsdokumente gegen den tatsächlichen Endstand durchführen (Settings-Anzahl, Proxy-/Auth-/Cookie-Env-Vars, neue API-Routen, neue Sendermodule, Dual-Backend-Indizes, Playwright-E2E, Container-/GHCR-Artefakte und ADRs).
    2. Alle Produkt-Gates geschlossen auf dem Endstand verifizieren (bzw. unveränderte grüne Evidenz ehrlich ausweisen) und sämtliche vorübergehenden Prüfreste (Screenshots, Traces, Logs, temporäre DBs) restlos entfernen (`2026-11-16`).
    3. Status-Banner dieses Vertrags auf `Status: ABGESCHLOSSEN` setzen (bzw. abgeschlossenen Vertrag nach finaler Abnahme gemäß `AGENTS.md` aus `todo/` entfernen, damit er sauber in der Git-Historie erhalten bleibt), `git status` sauber verifizieren und den Abschluss-Commit direkt auf `origin/main` pushen (`2026-12-05`).
  - **Erhaltener Vertrag & Ausschlüsse:** Kein automatisches Produktions-Deployment, kein Live-Library-Grab und kein Upstream-PR ohne separate Nutzerfreigabe.
  - **Binäre Abnahme & Gates:**
    - Alle gewählten Checkboxen `R1.1`–`R8.3` sind `[x]`, `docs.guard` und `architecture.guard` melden 0 Verstöße, `./scripts/pf check`, `./scripts/pf test --tier fast --tier contract --strict`, `./scripts/pf test --suite quality.coverage --strict`, `./scripts/pf test --suite database.postgresql --strict` (CI / PG-Dev-Host) und `./scripts/pf build` sind grün; `origin/main` ist synchron.

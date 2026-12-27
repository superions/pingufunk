# Pingufunk: Produktions-Härtung, PostgreSQL-Effizienz & UX-Feinschliff (Phasen-TODOs)

> **Status: ABGESCHLOSSEN** (2026-12-27 — alle 23 Pakete `P1.1`–`P4.6`
> umgesetzt, lokal inkl. Desktop-Visual-QA verifiziert und auf `origin/main`
> gepusht; Gate G1 freigegeben, Gate G2 `schedule:`-Cron zurückgestellt).
> Nachfolgevertrag nach dem abgeschlossenen Vertrag
> `todo/engineering-and-docs-excellence.md` (`Status: ABGESCHLOSSEN`; alle
> acht Vorgängerverträge unter `todo/` sind abgeschlossen).

Dieses Dokument ist der codeverankerte, phasenweise ausführbare Vertrag aus dem
18-Stunden-PostgreSQL-Referenzbetriebsaudit sowie drei unabhängigen
Voll-Repo-Audits (Architektur, Sicherheit/SRE, Produkt/UI/QA). Insbesondere
**Phase P2** wurde vor Vertragsaufnahme kritisch gegen reale
PostgreSQL-Produktionsmetriken (`1,86 GB`, `609k` `CatalogueItem`-Zeilen) und
die bewusste Generation-Swap-Architektur (`src/catalogue/store-pg.ts`,
`scripts/check-postgresql-schema.mjs`) geprüft, sodass kein bestehender
Lock-Freiheits-, Schema- oder Datenvertrag gebrochen wird.

---

## Gemeinsame Leitlinien, Nutzerentscheidungen und Abnahmepolitik

- **KISS, Datenrealität & bewusste Ausschlüsse:**
  - **Keine experimentellen Architektur-Rewrites:** Kein RSC-/TanStack-Query-Umbau,
    keine Zusammenlegung von `store-sqlite.ts` und `store-pg.ts`, kein
    Multi-Replica-Queue-Umbau, kein spekulatives `SearchProviderId`-Plugin-Framework
    ohne neuen Live-Provider, kein i18n-Framework (Web-UI bleibt einheitlich
    deutsch; externe Newznab-/SAB-Protokoll-Antworten behalten ihre englischen
    Protokolltexte).
  - **Erhaltene Bestands- und Kompatibilitätsverträge:** Alle 24 geschützten
    Container-/Migrationsskripte (`PROTECTED_RUNTIME_SCRIPTS` in
    `scripts/tooling/forbid-legacy-tooling.mjs` inkl. `scripts/database-config.mjs`
    und `scripts/create-prisma-client.mjs`), `src/lib/`-Importbasis für
    client-/layerübergreifende Verträge, `adaptLegacyExpectations` (v1–v7),
    `/api/download`, `fake_nzb_download`, `rundfunkarr.db`-Default sowie das
    eingeführte `#rundfunkarr-height=`-Streamfragment für SRF/HLS bleiben
    unverändert intakt.
  - **Kein naives `IS DISTINCT FROM` gegen `syncGeneration`:** Die lockfreie
    Generation-Swap-Architektur von `PostgresqlCatalogueStore.replaceAll()`
    (`syncGeneration = nextGen`, danach `deleteMany({ where: { syncGeneration: { lt: nextGen } } })`)
    bleibt erhalten. Unveränderte Zeilen dürfen niemals vom `syncGeneration`-Update
    ausgenommen werden; stattdessen werden gezielt die real gemessenen
    `498 MB` Index-Überhang (`3 × Roh-URL-B-Tree` + ungenutzter
    `channel_topic`-Index) beseitigt und über `catalogueUpdatedAt`-Stabilität
    - `fillfactor = 80` PostgreSQL-HOT-Updates ermöglicht.
  - **Kein fragiles Zeilen-Diffing für `ArrEpisode`/`ArrMovie`:** Live-Telemetrie
    belegt `3,6 MB` Gesamtgröße bei `0` Dead Tuples. Statt eines komplexen
    Diff-Upserts genügt ein deterministischer Snapshot-Hash-Skip bei
    unverändertem Arr-Stand; bei Änderungen bleibt der atomare Austausch
    unverändert.
  - **Kein SQLite-Migrations-Churn für 16-kB-Indizes:** `TopicCategory_topic_idx`
    (`TopicCategory` = `96 kB`, geteiltes Modell in SQLite & PostgreSQL) bleibt
    unberührt.
- **Architektur-, Bundle-, LOC-, Matrix- & Doku-Leitplanken:**
  - `scripts/tooling/verify-architecture-boundaries.mjs` (`architecture.guard`),
    Knip 6 (`code.dead-code`), Oxlint (`--deny-warnings` + `oxlint-tsgolint`),
    Prettier `3.10`, TypeScript 7 (`tsgo`),
    `scripts/tooling/verify-docs-contracts.mjs` (`docs.guard`) und
    `scripts/test/verify-matrix-self-check.mjs` (`matrix.self-check`) bleiben
    nach **jedem** einzelnen Paket auf **0 Verstößen**.
  - **~450-LOC-Richtgrenze:** Bestehende grenznahe Dateien
    (`src/app/settings/page.tsx` 446 LOC, `src/app/rulesets/ruleset-editor-dialog.tsx`
    443 LOC, `src/sources/arte/index.ts` 430 LOC, `src/server/enrichment-worker.ts`
    463 LOC) bei Ausbau durch kleine kohäsive Subkomponenten/Helfer sauber
    halten statt sie weiter aufzublähen.
  - **Next.js Server-/Client-Bundle-Grenze:** Keine Node-APIs (`node:fs`,
    `node:crypto`, `node:child_process`, Prisma, `logger.ts`, Server-Secrets)
    transitiv in `"use client"`-Module oder client-importierte Hilfsmodule
    (`src/lib/settings-schema.ts`, `src/lib/env.ts`, `src/lib/system-information.ts`,
    `src/lib/download-path-input.ts`, `src/lib/title-search-terms.ts`).
  - **Kopplung an `docs.guard`, `matrix.self-check` & `ci-detect-scope.mjs`:**
    - Jedes Paket, das `SETTING_DEFINITIONS`, `RUNTIME_ENV_SPEC`,
      `SERVER_SECRET_ENVS` oder API-Routen ändert, aktualisiert im selben
      Commit `.env.example` sowie die betroffenen Referenzdokumente
      (`docs/operations/configuration.md`, `docs/development/api-reference.md`,
      usw.). **Wichtig:** `docs.guard` verbietet in `docs/operations/configuration.md`
      jeden in Backticks gesetzten unbekannten Settings-Key — entfernte
      Alt-Keys dürfen dort nicht mehr in Backticks stehen.
    - `matrix.self-check` verlangt, dass **jede** neue `.test.ts`-Datei
      (Nicht-UI, Nicht-PG) explizit in der zuständigen Pillar-Suite unter
      `test-matrix/domains/*.json` aufgeführt ist und **jede** neue
      Produktions- oder Testdatei unter `src/` von mindestens einer
      `path_rules`-Regel gematcht wird (`.test.tsx` laufen automatisch unter
      `unit-ui` / `happy-dom`).
    - Jedes Paket, das `DB_PATTERNS`-Dateien (`scripts/ci-detect-scope.mjs`)
      oder Dual-Backend-Integrationstests berührt, hält `ci-detect-scope.mjs` /
      `verify-ci-workflows.mjs` synchron und führt
      `./scripts/pf test --suite database.postgresql --strict` (CI / PG-Dev-Host)
      als Gate auf.
  - **Dual-Backend-Parität & genau eine PG-only Prisma-Migration:** Genau **eine**
    neue, append-only, PG-only Prisma-Migration entsteht in `P2.1` (kompakte
    partielle `md5(...)`-URL-Indizes, Entfernen von `CatalogueItem_channel_topic_idx`
    und `fillfactor = 80`). Die 12 gemeinsamen Modelle und die historische
    SQLite-Migrationskette unter `prisma/legacy/sqlite/` bleiben unverändert.
    `src/lib/db-schema.test.ts` bleibt grün.
  - **Secret- & Plattformregeln:** Niemals Verbindungs-URLs, API-Keys,
    Passwörter oder private Infrastruktur-Hostnamen in Logs, Subprozess-Envs,
    Fehlertexten, Screenshots oder das Repository schreiben. Auf diesem Mac
    niemals lokal Docker/Colima installieren oder starten (Nutzerentscheidung
    `2026-11-01`); PostgreSQL- und Container-Gates laufen ausschließlich in
    Forgejo CI oder auf einem ausdrücklich freigegebenen Dev-Host. Temporäre
    Prüfreste (Screenshots, Traces, Logs) nach der Prüfung entfernen (`2026-11-16`).
- **Verifikations-, UI- & Git-Politik:**
  - Direkt auf `main` arbeiten und abgeschlossene, grün verifizierte
    Pakete/Checkpoints direkt auf `origin/main` pushen (Nutzerentscheidung
    `2026-12-05`). Plan- oder TODO-Freigabe ist niemals Freigabe für
    Produktions-Deployments, Live-Grabs, DB-Cutover oder aktivierte Cron-Jobs.
  - Verbindliche Gates je Paket (Auswahl gemäß
    `.agents/skills/pingufunk-test-gates/SKILL.md`): `./scripts/pf check`,
    `./scripts/pf test --tier fast --tier contract --strict`, bei DB-/Store-/
    Worker-/Schema-/Dual-Backend-Änderungen zusätzlich
    `./scripts/pf test --suite database.postgresql --strict` (in CI bzw. auf
    freigegebenem PG-Dev-Host), bei UI-Paketen zusätzlich
    `./scripts/pf test --suite ui.unit --strict`, `./scripts/pf build` und
    Desktop-only Visual QA auf dem tatsächlich ausgelieferten lokalen Bundle
    gemäß `.agents/skills/pingufunk-visual-qa/SKILL.md`.
  - Jede nicht-triviale Codeänderung pflegt knappe englische Inline-Verträge
    gemäß `.agents/skills/pingufunk-inline-doc/SKILL.md`.

---

## Phasen- und Abhängigkeitsübersicht

| Phase  | Fokus & primärer Owner                                              | Pakete                          | Abhängigkeiten (100 % synchron zu den Checkboxen)                                                                                                                                                                                |
| ------ | ------------------------------------------------------------------- | ------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **P1** | Sicherheit, Subprozess-Hygiene, Auth/Proxy, Worker-Lease & Ops      | `P1.1`–`P1.5`                   | `P1.1`, `P1.2`, `P1.3`, `P1.5` sofort parallel startbar; `P1.4` nach `P1.1`                                                                                                                                                      |
| **P2** | PostgreSQL-Indizes (`498 MB`→`~75 MB`), HOT-Sync, Hygiene & Quellen | `P2.1`–`P2.5`                   | `P2.1`, `P2.4`, `P2.5` sofort parallel startbar; `P2.2` nach `P2.1`; `P2.3` nach `P1.5`                                                                                                                                          |
| **P3** | Kritische UI-Fixes, Settings-UX, Produkt-Lücken & Test-Abdeckung    | `P3.1`–`P3.6`                   | `P3.1` sofort startbar; `P3.2` nach `P3.1`; `P3.3` nach `P1.2, P1.3, P3.2`; `P3.4` nach `P1.1, P3.3`; `P3.5` nach `P3.1`–`P3.4`; `P3.6` nach `P2.5`                                                                              |
| **P4** | Dead-Code-Abbau, Deduplizierung, Guard-Feinschliff, CI & Closeout   | `P4.1a`, `P4.1b`, `P4.2`–`P4.6` | `P4.1a` nach `P1.1, P1.2, P2.3, P3.3`; `P4.1b` nach `P4.1a`; `P4.2` nach `P2.3`; `P4.3` nach `P1.2, P2.4, P2.5, P4.1b, P4.2`; `P4.4` nach `P4.1a, P4.2`; `P4.5` nach `P1.5, P2.1, P3.4, P4.4`; `P4.6` nach allen (`P1.1`–`P4.5`) |

### Explizite Entscheidungs- und Freigabegates

1. **Gate G1 (in `P1.1`) — FREIGEGEBEN (Nutzerentscheidung 2026-12-27):**
   Umstellung von `download.ytdlpPath` aus der UI-/DB-Konfiguration auf
   serverseitiges `PINGUFUNK_YTDLP_PATH` (Env-only; Container-Default
   `/app/ytdlp/yt-dlp` bzw. leer = Auto bleibt unverändert; Alt-Backups und
   bestehende DB-Altzeilen werden tolerant ignoriert bzw. einmalig per
   Boot-Warnung protokolliert).
2. **Gate G2 (in `P4.5`) — ZURÜCKGESTELLT (Nutzerentscheidung 2026-12-27):**
   Kein periodischer `schedule:`-Cron-Workflow in `.forgejo/workflows/`.
   `.forgejo/workflows/integration.yml` bleibt rein `workflow_dispatch`-gesteuert
   und `scripts/test/verify-ci-workflows.mjs` verbietet weiterhin unautorisierte
   `schedule:`-Trigger.

---

## Phase P1 — Sicherheit, Prozess-Hygiene & Runtime-Stabilität

- [x] **P1.1 — Serverseitiges `PINGUFUNK_YTDLP_PATH`, Subprozess-Env-Allowlist & FFmpeg/yt-dlp-Argumenthärtung** _(Gate G1 freigegeben 2026-12-27; umgesetzt & lokal verifiziert — PG-Gate & Desktop-Visual-QA folgen am Phasen-/CI-Milestone)_
  - **Abhängigkeit:** keine — sofort startbar.
  - **Zielowner & Dateien/Symbole:**
    - `src/lib/env.ts` (`RUNTIME_ENV_SPEC`, neuer Node-freier Helper `getYtdlpPath()` via `isDownloadPathInput`),
      `src/lib/settings-schema.ts` (`SETTING_DEFINITIONS`),
      `src/lib/settings.ts` (neuer schmaler Read-Only-Helper `readLegacySettingRaw(key: string): Promise<string | null>`, der an `readSettingRaw` delegiert — hält `src/lib/ytdlp-binary.ts` strikt frei von `@/lib/db`-Importen und bewahrt `verify-ci-workflows.mjs:167,255`!),
      `src/lib/ytdlp-binary.ts` (`getConfiguredYtdlpPath`, `ensureYtdlpExists`, `testProxy`, Fehlertext Zeile 28, einmalige Warnung via `readLegacySettingRaw("download.ytdlpPath")`),
      `src/lib/config-backup.ts` (neue geteilte Konstante `LEGACY_IGNORED_SETTING_KEYS` mit `"download.ytdlpPath"` für toleranten Alt-Backup-Import),
      `src/lib/owned-process.ts` (neuer Helper `buildSafeChildEnv()`, Übergabe auch an Windows-`taskkill` Zeile 14),
      `src/transports/hls-downloader.ts` (`downloadVideo` Zeile 136),
      `src/transports/ffmpeg-args.ts` (`buildConvertMp4ToMkvArgs`, `buildMergeVideoAudioArgs`, `buildMuxSubtitlesIntoMkvArgs`),
      `src/transports/ffmpeg.ts` (alle 4 `spawn()`-Aufrufe Zeilen 87, 161, 238, 301),
      `src/server/bounded-process.ts` (Zeilen 12 & 32 inkl. Windows-`taskkill`),
      `src/catalogue/filmliste-parser.ts` (`parseFilmlisteXzStream` Zeile 380),
      `src/sources/youtube/metadata.ts` (Zeile 85),
      `src/app/settings/general-settings-cards.tsx` (schreibbares `download.ytdlpPath`-Feld durch read-only Env-Hinweis ersetzen),
      `scripts/arr-test-instances.mjs` (Zeile 470: bei `youtube === true` beim Container-Start `"-e", "PINGUFUNK_YTDLP_PATH=/qa/youtube-metadata"` übergeben, da das Container-Env nach `docker run` unveränderlich ist!),
      `scripts/youtube-arr-smoke.mjs` (Zeile 164: `"download.ytdlpPath": "/qa/youtube-metadata"` aus dem `/api/settings`-POST entfernen),
      `tests/integration/{hls-progress,source-workers,youtube-catalogue,youtube-mapping}-runtime.test.ts` (von DB-Setting `download.ytdlpPath` auf `PINGUFUNK_YTDLP_PATH` migrieren),
      `.env.example`, `docs/operations/configuration.md`, `docs/operations/deployment.md`, `docs/operations/troubleshooting.md`.
  - **Umsetzung:**
    1. `download.ytdlpPath` aus `SETTING_DEFINITIONS` entfernen und als rein
       serverseitige Env-Variable `PINGUFUNK_YTDLP_PATH` in `RUNTIME_ENV_SPEC`
       und `getYtdlpPath()` (`src/lib/env.ts`, Pfad-Validierung via
       Node-freiem `isDownloadPathInput`) verankern. In `config-backup.ts`
       `LEGACY_IGNORED_SETTING_KEYS` einführen, sodass beim Import älterer
       `pingufunk_config_v1`-Backups ein Schlüssel `download.ytdlpPath` sauber
       ignoriert (nicht als unbekannter Fehler abgelehnt) und im Diff vermerkt
       wird. In `src/lib/settings.ts` `readLegacySettingRaw(key: string)`
       bereitstellen, damit `src/lib/ytdlp-binary.ts` eine bestehende DB-Altzeile
       `download.ytdlpPath` ohne `@/lib/db`-Import ignorieren und einmalig pro
       Prozessstart als `logger.warn` melden kann; Fehlertext in
       `ytdlp-binary.ts:28` auf `PINGUFUNK_YTDLP_PATH` aktualisieren.
    2. In `src/lib/owned-process.ts` eine zentrale Allowlist `buildSafeChildEnv()`
       einführen (`PATH`, `HOME`, `TMPDIR`, `TEMP`, `TMP`, `LANG`, `LC_ALL`,
       `LC_CTYPE`, `TZ`, `SSL_CERT_FILE`, `SSL_CERT_DIR`, `NODE_EXTRA_CA_CERTS`,
       unter Windows zusätzlich `SYSTEMROOT`, `COMSPEC`, `PATHEXT`; sowie
       ausschließlich im synthetischen Container-QA-Harness die beiden
       nicht-geheimen Marker `PINGUFUNK_ARR_QA_YOUTUBE` und
       `PINGUFUNK_MEDIA_QA_OWNER`, strikt wenn `PINGUFUNK_ARR_QA_YOUTUBE === "1"`
       und `/^\d+-\d+$/.test(process.env.PINGUFUNK_MEDIA_QA_OWNER ?? "")`,
       analog `src/lib/ip-safety.ts:123` für `scripts/youtube-arr-tool.mjs:5-8`!)
       und an **alle 12** `spawn()`-Aufrufe in `src/` übergeben
       (`ytdlp-binary.ts:135,194`, `hls-downloader.ts:136`,
       `ffmpeg.ts:87,161,238,301`, `bounded-process.ts:12,32`,
       `owned-process.ts:14`, `filmliste-parser.ts:380`,
       `youtube/metadata.ts:85`), sodass `DATABASE_URL` und alle 13
       Server-Secrets niemals an Kindprozesse vererbt werden.
    3. In `src/transports/ffmpeg-args.ts` `"-protocol_whitelist", "file"` als
       Per-Input-Option vor **jedem** `"-i"`-Argument platzieren (in
       `buildConvertMp4ToMkvArgs`, `buildMergeVideoAudioArgs` und
       `buildMuxSubtitlesIntoMkvArgs`, inkl. `secondaryAudio` und
       Untertitel-Inputs).
    4. In `src/transports/hls-downloader.ts` (`downloadVideo`) und
       `src/lib/ytdlp-binary.ts` (`testProxy`) den Options-Terminator `"--"`
       unmittelbar vor die Ziel-URL setzen.
    5. `general-settings-cards.tsx`, `scripts/arr-test-instances.mjs`,
       `scripts/youtube-arr-smoke.mjs`, die 4 Integrationstests, `.env.example`
       und die 3 Betriebs-Docs im selben Commit synchronisieren (keinen
       entfernten Key mehr in Backticks in `docs/operations/configuration.md`,
       damit `docs.guard` grün bleibt!).
  - **Erhaltener Vertrag & Ausschlüsse:** Im Container bleibt `/app/ytdlp/yt-dlp`
    der automatische Standardpfad; Bare-Metal-Auto-Download bei leerem
    `PINGUFUNK_YTDLP_PATH` und `PINGUFUNK_WRITES_ENABLED=1` bleibt unverändert.
    Keine Änderungen an `entrypoint.sh` oder `Dockerfile`-Symlinks.
  - **Binäre Abnahme & Gates:**
    - Kausale Tests in `src/lib/ytdlp.test.ts`, `src/transports/ffmpeg.test.ts`,
      `src/transports/hls.test.ts`, `src/lib/config-backup.test.ts`,
      `src/lib/env.test.ts` und den 4 migrierten Integrationstests:
      (a) `POST /api/settings` lehnt `download.ytdlpPath` fail-closed ab (`400`),
      während ein bestehender DB-Alt-Eintrag `GET /api/settings` nicht bricht
      und einmalig eine Warnung loggt,
      (b) `DATABASE_URL` und `PINGUFUNK_API_KEY` fehlen nachweislich im `env`
      von `buildSafeChildEnv()` und gespawnten Prozessen (während der
      streng validierte QA-Harness-Marker für `youtube-arr-tool.mjs` durchkommt),
      (c) vor jedem `"-i"` in `buildConvertMp4ToMkvArgs`,
      `buildMergeVideoAudioArgs` und `buildMuxSubtitlesIntoMkvArgs` steht
      `"-protocol_whitelist", "file"`,
      (d) `yt-dlp`-Aufrufe platzieren `"--"` direkt vor der URL,
      (e) Alt-Backups mit `download.ytdlpPath` importieren fehlerfrei ohne den
      Wert zu übernehmen (während echte unbekannte Schlüssel weiter scheitern).
    - Gates: `./scripts/pf check` (inkl. `docs.guard` & `ci.workflows`),
      `./scripts/pf test --tier fast --tier contract --strict`,
      `./scripts/pf test --suite ui.unit --strict`,
      `./scripts/pf test --suite database.postgresql --strict` (CI / PG-Dev-Host),
      `./scripts/pf build`, Desktop-only Visual QA auf `/settings` (`pingufunk-visual-qa`).

- [x] **P1.2 — SSRF-Härtung (`mp4-audio-language`, `subtitles`, HLS), Cloud-Metadata-Schutz in `test-connection` & Anonymous-API-Warnung** _(umgesetzt & lokal verifiziert — PG-Gate & Desktop-Visual-QA folgen am Phasen-/CI-Milestone)_
  - **Abhängigkeit:** keine — parallel zu `P1.1` startbar.
  - **Zielowner & Dateien/Symbole:**
    - `src/lib/ip-safety.ts` (aus bestehendem `assertSafePublicDownloadTarget` einen wiederverwendbaren DNS-Helfer `assertPublicHostnameResolves()` sowie `isLinkLocalMetadataIp()` extrahieren),
      `src/lib/mp4-audio-language.ts` (`isProbeableMp4`, `probeMp4MediaFacts` inkl. `redirect: "error"` an Zeile 214),
      `src/lib/hls-manifest.ts` (`resolveSafeHlsUrl` an Zeile 131: `!isPrivateOrLoopbackHostname` prüfen),
      `src/sources/ard/hls.ts` (Zeile 254), `src/sources/arte/hls.ts` (Zeile 372), `src/sources/zdf/hls.ts` (Zeile 261) (`redirect: "error"` + DNS-SSRF-Prüfung),
      `src/server/subtitles.ts` (`isSafeSubtitleUrl` + DNS-Prüfung vor Download-Fetch),
      `src/app/api/settings/route.ts` (Audit-Log/`recordActivity` bei Änderung von `integration.{sonarr,radarr}.url`),
      `src/app/api/settings/test-connection/route.ts` (`testArrTarget`: Link-Local-Cloud-Metadata `169.254.0.0/16` / `fe80::/10` per IP- & DNS-Check fail-closed blockieren) + `src/app/api/settings/test-connection/route.test.ts`,
      `src/instrumentation.ts` (einmalige Boot-Warnung, wenn `PINGUFUNK_UI_PASSWORD` gesetzt ist, `PINGUFUNK_API_KEY` aber fehlt),
      `src/app/settings/api-keys-card.tsx` (`ApiKeysCards`: deutlicher Warnhinweis bei aktivem UI-Passwort ohne `PINGUFUNK_API_KEY`) + `src/app/settings/api-keys-card.test.tsx` (neu),
      betroffene Offline-Tests (die synthetische Hosts wie `cdn.arte.example` ohne DNS-Stub fetchen: `setHostLookupImplementationForTests` sauber setzen),
      `SECURITY.md`, `docs/operations/reverse-proxy.md`.
  - **Umsetzung:**
    1. Aus `assertSafePublicDownloadTarget()` in `src/lib/ip-safety.ts` den
       wiederverwendbaren DNS-Prüfhelfer `assertPublicHostnameResolves()`
       (inkl. `isLoopbackTestHttpUrl`, `isMediaQaContainerHarness` und
       `setHostLookupImplementationForTests`) sowie einen schmalen
       `assertNotLinkLocalMetadataTarget()`-Check (`169.254.0.0/16`,
       `fe80::/10`) extrahieren.
    2. `isProbeableMp4()` (`src/lib/mp4-audio-language.ts`): ARTE-Pfad-Erkennung
       (`isArteProgressiveMp4Path`) explizit an `!isPrivateOrLoopbackHostname(url.hostname)`
       und bekannte öffentliche ARTE-CDN-Domains (oder strikte DNS-Prüfung)
       binden; in `probeMp4MediaFacts()` (Zeile 214) `redirect: "error"` +
       `assertPublicHostnameResolves()` ergänzen.
    3. In `src/lib/hls-manifest.ts` (`resolveSafeHlsUrl`, Zeile 131)
       private/loopback Hostnamen fail-closed abweisen (kein `"use client"`-Import
       vorhanden, `architecture.guard` bleibt sauber); in
       `src/sources/{ard,arte,zdf}/hls.ts` und `src/server/subtitles.ts`
       `redirect: "error"` und `assertPublicHostnameResolves()` vor dem Fetch
       erzwingen. Betroffene Offline-Tests (`sources-enrichment-runtime.test.ts`,
       `ard-cdn-evidence.test.ts`, usw.) sauber über
       `setHostLookupImplementationForTests` für synthetische öffentliche Hosts
       stubben.
    4. In `src/app/api/settings/test-connection/route.ts` (`testArrTarget`)
       Link-Local-Cloud-Metadata-Ziele (`169.254.0.0/16`, `fe80::/10`, inkl.
       DNS-Auflösung) fail-closed abweisen, während RFC-1918-LAN-IPs und
       Loopback für Homelab-Sonarr/Radarr weiter erlaubt bleiben. Bei Änderung
       von `integration.{sonarr,radarr}.url` in `src/app/api/settings/route.ts`
       ein strukturiertes Audit-Event (`logger.info` + `recordActivity`)
       protokollieren. In `src/instrumentation.ts` (einmalig beim Boot) und in
       `ApiKeysCards` (`src/app/settings/api-keys-card.tsx`) klar warnen, sobald
       `PINGUFUNK_UI_PASSWORD` aktiv ist, `PINGUFUNK_API_KEY` aber fehlt.
    5. `SECURITY.md` und `docs/operations/reverse-proxy.md` entsprechend
       aktualisieren.
  - **Erhaltener Vertrag & Ausschlüsse:** Lokale/LAN-IPs (RFC 1918, Loopback,
    Docker-Service-Namen) für konfigurierte Sonarr-/Radarr-Instanzen bleiben
    ausdrücklich erlaubt; lokale Test-HTTP-Server (`isLoopbackTestHttpUrl`)
    bleiben grün.
  - **Binäre Abnahme & Gates:**
    - Kausale Negativtests:
      (a) `isProbeableMp4("https://127.0.0.1/123456-000-A_foo.mp4")` und
      `https://10.0.0.5/123456-000-A_foo.mp4` liefern `false`,
      (b) `resolveSafeHlsUrl` lehnt `https://127.0.0.1/seg.m3u8` und
      `https://169.254.169.254/a.m3u8` ab,
      (c) gemockte DNS-Antwort `169.254.169.254` / `127.0.0.1` bricht
      Untertitel-, HLS- und MP4-Probe-Fetches fail-closed ab,
      (d) `test-connection/route.test.ts` weist nach, dass `testArrTarget`
      `http://169.254.169.254` blockiert, `http://192.168.1.10:8989` aber
      weiter zulässt,
      (e) `ApiKeysCards` rendert den Warnhinweis genau dann, wenn
      `uiAuthStatus === "present"` und `pingufunkApiKeyStatus === "missing"`.
    - Gates: `./scripts/pf check`,
      `./scripts/pf test --tier fast --tier contract --strict`,
      `./scripts/pf test --suite ui.unit --strict`,
      `./scripts/pf test --suite database.postgresql --strict` (CI / PG-Dev-Host),
      `./scripts/pf build`, Desktop-only Visual QA auf `/settings`.

- [x] **P1.3 — Reverse-Proxy-Origin, CSRF/HTTPS-Hop-Parität & Per-Client-Login-Backoff** _(umgesetzt & lokal verifiziert)_
  - **Abhängigkeit:** keine — parallel zu `P1.1`/`P1.2` startbar.
  - **Zielowner & Dateien/Symbole:**
    - `src/lib/ui-auth.ts` (`isHttpsRequest`, `checkLoginRateLimit`, `recordLoginFailure`, `clearLoginFailures`, neuer Helper `resolveRequestPublicOrigin()`),
      `src/lib/csrf-guard.ts` (`buildAllowedOrigins`: Hop-Auswahl auf **rechten / unmittelbar vorgelagerten** Proxy-Hop vereinheitlichen),
      `src/proxy.ts` (`proxy` Redirect-Zielbildung für `/login` und nach Login),
      `src/app/api/auth/login/route.ts`,
      `src/lib/ui-auth.test.ts` (Zeilen 130–141 auf progressives Per-Client-Backoff sowie Zeilen 170–175 vom alten globalen Lockout umstellen; Zeilen 193–200 Rightmost-Hop erhalten),
      `src/lib/csrf-guard.test.ts`,
      `src/proxy.test.ts` (neu — zwingend in `test-matrix/domains/matching-protocol.json` unter `protocol.unit` registrieren!),
      `test-matrix/domains/matching-protocol.json`.
  - **Umsetzung:**
    1. Forwarded-Header-Auswertung zwischen `src/lib/ui-auth.ts` und
       `src/lib/csrf-guard.ts` strikt auf den **rechten (rightmost)** Hop von
       `X-Forwarded-Proto` und `X-Forwarded-Host` vereinheitlichen (resistent
       gegen linksseitig eingeschleuste Client-Header, 100 % konsistent mit
       `ui-auth.ts:132` und `ui-auth.test.ts:193-200`), wobei eine explizite
       `PINGUFUNK_PUBLIC_URL` immer höchste Autorität hat.
    2. In `src/proxy.ts` Weiterleitungen (`NextResponse.redirect`) auf
       `/login?next=...` und von `/login` auf `nextPath` gegen
       `resolveRequestPublicOrigin(request)` konstruieren (Priorität:
       `PINGUFUNK_PUBLIC_URL` → validierter rightmost `X-Forwarded-Proto` +
       rightmost `X-Forwarded-Host` / `Host` → `request.nextUrl.origin`),
       damit Next.js hinter Reverse-Proxies niemals auf `http://0.0.0.0:6767/login`
       oder `http://127.0.0.1:6767/login` umleitet.
    3. Globalen 30-Fehler-Total-Lockout (`LOGIN_GLOBAL_MAX_FAILURES = 30`) in
       `src/lib/ui-auth.ts` durch ein gebundenes **Per-Client-Rate-Limit mit
       progressivem Backoff** ablösen (z. B. ab Fehlversuch 5 ansteigende
       Sperrzeit, hartes 15-Minuten-Limit bei 10 Fehlversuchen je Client-Key,
       gebundene Map `LOGIN_RATE_MAX_KEYS = 1024`), sodass 35 fremde
       Fehlversuche von Client A den Administrator von Client B nicht mehr
       aussperren können.
    4. Neues `src/proxy.test.ts` in `test-matrix/domains/matching-protocol.json`
       (`protocol.unit` + `path_rules`) registrieren, damit `matrix.self-check`
       grün bleibt.
  - **Erhaltener Vertrag & Ausschlüsse:** Kein DB-Session-Store; stateless
    HMAC-SHA256-Cookie bleibt unverändert. Arr-Endpoints (`/api/newznab*`,
    `/api`, `/api/download`, `/api/health`) bleiben von `src/proxy.ts`
    ausgenommen. Keine Änderung an `PINGUFUNK_PUBLIC_URL`-Parsing für
    Newznab-Links.
  - **Binäre Abnahme & Gates:**
    - Kausale Tests in `src/lib/ui-auth.test.ts`, `src/lib/csrf-guard.test.ts`
      und `src/proxy.test.ts`:
      (a) `X-Forwarded-Proto: http, https` wird in `ui-auth` und `csrf-guard`
      identisch als `https` gewertet; `X-Forwarded-Proto: https, http` als
      `http` (außer `PINGUFUNK_PUBLIC_URL` erzwingt `https`),
      (b) `proxy.ts` leitet bei `Host: pingufunk.example` +
      `X-Forwarded-Proto: https` bzw. gesetzter `PINGUFUNK_PUBLIC_URL` auf die
      externe HTTPS-URL statt auf `0.0.0.0:6767` weiter,
      (c) 35 Fehlversuche von Client A blockieren Client A mit `429` +
      `Retry-After`, während Client B sich erfolgreich anmelden kann.
    - Gates: `./scripts/pf check` (inkl. `matrix.self-check`),
      `./scripts/pf test --tier fast --tier contract --strict`,
      `./scripts/pf build`.

- [x] **P1.4 — Worker-Lease-Entkopplung bei Progress-Writes, HLS-Progress-Throttling & Batched History-Retention** _(umgesetzt & lokal verifiziert — PG-Gate folgt am CI-Milestone)_
  - **Abhängigkeit:** `P1.1` (teilt `src/transports/hls-downloader.ts` & `src/transports/hls.test.ts`).
  - **Zielowner & Dateien/Symbole:**
    - `src/server/worker-lease.ts` (`WorkerLease.mutate`, neue Methode `WorkerLease.writeProgress()`),
      `src/server/worker/job-runner.ts` (`onProgress`-Callback Zeilen 184–206),
      `src/transports/hls-downloader.ts` (`downloadVideo`, `enqueueProgressLine`, `--socket-timeout 30`, Wall-Clock-Obergrenze),
      `src/server/history-retention.ts` (`pruneDownloadHistory`: gebundene DB-Löschbatches),
      `tests/integration/worker-lease-runtime.test.ts` (Erweiterung um kausale Progress-Write- vs. Ownership-Loss-Tests),
      `src/transports/hls.test.ts`.
  - **Umsetzung:**
    1. `WorkerLease` (`src/server/worker-lease.ts`): Dedizierte Methode
       `writeProgress(operation)` einführen, die das aktive Ownership prüft
       und bei `WorkerOwnershipError` / `WriteGateError` weiterhin sofort
       `this.lose()` auslöst, bei einem **transienten DB-/Pool-Timeout** während
       eines reinen Fortschritts-Updates jedoch **nicht** `this.lose()` auslöst
       und laufende Transfers schützt. Alle Zustandsübergänge
       (`queued → downloading → converting → completed/failed`) bleiben
       unverändert auf dem strikten `lease.mutate()`-Pfad!
    2. `src/transports/hls-downloader.ts`: Progress-Auslieferung drosseln
       (Update nur bei `>= 1%`-Fortschritt ODER `>= 1000 ms` Abstand ODER `100%`)
       und das ungebundene Promise-Chaining (`progressUpdates = progressUpdates.then(...)`)
       durch ein „Latest-Wins“-Single-Flight-Gate ersetzen, sodass langsame
       DB-Antworten keinen Backlog aufstauen. Zusätzlich `--socket-timeout 30`
       an `yt-dlp` übergeben und eine harte Wall-Clock-Obergrenze (4 Stunden
       pro Stream-Hälfte, klar dokumentiert) zusätzlich zum 10-Minuten-Stall-Timer
       ergänzen.
    3. `src/server/history-retention.ts`: `pruneDownloadHistory()` (bereits
       rein DB-seitig ohne Dateisystem-Löschung) aus einer einzelnen
       unbegrenzten 5-Sekunden-`lease.mutate()`-Transaktion lösen und in
       kleine, gebundene Löschbatches (z. B. max. 200 Zeilen je kurzer
       `lease.mutate()`-Einheit) aufteilen, sodass große Retention-Läufe das
       5-s-Transaktionslimit nicht sprengen und den Lease nicht abwerfen.
  - **Erhaltener Vertrag & Ausschlüsse:** Strenges CAS-Fencing für Claim,
    Statuswechsel, Completion, Failure und Recovery bleibt zu 100 % unverändert;
    kein Multi-Replica-Umbau.
  - **Binäre Abnahme & Gates:**
    - Kausale Tests in `tests/integration/worker-lease-runtime.test.ts` und
      `src/transports/hls.test.ts`:
      (a) Ein simulierter DB-Timeout in `writeProgress` lässt
      `lease.ownershipLost === false` und der Transfer läuft weiter; ein echter
      `WorkerOwnershipError` (verlorener CAS) setzt weiterhin sofort
      `lease.ownershipLost === true` und bricht ab,
      (b) 500 schnelle `yt-dlp`-Progress-Zeilen innerhalb von 200 ms lösen
      höchstens wenige gebündelte Progress-Callbacks aus (kein Backlog),
      (c) `hls-downloader.ts` übergibt `--socket-timeout 30` an `yt-dlp`,
      (d) `pruneDownloadHistory` löscht > 250 fällige DB-Einträge sauber in
      Batches ohne Lease-Verlust.
    - Gates: `./scripts/pf check`,
      `./scripts/pf test --tier fast --tier contract --strict`,
      `./scripts/pf test --suite database.postgresql --strict` (CI / PG-Dev-Host).

- [x] **P1.5 — Container-TLS (`auto-migrate`), `stop_grace_period`, `stopInventorySync`-Drain & Alpine-Pinning** _(umgesetzt & lokal verifiziert — PG-/Container-Gate folgt am CI-Milestone)_
  - **Abhängigkeit:** keine — parallel zu `P1.1`–`P1.3` startbar.
  - **Zielowner & Dateien/Symbole:**
    - `scripts/database-config.mjs` (reinen Node-Helfer `buildPostgresqlAdapterConfig` hierher verlagern, ohne `@prisma/adapter-*` oder generierte Clients zu ziehen),
      `scripts/create-prisma-client.mjs` (`buildPostgresqlAdapterConfig` aus `./database-config.mjs` re-exportieren für 100 % Rückwärtskompatibilität),
      `scripts/database-auto-migrate.mjs` (`autoMigratePostgresql` übernimmt `connectionString` — trägt `sslmode` + `uselibpqcompat=true` — sowie `connectionTimeoutMillis` und optionales `options` aus `buildPostgresqlAdapterConfig`, **lässt `query_timeout` und Pool-only-Felder ausdrücklich weg**, damit große DDL-Migrationen wie `P2.1` nicht nach 30 s abbrechen!),
      `docker-compose.yml` (`stop_grace_period: 20s`),
      `src/inventory/sync.ts` (`stopInventorySync` als `async`-Drain mit gebundenem 3-s-Timeout auf `state().inFlight` — `src/instrumentation.ts:46` nutzt bereits `await startedStops[i]()`),
      `src/inventory/arr-resilience.test.ts` (kausaler Drain-Test für `stopInventorySync`),
      `Dockerfile` (abgestimmte Alpine-Version zwischen `node:26-alpine*` und `media-tools`-Stage via `ARG ALPINE_VERSION`),
      `tests/integration/auto-migrate.test.ts`,
      `docs/operations/deployment.md`.
  - **Umsetzung:**
    1. `buildPostgresqlAdapterConfig` aus `scripts/create-prisma-client.mjs`
       (reines URL-/TLS-Parsing; TLS-Parameter `sslmode` + `uselibpqcompat=true`
       werden direkt in `poolConfig.connectionString` kodiert) nach
       `scripts/database-config.mjs` verschieben und aus
       `scripts/create-prisma-client.mjs` re-exportieren. In
       `scripts/database-auto-migrate.mjs` (`autoMigratePostgresql`) die
       Verbindung daraus aufbauen und **explizit nur**
       `{ connectionString: poolConfig.connectionString, connectionTimeoutMillis: poolConfig.connectionTimeoutMillis, ...(poolConfig.options ? { options: poolConfig.options } : {}) }`
       an `new Client(...)` übergeben (ohne `query_timeout: 30_000` und ohne
       Pool-only-Optionen `max`/`idleTimeoutMillis`/`allowExitOnIdle`!).
    2. In `docker-compose.yml` `stop_grace_period: 20s` setzen (passend zum
       15-s-SIGTERM-Drain-Fenster aus `entrypoint.sh` und
       `scripts/ci-fast-container-smoke.sh`).
    3. In `src/inventory/sync.ts` `stopInventorySync()` analog zu
       `stopCatalogueSync()` `async` machen und gebunden (max. 3 s) auf ein
       laufendes `state().inFlight` warten.
    4. Im `Dockerfile` die Alpine-Minor-Version zwischen `deps`/`runner`
       (`node:26-alpine${ALPINE_VERSION}`) und `media-tools`
       (`alpine:${ALPINE_VERSION}`) über ein gemeinsames `ARG ALPINE_VERSION`
       synchronisieren (zum Umsetzungszeitpunkt gegen das real verfügbare
       `node:26-alpine3.XX`-Image verifiziert), damit das selbst gebaute
       `ffmpeg.apk` gegen dieselbe musl/OpenSSL-ABI gelinkt wird.
    5. Secret-File-Berechtigungshinweise (`0400`/`0440` lesbar für `PUID:PGID`)
       in `docs/operations/deployment.md` präzisieren.
  - **Erhaltener Vertrag & Ausschlüsse:** Kein lokaler Docker-Build auf macOS
    (`2026-11-01`); Container-Smoke läuft in Forgejo CI bzw. auf freigegebenem
    Dev-Host. Alle 24 Pfade in `PROTECTED_RUNTIME_SCRIPTS` bleiben unverändert.
  - **Binäre Abnahme & Gates:**
    - Kausale Tests: (a) `tests/integration/auto-migrate.test.ts` weist nach,
      dass `autoMigratePostgresql` die aufbereitete `connectionString` (inkl.
      `uselibpqcompat=true` bei `sslmode=require`) aus
      `buildPostgresqlAdapterConfig()` übernimmt und **kein** 30-s-`query_timeout`
      setzt,
      (b) `src/inventory/arr-resilience.test.ts` weist nach, dass
      `stopInventorySync()` auf einen laufenden `syncArrInventory()`-Lauf
      gebunden wartet und beim Timeout sauber auflöst,
      (c) `tooling.guard` und `docs.guard` grün.
    - Gates: `./scripts/pf check`,
      `./scripts/pf test --tier fast --tier contract --strict`,
      `./scripts/pf test --suite database.postgresql --strict` (CI / PG-Dev-Host).

---

## Phase P2 — PostgreSQL-Speicher-Effizienz, Cache-Hygiene & Quellen-Feinschliff

- [x] **P2.1 — Kompakte partielle `md5(...)`-URL-Indizes, Entfernen von `CatalogueItem_channel_topic_idx` & `fillfactor = 80` (PG-only Migration)** _(umgesetzt & lokal verifiziert — PG-EXPLAIN-/Schema-Gate folgt im CI-Milestone)_
  - **Abhängigkeit:** keine — sofort startbar (Grundlage für `P2.2`).
  - **Zielowner & Dateien/Symbole:**
    - `prisma/schema.prisma` (`CatalogueItem`: Entfernen von `@@index([channel, topic])`, `@@index([urlVideoHd])`, `@@index([urlVideo])`, `@@index([urlVideoLow])`),
      neue append-only PG-only Migration `prisma/migrations/<timestamp>_catalogue_compact_url_indexes/migration.sql`,
      `generated/postgresql/*` (via `node scripts/generate-database-clients.mjs` — niemals von Hand editieren!),
      `scripts/check-postgresql-schema.mjs` (`validatePostgresqlStructure`, `declaredExpressionIndexes`),
      `src/catalogue/store-pg.ts` (`findDownloadMetadataByVideoUrl`),
      `tests/integration/postgresql-schema-catalog.test.ts`,
      `tests/integration/catalogue-runtime.test.ts`,
      `docs/operations/database.md`.
  - **Umsetzung:**
    1. Neue append-only PG-only Migration anlegen:
       - `DROP INDEX IF EXISTS "CatalogueItem_urlVideoHd_idx";`
       - `DROP INDEX IF EXISTS "CatalogueItem_urlVideo_idx";`
       - `DROP INDEX IF EXISTS "CatalogueItem_urlVideoLow_idx";`
       - `DROP INDEX IF EXISTS "CatalogueItem_channel_topic_idx";` (`0` Scans
         live, `0` Abfragen in `store-pg.ts`).
       - Drei kompakte partielle `md5(...)`-Expression-B-Tree-Indizes anlegen:
         `CREATE INDEX "CatalogueItem_urlVideoHd_md5_idx" ON "CatalogueItem" USING btree (md5("urlVideoHd")) WHERE "urlVideoHd" <> '';`
         (analog für `"urlVideo"` und `"urlVideoLow"` — spart gegenüber den
         `475 MB` Roh-URL-B-Trees ca. `400 MB`, vermeidet Hash-Overflow-Ketten
         auf Leerstrings und bleibt `pg_upgrade`-stabil).
       - `ALTER TABLE "CatalogueItem" SET (fillfactor = 80);` für HOT-Updates
         in `P2.2`.
    2. `prisma/schema.prisma` synchronisieren (die 4 abgelösten `@@index`-Einträge
       auf `CatalogueItem` entfernen) und Client + DMMF-Snapshot über
       `node scripts/generate-database-clients.mjs` neu generieren.
    3. `scripts/check-postgresql-schema.mjs`: `validatePostgresqlStructure()` so
       erweitern, dass `declaredExpressionIndexes` eine optionale explizite
       `partialPredicate`-Prüfung (via `pg_get_expr(i.indpred, i.indrelid)`)
       unterstützt, während **jeder** nicht deklarierte partielle Index sowie
       jeder ungültige/nicht bereite Index (`NOT i.indisvalid OR NOT i.indisready`)
       weiterhin strikt fail-closed zu `"PostgreSQL index drift"` führt. Alle
       4 deklarierten Expression-Indizes (`CatalogueItem_fts_idx` + die 3
       `*_md5_idx`) dort verankern.
    4. In `src/catalogue/store-pg.ts` `findDownloadMetadataByVideoUrl()` um
       `if (!bare) return null;` ergänzen und die Query exakt auf die
       partiellen `md5`-Indizes + Kollisionsverifikation umstellen:
       ```sql
       WHERE ("urlVideoHd" <> '' AND md5("urlVideoHd") = md5(${bare}) AND "urlVideoHd" = ${bare})
          OR ("urlVideo" <> '' AND md5("urlVideo") = md5(${bare}) AND "urlVideo" = ${bare})
          OR ("urlVideoLow" <> '' AND md5("urlVideoLow") = md5(${bare}) AND "urlVideoLow" = ${bare})
       ```
    5. `tests/integration/postgresql-schema-catalog.test.ts` und
       `tests/integration/catalogue-runtime.test.ts` aktualisieren (inkl.
       `EXPLAIN (FORMAT JSON)` auf dem 25k-Dataset — nicht auf der kleinen
       244-Zeilen-Fixture, da der Planner kleine Tabellen sonst per Seq-Scan
       liest — sowie Negativtest für fehlenden/manipulierten Expression-Index).
       In `docs/operations/database.md` vermerken, dass `fillfactor = 80` für
       neu geschriebene Seiten gilt und Bestandsseiten über normalen Sync-/
       Vacuum-Umschlag nachziehen.
  - **Erhaltener Vertrag & Ausschlüsse:** Historische SQLite-SQL unter
    `prisma/legacy/sqlite/` bleibt zu 100 % unberührt; `src/lib/db-schema.test.ts`
    bleibt grün. Bestehende PG-Migration `20261226180000_catalogue_video_url_indexes`
    wird niemals editiert (strikt append-only!). Kein `USING hash`.
  - **Binäre Abnahme & Gates:**
    - Kausale PG-Tests: (a) Frische Migration + Upgrade-Migration ab vorherigem
      Stand laufen fehlerfrei durch `autoMigratePostgresql` und
      `checkPostgresqlSchema()`,
      (b) `findDownloadMetadataByVideoUrl` findet HD-, SD- und Low-URLs exakt
      und gibt bei `""` / `"#frag"` sofort `null` zurück,
      (c) `EXPLAIN (FORMAT JSON)` auf dem 25k-Katalog bestätigt Index-/Bitmap-Index-Scan
      über `*_md5_idx` ohne `Seq Scan`,
      (d) ein gedroppter oder umdefinierter `*_md5_idx` lässt
      `validatePostgresqlStructure()` fail-closed fehlschlagen.
    - Gates: `./scripts/pf check`,
      `./scripts/pf test --tier fast --tier contract --strict`,
      `./scripts/pf test --suite database.postgresql --strict` (CI / PG-Dev-Host).

- [x] **P2.2 — HOT-kompatibler PostgreSQL-Voll-Sync (`catalogueUpdatedAt`-Stabilität) & `ANALYZE`** _(umgesetzt & lokal verifiziert — PG-HOT-Stats-Gate folgt im CI-Milestone)_
  - **Abhängigkeit:** `P2.1` (`fillfactor = 80` und entfernte Roh-URL-/Channel-Topic-Indizes).
  - **Zielowner & Dateien/Symbole:**
    - `src/catalogue/store-pg.ts` (`upsertBatch`, `PostgresqlCatalogueStore.replaceAll`),
      `tests/integration/catalogue-runtime.test.ts`.
  - **Umsetzung:**
    1. In `upsertBatch()` (`src/catalogue/store-pg.ts`) die bewährte
       Generation-Swap-Mechanik (`"syncGeneration" = EXCLUDED."syncGeneration"`
       - nachgelagertes `deleteMany({ where: { syncGeneration: { lt: nextGen } } })`)
         vollständig erhalten — **kein** `TRUNCATE`, **keine** Zusatz-Tabelle,
         **keine** globale Langzeit-Transaktion.
    2. Für `"catalogueUpdatedAt"` im `ON CONFLICT ("id") DO UPDATE SET` eine
       explizite Inhalts-Änderungsprüfung einsetzen: Nur wenn sich mindestens
       eine Inhaltsspalte (`channel`, `topic`, `title`, `description`,
       `duration`, `size`, `broadcastAt`, `urlWebsite`, `urlVideo`,
       `urlVideoHd`, `urlVideoLow`, `urlSubtitle`, `isNew`) via
       `IS DISTINCT FROM` ändert, wird `"catalogueUpdatedAt" = EXCLUDED."catalogueUpdatedAt"`
       aktualisiert; bei inhaltlich unveränderten Zeilen bleibt der bestehende
       `"CatalogueItem"."catalogueUpdatedAt"`-Wert erhalten. Dadurch ändert
       sich bei ~97 % der Zeilen im täglichen Voll-Sync **keine einzige
       indizierte Spalte** mehr (nur unindiziertes `syncGeneration`), sodass
       PostgreSQL mit `fillfactor = 80` (aus `P2.1`) HOT-Updates ohne
       GIN-/B-Tree-Index-Churn ausführt — und `recent({ sortBy: "catalogueUpdatedAt" })`
       wird semantisch aussagekräftiger. (`applyDiff()` nutzt dasselbe
       `upsertBatch()` und aktualisiert `catalogueUpdatedAt` weiterhin bei
       jedem neuen oder inhaltlich geänderten Diff-Eintrag.)
    3. Am Ende von `PostgresqlCatalogueStore.replaceAll()` einmalig
       `ANALYZE "CatalogueItem"` ausführen (fehlerisoliert mit `logger.warn`,
       sodass der abgeschlossene Sync niemals zurückgerollt wird).
    4. `tests/integration/catalogue-runtime.test.ts` um explizite
       PG-Regressionstests ergänzen; vor dem Auslesen von
       `pg_stat_user_tables.n_tup_hot_upd` deterministisch
       `SELECT pg_stat_force_next_flush()` und `SELECT pg_stat_clear_snapshot()`
       ausführen, damit der Test in PG 18 niemals durch verzögertes Stats-Flushing
       flakt.
  - **Erhaltener Vertrag & Ausschlüsse:** Kein Index auf `syncGeneration`
    (würde HOT-Updates verhindern!). Abgebrochene Teil-Syncs hinterlassen
    weiterhin 0 verwaiste Zeilen (`nextGen = max(...) + 1`).
    `SqliteCatalogueStore.replaceAll()` (atomarer Temp-File-Swap) bleibt
    unverändert.
  - **Binäre Abnahme & Gates:**
    - Kausale PG-Tests in `tests/integration/catalogue-runtime.test.ts`:
      (a) Zweiter `replaceAll()` mit neuerem `catalogueUpdatedAt`-Header aber
      unverändertem Inhalt erhält den ursprünglichen `catalogueUpdatedAt`-Wert
      und löscht die Zeile **nicht**,
      (b) ein inhaltlich geänderter Eintrag aktualisiert Inhalt + `catalogueUpdatedAt`,
      (c) eine im zweiten `replaceAll()` fehlende Zeile wird zuverlässig per
      `syncGeneration < nextGen` entfernt,
      (d) `pg_stat_user_tables.n_tup_hot_upd` steigt nach Stats-Flush beim
      zweiten identischen `replaceAll()` nachweislich an (`> 0`).
    - Gates: `./scripts/pf check`,
      `./scripts/pf test --tier fast --tier contract --strict`,
      `./scripts/pf test --suite database.postgresql --strict` (CI / PG-Dev-Host).

- [x] **P2.3 — KISS Arr-Snapshot-Hash-Skip, Dual-Backend Cache-Expiry-Sweep & SQL-`GROUP BY`-Enrichment-Health** _(umgesetzt & lokal verifiziert — PG-Gate folgt im CI-Milestone)_
  - **Abhängigkeit:** `P1.5` (teilt `src/inventory/sync.ts`).
  - **Zielowner & Dateien/Symbole:**
    - `src/inventory/sync.ts` (`runSonarrSync`, `runRadarrSync`, `reconcileUrlIdentity` — kanonischer Payload-SHA-256-Vergleich gegen `internal.inventory.{sonarr,radarr}PayloadHash` + Zeitstempel `internal.inventory.{sonarr,radarr}LastSyncedAt` in `Config`),
      `src/inventory/store.ts` (`getInventoryCounts` berücksichtigt `max(row.syncedAt, config.LastSyncedAt)` auch bei 0-Zeilen-Bibliotheken; `clearSonarrSnapshot`/`clearRadarrSnapshot` löschen auch `PayloadHash` & `LastSyncedAt`),
      `src/lib/cache.ts` (einziger Owner für `pruneExpiredDatabaseCaches(now)` über alle 4 Cache-/Intent-Tabellen — **kein** illegaler `lib → sources`-Import!),
      `src/catalogue/sync.ts` (ruft `pruneExpiredDatabaseCaches()` fehlerisoliert nach erfolgreichem Voll-Sync auf, ohne das 463-LOC-Modul `enrichment-worker.ts` aufzublähen),
      `src/sources/enrichment-store.ts` (`getEnrichmentHealthSummary` auf dual-backend-sichere SQL-`GROUP BY`-Aggregation umstellen),
      `tests/integration/metadata-inventory-runtime.test.ts`,
      `tests/integration/sources-enrichment-runtime.test.ts`.
  - **Umsetzung:**
    1. **KISS Arr-Hash-Skip:** In `src/inventory/sync.ts` vor
       `replaceSonarrSnapshot` bzw. `replaceRadarrSnapshot` einen kanonischen,
       deterministisch sortierten SHA-256-Hash über die normalisierte
       Sonarr-/Radarr-Nutzlast (ohne `syncedAt`) berechnen und mit `Config`-Keys
       `internal.inventory.{sonarr,radarr}PayloadHash` vergleichen. Bei
       `clearSonarrSnapshot`/`clearRadarrSnapshot` sowie URL-Wechsel oder
       Deaktivierung in `reconcileUrlIdentity` werden **beide** Keys
       (`PayloadHash` **und** `LastSyncedAt`) gelöscht, sodass eine neue oder
       deaktivierte Instanz niemals den alten Zeitstempel als `stale: false`
       erbt; bei Sonarr-Teilfehlern (`failedTvdbIds.length > 0`) wird nur
       `PayloadHash` zurückgesetzt. Bei Hash-Match entfallen
       `deleteMany + createMany` komplett und es wird lediglich
       `internal.inventory.{sonarr,radarr}LastSyncedAt` in `Config`
       aktualisiert (`getInventoryCounts()` in `src/inventory/store.ts` nimmt
       `max(row.syncedAt, configLastSyncedAt)` — 0 Dead Tuples, funktioniert
       auch bei 0-Zeilen-Bibliotheken!).
    2. **Dual-Backend Cache-Expiry-Sweep (SQLite-FK-sicher!):** In
       `src/lib/cache.ts` `pruneExpiredDatabaseCaches(now = new Date())`
       implementieren (strikt hinter `writesEnabled()`):
       - Löscht abgelaufene `SourceEnrichment` (`expiresAt <= now`),
       - Löscht **explizit zuerst** abgelaufene `TvdbEpisode`
         (`where: { series: { expiresAt: { lte: now } } }`) vor
         `TvdbSeries` (`expiresAt <= now`), da `@prisma/adapter-better-sqlite3`
         kein `PRAGMA foreign_keys = ON` setzt und SQLite sonst verwaiste
         `TvdbEpisode`-Zeilen hinterließe!
       - Löscht abgelaufene `TmdbMovie` (`expiresAt <= now`) und abgelaufene
         `EnqueueIntent` (`expiresAt <= now`).
         Fehlerisoliert im Anschluss an einen erfolgreichen Catalogue-Voll-Sync
         in `src/catalogue/sync.ts` ausführen (und als exportierte Funktion
         direkt testbar halten).
    3. **SQL-`GROUP BY` in `getEnrichmentHealthSummary(now)`:** In
       `src/sources/enrichment-store.ts` die Full-Table-`findMany`-Schleife
       durch eine gebundene SQL-`GROUP BY`-Abfrage ersetzen, dabei die realen
       Prisma-7-Adapter-Unterschiede strikt beachten:
       - `databaseProvider` aus `@/lib/db` für den Zeitstempelvergleich
         (`"expiresAt" > ${now.toISOString()}::timestamptz` auf PostgreSQL vs.
         `"expiresAt" > ${now}` auf SQLite, damit nicht-UTC-PG-Zeitzonen wie
         `Europe/Berlin` niemals um 1–2 h driften!),
       - jede `COUNT(*)`-Spalte explizit über `Number(...)` konvertieren
         (sowohl PG `int8` als auch SQLite `defaultSafeIntegers(true)` liefern
         `bigint`!),
       - Whitespace-Bereinigung inkl. `\t`, `\r`, `\n` (nicht nur `' '`) bei
         der Prüfung auf gültiges `audioLanguage` beibehalten.
  - **Erhaltener Vertrag & Ausschlüsse:** Kein Zeilen-Diff-Upsert für
    `ArrEpisode`/`ArrMovie`. Keine neue Prisma-Migration. `TopicCategory_topic_idx`
    bleibt unberührt. Im Wartungsmodus (`PINGUFUNK_WRITES_ENABLED=0`) führt
    `pruneExpiredDatabaseCaches` 0 Schreibzugriffe aus. `internal.*`-Keys
    werden bereits von `/api/settings` und `config-backup.ts` gefiltert.
  - **Binäre Abnahme & Gates:**
    - Kausale Dual-Backend-Tests (`tests/integration/metadata-inventory-runtime.test.ts`,
      `tests/integration/sources-enrichment-runtime.test.ts`):
      (a) Zweiter identischer Sonarr-/Radarr-Sync überspringt
      `replaceSonarrSnapshot`/`replaceRadarrSnapshot` und aktualisiert dennoch
      `sonarrLastSyncedAt`/`radarrLastSyncedAt` (auch bei 0-Zeilen-Stand); eine
      einzelne geänderte Episode (`hasFile: false -> true`) erzwingt sofort
      den atomaren Neu-Write; `clearSonarrSnapshot`/URL-Wechsel setzt sowohl
      `PayloadHash` als auch `LastSyncedAt` auf `null` zurück,
      (b) `pruneExpiredDatabaseCaches` löscht exakt abgelaufene
      `SourceEnrichment`-, `TvdbEpisode`-, `TvdbSeries`-, `TmdbMovie`- und
      `EnqueueIntent`-Zeilen (auf SQLite **0** verwaiste `TvdbEpisode`-Zeilen!)
      und bewahrt alle noch gültigen Zeilen,
      (c) `getEnrichmentHealthSummary()` liefert auf SQLite **und** PostgreSQL
      bit-identische Zähler für `okComplete`, `okIncomplete` (inkl. `"und"`,
      `"multi"`, Whitespace-Strings `"\t\n"`, fehlender Dimensionen,
      Legacy-Modulnamen) und `unavailable`.
    - Gates: `./scripts/pf check`,
      `./scripts/pf test --tier fast --tier contract --strict`,
      `./scripts/pf test --suite database.postgresql --strict` (CI / PG-Dev-Host).

- [x] **P2.4 — Live-Log-Hygiene: ZDF-Enrichment-Timeout (inkl. `enrichment-worker`) & stündliches Rulesets-Fallback-Log** _(umgesetzt & lokal verifiziert — PG-Gate folgt im CI-Milestone)_
  - **Abhängigkeit:** keine — parallel zu `P2.1`–`P2.3` startbar.
  - **Zielowner & Dateien/Symbole:**
    - `src/sources/zdf/index.ts` (`zdfSource.enrichmentProfile` mit `timeoutMs: 8_000`, Fallback-Default in Zeilen 115 & 242 auf `8_000`, Budget-Check in `enrichRenditions`),
      `src/server/enrichment-worker.ts` (`CHUNK_PROFILES.mediathek`: harten `timeoutMs: 4_000`-Override entfernen und Chunking sauber auf das `15_000 ms`-`HttpRequestBudget`-Limit abstimmen, z. B. `chunkSize: 3, concurrency: 3, budgetMs: 15_000` — ohne Datei über 463 LOC aufzublähen),
      `src/server/enrichment-worker.test.ts` (bestehende Assertions auf `chunkSize === 6` / `timeoutMs === 4_000` auf das neue Profil aktualisieren),
      `src/matching/rulesets.ts` (`loadRulesetSnapshot`, `refreshRulesetsIfNeeded`, `loadFromLocalFile`),
      `src/sources/zdf/zdf.test.ts`,
      `src/matching/rulesets.test.ts` (neu — zwingend in `test-matrix/domains/matching-protocol.json` unter `protocol.unit` registrieren!),
      `test-matrix/domains/matching-protocol.json`.
  - **Umsetzung:**
    1. **ZDF-Timeout wirksam an beiden Stellen fixen:**
       - `zdfSource.enrichmentProfile` (`src/sources/zdf/index.ts`) auf
         `timeoutMs: 8_000` anheben (Standalone-Fallback Zeilen 115 & 242
         ebenfalls `8_000`, immer begrenzt durch `ctx.budget.deadlineAt`); in
         `enrichRenditions` Fallback-Probes überspringen, wenn das verbleibende
         Zeitbudget unter einer sinnvollen Restschwelle liegt.
       - In `src/server/enrichment-worker.ts` (`CHUNK_PROFILES.mediathek`) den
         bisherigen pauschalen `timeoutMs: 4_000`-Override entfernen, damit
         `src/sources/batch-enrichment.ts:285-288` das jeweilige Modulprofil
         honoriert (ZDF `8_000 ms`, ARD/ARTE/ORF/SRF weiterhin `4_000 ms`) und
         die Mediathek-Chunkgröße (`chunkSize: 3, concurrency: 3, budgetMs: 15_000`)
         so schneiden, dass eine einzelne ZDF-Welle sauber in das 15-s-Budget
         passt (statt 2 Wellen × 8 s = 16 s > 15 s).
    2. **Rulesets-Log-Hygiene (`src/matching/rulesets.ts`):**
       - Wenn `getRulesetsUrl()` **nicht** gesetzt ist (Standard: gebündelte
         `data/rulesets.json`), niemals `"Falling back to local file"` loggen
         und die statische lokale Datei beim stündlichen Check **nicht**
         erneut von Platte parsen (nur bei expliziter Cache-Invalidierung oder
         bei tatsächlich gesetzter `RULESETS_URL` neu laden; `loadGeneratedRulesets()`
         bleibt bei DB-Änderungen über die bestehenden Hooks aktuell). Nur bei
         echtem Fehler einer konfigurierten `RULESETS_URL` auf die lokale Datei
         zurückfallen und genau dann die Warnung loggen.
    3. Neues `src/matching/rulesets.test.ts` in `test-matrix/domains/matching-protocol.json`
       (`protocol.unit`) eintragen.
  - **Erhaltener Vertrag & Ausschlüsse:** Interaktive Such-Deadlines
    (`parentBudget.deadlineAt`) und `source_response_invalid`-Isolierung bleiben
    voll erhalten; `RULESETS_URL`-Remote-Refresh + Fallback bleiben intakt.
  - **Binäre Abnahme & Gates:**
    - Kausale Tests in `src/sources/zdf/zdf.test.ts`,
      `src/server/enrichment-worker.test.ts` und `src/matching/rulesets.test.ts`:
      (a) `enrichItemsInPartitionedChunks` übergibt ZDF tatsächlich `8_000 ms`
      und hält ARD/ARTE/ORF/SRF auf `4_000 ms` (strikt begrenzt durch
      `parentBudget.deadlineAt`),
      (b) ohne `RULESETS_URL` erzeugt `ensureRulesetsLoaded()` +
      Zeitfortschritt > 1 h kein `"Falling back to local file"`-Log und liest
      `data/rulesets.json` genau einmal; mit unerreichbarer `RULESETS_URL`
      greift der Fallback weiterhin sauber und loggt genau dann die Warnung.
    - Gates: `./scripts/pf check` (inkl. `matrix.self-check`),
      `./scripts/pf test --tier fast --tier contract --strict`,
      `./scripts/pf test --suite database.postgresql --strict` (CI / PG-Dev-Host, wegen `enrichment-worker.ts`).

- [x] **P2.5 — Quellen-Enrichment-Lücken: ARTE-HLS-Ablaufdatum & SRF-`getMediaComposition`-Budget/Signal** _(umgesetzt & lokal verifiziert)_
  - **Abhängigkeit:** keine — parallel zu `P2.1`–`P2.4` startbar.
  - **Zielowner & Dateien/Symbole:**
    - `src/sources/arte/index.ts` (`arteSource.enrich`: `availableUntil` via gebundenem Player-v2-Rechte-Lookup auch im HLS-Zweig — dabei 450-LOC-Richtgrenze durch kompakten Helper in `src/sources/arte/player.ts` einhalten!),
      `src/sources/arte/player.ts` (kompakter Rights-Lookup-Helper `fetchArteRightsAvailability`),
      `src/sources/srf/client.ts` (`getMediaComposition`, `apiRequest`, `getAccessToken`: `signal?: AbortSignal` und `requestBudget` über `AbortSignal.any([AbortSignal.timeout(15000), signal])` sauber durchreichen!),
      `src/sources/srf/index.ts` (Zeile 301: `ctx.budget` und `ctx.signal` an `getMediaComposition` übergeben),
      `src/sources/arte/arte-consumer.test.ts`,
      `src/sources/srf/srf.test.ts`.
  - **Umsetzung:**
    1. **ARTE-HLS-Ablaufdatum:** Wenn `arteSource.enrich()` den HLS-Zweig
       nimmt und `arteVideoId(item.url_website)` vorhanden ist, innerhalb des
       bestehenden Request-Budgets über `fetchArteRightsAvailability` in
       `src/sources/arte/player.ts` die Player-v2-Rechte (`rights.end` →
       `availableUntil` + `sourceAvailability`) nachladen (strikt fehlerisoliert:
       ein Player-v2-Fehler oder erschöpftes Budget verliert niemals die
       HLS-Fakten!), sodass auch ARTE-HLS-Titel im 7-Tage-Ablauf-Radar
       erscheinen. `src/sources/arte/index.ts` bleibt dabei ≤ 450 LOC.
    2. **SRF-Budget & AbortSignal-Bugfix:** In `src/sources/srf/client.ts`
       `getMediaComposition(urn, options)` um `{ requestBudget?: HttpRequestBudget; signal?: AbortSignal }`
       erweitern und in `apiRequest` sowie `getAccessToken` den eingehenden
       `signal` sauber mit `AbortSignal.timeout(15000)` via `AbortSignal.any(...)`
       kombinieren (und `requestBudget` an `fetchWithRetry` durchreichen). In
       `src/sources/srf/index.ts:301` `ctx.budget` und `ctx.signal` übergeben.
  - **Erhaltener Vertrag & Ausschlüsse:** Keine neuen Netzwerklasten ohne
    `arteVideoId`; bestehende ARTE- und SRF-Fail-Closed-Verträge bleiben
    unverändert.
  - **Binäre Abnahme & Gates:**
    - Kausale Unit-Tests:
      (a) ARTE-HLS-Enrichment befüllt `availableUntil` aus Player-v2 `rights.end`
      und bewahrt alle HLS-Fakten, wenn Player-v2 mit HTTP 500 oder Timeout
      antwortet,
      (b) `getMediaComposition` bricht bei abbrechendem `ctx.signal` sofort ab
      und respektiert ein erschöpftes `ctx.budget` ohne weiteren HTTP-Versuch.
    - Gates: `./scripts/pf check`,
      `./scripts/pf test --tier fast --tier contract --strict`.

---

## Phase P3 — Frontend-UX-Fixes, Produkt-Vervollständigung & Test-Lücken

- [x] **P3.1 — Kritische UI-Sicherheit & Transport-Leaks (History-Einzellösch-Dialog, Setup-Step-2-Anzeige, `apiFetch`)** _(umgesetzt & lokal verifiziert — Desktop-Visual-QA folgt am UI-Milestone)_
  - **Abhängigkeit:** keine — sofort startbar.
  - **Zielowner & Dateien/Symbole:**
    - `src/app/downloads/page.tsx` (`onDeleteItem` für History — aktuell `delFiles: true` ohne Dialog!),
      `src/app/downloads/history-controls.tsx` (`HistorySection`: Bestätigungs-`AlertDialog` für Einzellöschung mit Default `delFiles: false`),
      `src/app/setup/page.tsx` & `src/app/setup/setup-validation-step.tsx` (`SetupApiKeysStep` zeigt `tvdbResult` & `tmdbResult` inline an),
      `src/lib/ui-enqueue.ts` (Migration von rohem `fetch` auf `apiFetch` inkl. 401-Login-Redirect),
      `src/hooks/use-live-events.ts` (`probeSessionOnError` mit gebundenem `AbortController`-Timeout & Unmount-Abort),
      **neue zugehörige UI-Unit-Specs (Owner direkt in `P3.1`!):** `src/lib/ui-enqueue.test.tsx` (neu), `src/hooks/use-live-events.test.tsx` (neu), `src/app/downloads/history-controls.test.tsx` (neu), `src/app/setup/setup-page.test.tsx` (neu),
      `test-matrix/domains/ui.json` (Zeile 67: `"src/lib/ui-enqueue.ts"` → `"src/lib/ui-enqueue*"`, zwingend für `matrix.self-check`!) & `test-matrix/domains/matching-protocol.json` (Zeile 90: `"src/lib/ui-enqueue.ts"` → `"src/lib/ui-enqueue*"`).
  - **Umsetzung:**
    1. **P0-Datenverlust-Fix:** In `HistorySection` (`src/app/downloads/history-controls.tsx`)
       und `src/app/downloads/page.tsx` den Klick auf das Lösch-Icon eines
       einzelnen History-Eintrags über einen `AlertDialog` absichern (analog zu
       „Abgeschlossene Downloads leeren“) mit einer standardmäßig **deaktivierten**
       Checkbox „Dateien auf Datenträger mitlöschen“ (`delFiles: false` als
       Default) und `onDeleteItem(id, delFiles)` durchreichen.
    2. **Setup Step 2 Fix:** `SetupApiKeysStep` (`src/app/setup/setup-validation-step.tsx`)
       um die Props `tvdbResult` und `tmdbResult` erweitern und die Ergebnisse
       direkt unterhalb der jeweiligen API-Karte rendern, sodass „APIs testen“
       in Schritt 2 sofort sichtbares Feedback liefert.
    3. **Raw-`fetch`-Leaks schließen:**
       - `src/lib/ui-enqueue.ts` auf `apiFetch` umstellen, sodass ein `401` bei
         abgelaufener UI-Session konsistent nach `/login?next=...` weiterleitet,
         während alle bestehenden `UiEnqueueError`-Texte (`409`-Konflikt,
         `503`-Wartungsmodus, Idempotency-Key-Wiederverwendung) 100 % erhalten
         bleiben.
       - In `src/hooks/use-live-events.ts` den Session-Probe-Fetch mit einem
         per Effect-Cleanup abbrechbaren `AbortController` + 5-s-Timeout
         absichern (kein hängender Probe-Request nach Unmount).
    4. Die 4 zugehörigen `.test.tsx`-Specs erstellen und `"src/lib/ui-enqueue*"`
       in `ui.json:67` + `matching-protocol.json:90` eintragen, damit
       `matrix.self-check` sofort grün ist.
  - **Erhaltener Vertrag & Ausschlüsse:** Idempotency-Key-Semantik in
    `src/lib/ui-enqueue.ts` (kein automatisches Re-Enqueue bei unbestätigtem
    Fehler, Wiederverwendung desselben Schlüssels bei bewusster Wiederholung)
    bleibt strikt unverändert.
  - **Binäre Abnahme & Gates:**
    - Kausale Tests in `history-controls.test.tsx`, `setup-page.test.tsx`,
      `ui-enqueue.test.tsx` und `use-live-events.test.tsx`:
      (a) Klick auf Einzellöschung in `HistorySection` feuert **nicht** sofort
      einen API-Call ab, sondern öffnet den Dialog; Bestätigung ohne Checkbox
      übergibt `delFiles: false`, mit Checkbox `delFiles: true`,
      (b) Setup Step 2 rendert `tvdbResult`/`tmdbResult` nach Klick auf
      „APIs testen“,
      (c) `enqueueUiNzb` löst bei `401` den einheitlichen Login-Redirect über
      `apiFetch` aus und behält `409`/`503`-Fehlertexte sowie Idempotency-Key-Reuse,
      (d) `useLiveEvents` bricht laufenden Session-Probe bei Unmount ab.
    - Gates: `./scripts/pf check` (inkl. `matrix.self-check`),
      `./scripts/pf test --suite ui.unit --strict`, `./scripts/pf build`,
      Desktop-only Visual QA auf `/downloads` und `/setup` (`pingufunk-visual-qa`).

- [x] **P3.2 — Settings-UX, Fehler-Transparenz & Client-Fetch-Hygiene**
  - **Abhängigkeit:** `P3.1` (teilt `src/app/setup/setup-validation-step.tsx`).
  - **Zielowner & Dateien/Symbole:**
    - `src/contexts/settings-context.tsx` (`SettingsProvider`: kein Refetch bei jedem Routenwechsel; echte `ApiClientError.message` mit erhaltenem Sicherheitspräfix `"Speichern nicht bestätigt"` weiterreichen — `settings-context.test.tsx:132-135` bleibt grün!),
      `src/components/layout/sidebar.tsx` (Session-Prüfung nicht bei jedem Routenklick neu feuern),
      `src/hooks/use-settings-form.ts` (`handleSave` echte Fehlermeldung, neuer `hasUnsavedChanges(keys)`-Helfer),
      `src/components/shared/connection-test-button.tsx` (echte `ApiClientError.message` + optionaler Hinweis bei ungespeicherten Änderungen),
      `src/app/settings/arr-integration-card.tsx` (Dirty-State-Hinweis neben `ConnectionTestButton`),
      `src/hooks/use-content-search.ts` (echte `ApiClientError.message` statt pauschaler Fehlermeldung),
      `src/app/setup/setup-validation-step.tsx` (`testProviderConnection` echte `ApiClientError.message`),
      `src/app/settings/page.tsx` (446 LOC — neues kleines Sub-Component `src/app/settings/settings-save-banner.tsx` für viewport-sichtbares Sticky-Save-Feedback, sodass `page.tsx` ≤ 450 LOC bleibt!),
      `src/app/settings/notifications-settings-card.tsx` (`expiringDays` Backspace-Fix + Dirty-State-Hinweis vor Webhook-Test),
      `src/app/settings/sync-status-card.tsx` (`syncIntervalMinutes` Backspace-Fix),
      `src/app/settings/config-backup-card.tsx` (`<input type="file">` Ref-Reset nach Auswahl/Abbruch/Import),
      **zugehörige UI-Unit-Specs (Owner direkt in `P3.2`):** `src/hooks/use-settings-form.test.tsx` (neu), `src/hooks/use-content-search.test.tsx` (neu), `src/app/settings/config-backup-card.test.tsx` (neu), `src/contexts/settings-context.test.tsx`.
  - **Umsetzung:**
    1. **Echte Fehlermeldungen mit erhaltenem Sicherheitspräfix:** `ApiClientError.message`
       (z. B. `503 Wartungsmodus`, `400 Validierungsfehler`) sauber durch
       `SettingsContext` (mit erhaltenem Präfix `"Speichern nicht bestätigt: …"`),
       `useSettingsForm`, `ConnectionTestButton`, `useContentSearch` und
       `testProviderConnection` reichen (mit sicherem deutschem Fallback bei
       reinen Netzwerkfehlern).
    2. **Viewport-sichtbares Save-Feedback & Dirty-State:** Kleines
       Sub-Component `src/app/settings/settings-save-banner.tsx` (mit
       `role="status"` / `role="alert"` und Schließen-Button, ohne neue externe
       Toast-Bibliothek) in `src/app/settings/page.tsx` einbinden. In
       `useSettingsForm` `hasUnsavedChanges(keys)` bereitstellen und in
       `ArrIntegrationCard` sowie `NotificationsSettingsCard` einen klaren
       Hinweis einblenden, solange ungespeicherte Änderungen vorliegen
       („Verbindungstest prüft den zuletzt gespeicherten Stand“).
    3. **Kein Refetch bei jedem Navigationsklick:** `SettingsProvider` und
       `Sidebar` laden Einstellungen bzw. `/api/auth/session` einmalig beim
       Initial-Mount bzw. beim Verlassen von `/login` (nicht bei jedem
       `pathname`-Wechsel zwischen authentifizierten Seiten); explizites
       `refreshSettings()` bleibt unverändert verfügbar.
    4. **Input-Fallen beheben:** In `notifications-settings-card.tsx`
       (`value={getFieldValue("notifications.expiringDays")}` statt `|| "3"`)
       und `sync-status-card.tsx` das Zurückspringen beim Leeren mit Backspace
       beseitigen. In `ConfigBackupCard` `fileInputRef.current.value = ""` nach
       Verarbeitung/Abbruch/Import setzen, damit dieselbe Datei erneut gewählt
       werden kann.
  - **Erhaltener Vertrag & Ausschlüsse:** Keine neue UI-Dependency (kein
    `sonner`/Toast-Paket); `SettingsResponseOrder` (keine Race-Conditions bei
    parallelen Writes, keine automatischen Retries) bleibt 100 % erhalten.
  - **Binäre Abnahme & Gates:**
    - Kausale Tests in `use-settings-form.test.tsx`,
      `use-content-search.test.tsx`, `config-backup-card.test.tsx` und
      `settings-context.test.tsx`:
      (a) `503`-Antwort bei `POST /api/settings` zeigt die echte
      Server-Fehlermeldung samt `"Speichern nicht bestätigt"`-Hinweis,
      (b) Routenwechsel `/` → `/downloads` → `/settings` löst keinen redundanten
      `/api/settings`- oder `/api/auth/session`-Fetch aus,
      (c) Leeren von `expiringDays` per Backspace springt nicht auf `"3"` zurück,
      (d) erneutes Auswählen derselben Backup-Datei nach Abbruch triggert
      `onChange`,
      (e) `src/app/settings/page.tsx` bleibt ≤ 450 LOC.
    - Gates: `./scripts/pf check`,
      `./scripts/pf test --suite ui.unit --strict`, `./scripts/pf build`,
      Desktop-only Visual QA auf `/settings`, `/setup` und `/search` inkl.
      Routenwechsel-Prüfung (`pingufunk-visual-qa`).

- [x] **P3.3 — Einheitliches Deutsch, Barrierefreiheit & Interaktions-Polish (Sidebar, StatusBadge, Logs, Login, Rulesets, UI-APIs)**
  - **Abhängigkeit:** `P1.2, P1.3, P3.2` (teilt `src/app/api/settings/route.ts`, `src/app/api/auth/login/route.ts`, `src/components/layout/sidebar.tsx`, `src/app/settings/config-backup-card.tsx`).
  - **Zielowner & Dateien/Symbole:**
    - `src/components/layout/sidebar.tsx` (`Settings` → `Einstellungen`),
      `src/components/shared/status-badge.tsx` (`getStatusBadge`: deutsche Labels `Lädt`, `Konvertiert`, `Warteschlange`, `Abgeschlossen`, `Fehlgeschlagen`, `Pausiert`),
      **reale `<Link><Button>` / `<a><Button>`-Stellen:** `src/app/page.tsx` (Zeilen 191, 285), `src/app/shows/wanted-series-table.tsx` (Zeilen 146, 152, 225), `src/app/settings/config-backup-card.tsx` (Zeile 96),
      `src/app/logs/page.tsx` (`AbortController`-Guard gegen Filter-Race-Conditions + `aria-pressed`),
      `src/app/search/page.tsx` (`aria-label`/`aria-pressed` auf Filter-/Icon-Buttons),
      `src/app/login/page.tsx` (Eingabe & Submit während `sessionState === "checking"` deaktivieren),
      `src/app/rulesets/ruleset-editor-dialog.tsx` (443 LOC — natives `<dialog>` via `.showModal()`, Escape/Backdrop; kompakte JSON-Filter-/Regex-Beispiele als kleines Helper-Component `src/app/rulesets/ruleset-json-help.tsx`, sodass der Dialog ≤ 450 LOC bleibt!),
      interne Web-UI-APIs (`src/app/api/downloads/route.ts`, `src/app/api/settings/route.ts`, `src/app/api/auth/login/route.ts`, `src/app/api/rulesets/route.ts`: konsistente deutsche Fehlermeldungen für Web-UI-Fehler; betroffene Tests aktualisieren),
      **zugehörige UI-Unit-Specs (Owner direkt in `P3.3`):** `src/components/shared/status-badge.test.tsx` (neu), `src/app/logs/page.test.tsx` (neu), `src/app/login/page.test.tsx` (neu), `src/app/rulesets/ruleset-editor-dialog.test.tsx`.
  - **Umsetzung:**
    1. Verbliebene englische Web-UI-Beschriftungen in `Sidebar` (`Settings` →
       `Einstellungen`) und `getStatusBadge` auf konsistentes Deutsch
       umstellen. Interne Web-UI-API-Fehlertexte vereinheitlichen; externe
       Protokoll-Antworten (`/api`, `/api/download`, `/api/newznab*`) bleiben
       unverändert englisch!
    2. Alle realen `<Link><Button>`- und `<a><Button>`-Verschachtelungen
       (`src/app/page.tsx`, `src/app/shows/wanted-series-table.tsx`,
       `src/app/settings/config-backup-card.tsx`) sauber auf `Link`/`a` mit
       `buttonVariants(...)` umstellen und Icon-Buttons (`aria-label`) sowie
       Filter-Toggles (`aria-pressed`) barrierefrei auszeichnen.
    3. In `src/app/logs/page.tsx` `loadEvents` per `AbortController` absichern,
       damit schnelle Filterwechsel (`Alle` → `Fehler`) keine verspätete alte
       Antwort mehr über die aktuelle Liste schreiben.
    4. In `src/app/login/page.tsx` Passwortfeld und Submit-Button während
       `sessionState === "checking"` sperren (mit dezentem Ladehinweis).
    5. `RulesetEditorDialog`: Natives `<dialog>` über `showModal()` öffnen
       (echter Focus-Trap + Escape-Unterstützung) und die aufklappbare
       Kurzreferenz (`ruleset-json-help.tsx`) mit gültigem JSON-Filter- und
       Regex-Beispiel einbinden.
  - **Erhaltener Vertrag & Ausschlüsse:** Externe SAB-/Newznab-Statuswerte
    (`Downloading`, `Completed`, `Failed`, `Queued`) in API-Payloads bleiben
    unverändert (Übersetzung geschieht ausschließlich in `getStatusBadge`!).
    Kein i18n-Framework.
  - **Binäre Abnahme & Gates:**
    - Kausale Tests in `status-badge.test.tsx`, `logs/page.test.tsx`,
      `login/page.test.tsx` und `ruleset-editor-dialog.test.tsx`:
      (a) `getStatusBadge` rendert deutsche Labels für alle SAB-Statuswerte
      inkl. `paused`,
      (b) schneller Filterwechsel in `/logs` verwirft die verspätete Vor-Antwort,
      (c) `/login` sperrt Eingabe während `checking`,
      (d) `RulesetEditorDialog` öffnet modal via `.showModal()` und schließt
      sauber bei Escape (`ruleset-editor-dialog.tsx` ≤ 450 LOC),
      (e) 0 verschachtelte `<a><button>`-Elemente auf `/`, `/shows` und `/settings`.
    - Gates: `./scripts/pf check`,
      `./scripts/pf test --tier fast --tier contract --strict`,
      `./scripts/pf test --suite ui.unit --strict`,
      `./scripts/pf test --suite database.postgresql --strict` (CI / PG-Dev-Host, wegen geänderter UI-API-Routen),
      `./scripts/pf build`, Desktop-only Visual QA auf `/`, `/downloads`,
      `/search`, `/logs`, `/rulesets`, `/shows`, `/settings`, `/login`.

- [x] **P3.4 — Backend-Funktionen in die UI durchverdrahten (Proxy-Test, SRF-Toggle, DB-Provider, Dashboard & Backup-Checkliste)**
  - **Abhängigkeit:** `P1.1, P3.3` (teilt `src/app/settings/general-settings-cards.tsx`, `src/app/settings/config-backup-card.tsx`, `src/app/page.tsx`).
  - **Zielowner & Dateien/Symbole:**
    - `src/app/settings/general-settings-cards.tsx` (Button „Proxy testen“ → `POST /api/proxy-test` + Toggle `provider.srf.enabled`) + `src/app/settings/general-settings-cards.test.tsx` (neu),
      `src/app/api/system/route.ts` (`database.provider: databaseProvider` direkt aus `@/lib/db` — kein doppeltes `resolveDatabaseConfig()`!),
      `src/lib/system-information.ts` (`SystemInformation`, `parseSystemInformation`: validiert `database.provider` sowie optionale Typen für `catalogue` & `inventory`),
      `src/lib/observability.test.ts` (Zeilen 206–250: Fixture um `database.provider` ergänzen + Negativtest für unbekannten Provider),
      `src/app/settings/system-info-card.tsx` (Anzeige von `SQLite` / `PostgreSQL` im Datenbank-Block),
      `src/app/settings/config-backup-card.tsx` (Checkliste der nicht mitexportierten, serverseitig zu prüfenden Secrets nach Dry-Run/Import; Tests in `config-backup-card.test.tsx` erweitern),
      `src/app/page.tsx` (echter `history.noofslots`-Zähler statt `5+`, kompakter System-/Sync-Status-Streifen aus `/api/system`) + `src/app/page.test.tsx` (neu),
      `tests/integration/{sqlite,postgresql}-runtime.test.ts` (Assertion auf `database.provider` in `/api/system`),
      `docs/operations/database.md` (Abgleich mit realer `/api/system`-Anzeige).
  - **Umsetzung:**
    1. In `GeneralSettingsCards` neben dem Streaming-Proxy-Badge einen
       „Proxy testen“-Button an das bestehende `POST /api/proxy-test` anbinden
       (deaktiviert, wenn kein Proxy konfiguriert; zeigt Ergebnis und
       Fehlermeldung inline) sowie den bestehenden Settings-Schlüssel
       `provider.srf.enabled` als Checkbox neben `provider.orf.enabled`
       freischalten (inkl. Hinweis: öffentliches `il.srgssr.ch`-Enrichment
       funktioniert ohne Secrets; Live-Suche erfordert SRG-SSR-OAuth).
    2. `GET /api/system` um `database.provider: databaseProvider` (`"sqlite" | "postgresql"`,
       ohne jemals URLs oder Pfade preiszugeben!) erweitern; in
       `parseSystemInformation()` strikt validieren (plus optionale
       Typ-Validierung für `catalogue` & `inventory`, damit das Dashboard sie
       typsicher konsumieren kann), `src/lib/observability.test.ts` nachziehen
       und in `SystemInfoCard` anzeigen (behebt zugleich die Doku-Drift in
       `docs/operations/database.md`).
    3. Dashboard (`src/app/page.tsx`): Exakten Gesamtzähler `history.noofslots`
       aus `/api/downloads` nutzen statt `history.length > 0 ? "5+" : "0"` und
       eine kompakte, best-effort geladene Betriebsstatus-Zeile aus
       `/api/system` (Schreibbetrieb, Worker-Status, Katalog-Einträge,
       Arr-Bestand) ergänzen.
    4. `ConfigBackupCard`: Nach Dry-Run/Import eine kompakte Checkliste
       anzeigen, welche serverseitigen Secrets (TVDB/TMDB/SRG-SSR/Sonarr/Radarr/
       Webhook/Proxy/UI-Passwort) anhand von `SettingsContext` aktuell fehlen
       oder ungültig sind.
  - **Erhaltener Vertrag & Ausschlüsse:** `GET /api/system` bleibt strikt
    secret-frei (keine DB-URL, kein Hostname, kein Dateipfad). Keine neuen
    UI-Hauptseiten; keine Live-Grabs.
  - **Binäre Abnahme & Gates:**
    - Kausale Tests: (a) `GET /api/system`, `src/lib/observability.test.ts`
      und `tests/integration/{sqlite,postgresql}-runtime.test.ts` validieren
      `database.provider` (`"sqlite"` bzw. `"postgresql"`) und lehnen
      unbekannte Provider-Werte ab,
      (b) UI-Tests belegen „Proxy testen“-Aufruf gegen `POST /api/proxy-test`,
      `provider.srf.enabled`-Speicherung, Missing-Secrets-Checkliste in
      `config-backup-card.test.tsx` und Dashboard-Anzeige von
      `history.noofslots`.
    - Gates: `./scripts/pf check`,
      `./scripts/pf test --tier fast --tier contract --strict`,
      `./scripts/pf test --suite ui.unit --strict`,
      `./scripts/pf test --suite database.postgresql --strict` (CI / PG-Dev-Host),
      `./scripts/pf build`, Desktop-only Visual QA auf `/` und `/settings`.

- [x] **P3.5 — Test-Lücken Teil A: `POST /api/downloads`-Contract-Spec & vertiefte UI-Edge-Cases**
  - **Abhängigkeit:** `P3.1, P3.2, P3.3, P3.4`.
  - **Zielowner & Dateien/Symbole:**
    - `src/app/api/downloads/route.test.ts` (neu — zwingend in `test-matrix/domains/downloads-transports.json` unter `transports.unit` registrieren!),
      `src/app/settings/general-settings-cards.test.tsx` (Erweiterung der in `P3.4` angelegten Spec um `PINGUFUNK_YTDLP_PATH`-Read-Only-Hinweis & Proxy-Test-Fehlerfälle),
      `src/app/page.test.tsx` (Erweiterung der in `P3.4` angelegten Spec um Expiring-Radar-Sortierung & best-effort `/api/system`-Fehler-Isolation),
      `test-matrix/domains/downloads-transports.json`.
  - **Umsetzung:**
    1. Kausale Route-Contract-Tests (Positiv + Negativ, keine bloßen
       Status-200-Checks) für `GET` & `POST /api/downloads` schreiben:
       `action: "enqueue"` inkl. `Idempotency-Key`-Header (`X-Pingufunk-Enqueue-Key`),
       `action: "retry"`, `action: "delete"` (`queue`/`history`, `delFiles: false`
       vs. `true`), ungültige NZB → `400`, unbekannte ID → `404`,
       Wartungsmodus (`PINGUFUNK_WRITES_ENABLED=0`) → `503`, fehlender
       CSRF-Origin-Match → `403`.
    2. Die in `P3.4` angelegten Specs `general-settings-cards.test.tsx` und
       `src/app/page.test.tsx` um vertiefte Fehler-/Edge-Cases erweitern (alle
       übrigen `.test.tsx`-Specs entstehen bereits direkt in `P1.2` und
       `P3.1`–`P3.4` — 0 doppelte `(neu)`-Dateien!).
    3. `src/app/api/downloads/route.test.ts` explizit in
       `test-matrix/domains/downloads-transports.json` (`transports.unit`)
       registrieren, damit `matrix.self-check` grün bleibt.
  - **Erhaltener Vertrag & Ausschlüsse:** Keine Änderungen an Produktionslogik;
    keine Schwächung von `test.quality-ratchet` oder `quality.coverage`.
  - **Binäre Abnahme & Gates:**
    - Alle neuen Tests laufen in `ui.unit`, `transports.unit` und `unit.all`
      grün und bestehen `matrix.self-check`, `test.quality-ratchet` und
      `quality.coverage` ohne hängende Timer/Handles.
    - Gates: `./scripts/pf check` (inkl. `matrix.self-check`),
      `./scripts/pf test --tier fast --tier contract --strict`,
      `./scripts/pf test --suite quality.coverage --strict`.

- [x] **P3.6 — Test-Lücken Teil B: Backend-Unit-Specs (`TMDB`, `SRF`, `YouTube`-Katalog)**
  - **Abhängigkeit:** `P2.5` (testet den reparierten SRF-`getMediaComposition`-Budget/Signal-Vertrag mit).
  - **Zielowner & Dateien/Symbole:**
    - `src/metadata/tmdb/movies.test.ts` (neu),
      `src/metadata/tmdb/search.test.ts` (neu),
      `src/sources/srf/client.test.ts` (neu),
      `src/sources/youtube/catalogue.test.ts` (neu),
      `test-matrix/domains/metadata-inventory.json` (`metadata.unit`: die 2 neuen TMDB-Testdateien explizit registrieren!),
      `test-matrix/domains/catalogue-sources.json` (`sources.unit`: die 2 neuen SRF-/YouTube-Testdateien explizit registrieren!).
  - **Umsetzung:**
    1. Kausale Backend-Unit-Specs (strikt mit gemocktem HTTP/Fetch, null
       echte Netzwerkzugriffe) für `src/metadata/tmdb/{movies,search}.ts`
       (Auth-Fehler, Sprach-Fallback, Alias-Normalisierung, 404/Timeout),
       `src/sources/srf/client.ts` (OAuth-Token-Caching, Credential-Hash-Reset,
       `getMediaComposition` Budget-/Signal-Abbruch, HTTP-Fehler) und
       `src/sources/youtube/catalogue.ts` (Parser/Normalisierung/Grenzwerte)
       erstellen.
    2. Alle 4 neuen `.test.ts`-Dateien explizit in `metadata.unit` bzw.
       `sources.unit` (`test-matrix/domains/*.json`) eintragen, damit
       `matrix.self-check` (`orphanedTests`) grün bleibt.
  - **Erhaltener Vertrag & Ausschlüsse:** Externe Dienste (TMDB, SRG-SSR,
    YouTube) bleiben in Unit-Tests strikt gemockt.
  - **Binäre Abnahme & Gates:**
    - Alle 4 neuen Specs laufen in `metadata.unit`, `sources.unit` und
      `unit.all` grün; `matrix.self-check`, `test.quality-ratchet` und
      `quality.coverage` melden 0 Verstöße.
    - Gates: `./scripts/pf check` (inkl. `matrix.self-check`),
      `./scripts/pf test --tier fast --tier contract --strict`,
      `./scripts/pf test --suite quality.coverage --strict`.

---

## Phase P4 — Code-Hygiene, Deduplizierung, CI-Wartung & Vertragsabschluss

- [x] **P4.1a — Entfernung von `download.enableHLS` & `isHlsEnabled()` (Settings, Newznab, UI-NZB & Batch-Enrichment, ~11 Produktionsdateien)**
  - **Abhängigkeit:** `P1.1, P1.2, P2.3, P3.3` (erweitert `LEGACY_IGNORED_SETTING_KEYS` in `src/lib/config-backup.ts` und teilt `src/app/api/settings/route.ts` sowie `tests/integration/sources-enrichment-runtime.test.ts`).
  - **Zielowner & Dateien/Symbole:**
    - `src/lib/settings-schema.ts` (`download.enableHLS` entfernen),
      `src/lib/config-backup.ts` (`"download.enableHLS"` in `LEGACY_IGNORED_SETTING_KEYS` ergänzen),
      `src/app/api/settings/route.ts` (Zeile 64 bereinigen),
      `src/app/api/search/route.ts` (Zeilen 8–9),
      `src/protocol/newznab/mediathek-release.ts` (`isHlsEnabled` an Zeile 12 entfernen),
      `src/protocol/newznab/{tv-search-orchestrator,movie-search-orchestrator,rss-sync,item-builder}.ts`,
      `src/protocol/ui-nzb.ts`,
      `src/sources/batch-enrichment.ts`,
      betroffene Tests: `src/protocol/newznab/mediathek-rss-pagination.test.ts` (Zeile 55), `src/app/api/newznab/route.test.ts` (Zeilen 240, 854, 944, 1049, 1247), `src/sources/youtube/resolve.test.ts` (Zeilen 363, 374, 411, 421, 644), `src/sources/ard/ard-cdn-evidence.test.ts` (Zeilen 115, 1349), `tests/integration/protocol-sab-newznab-runtime.test.ts` (Zeile 984), `tests/integration/sources-enrichment-runtime.test.ts` (Zeilen 1314, 1400),
      `docs/operations/configuration.md` (entfernten Key nicht mehr in Backticks führen!).
  - **Umsetzung:**
    1. `download.enableHLS` aus `SETTING_DEFINITIONS` und `isHlsEnabled()` aus
       `src/protocol/newznab/mediathek-release.ts:12` entfernen sowie den
       `hlsEnabled`-Parameter aus `api/search/route.ts`, `protocol/ui-nzb.ts`,
       `protocol/newznab/{tv-search-orchestrator,movie-search-orchestrator,rss-sync,item-builder}.ts`
       und `sources/batch-enrichment.ts` entfernen. Für die erst in `P4.1b`
       abzubauenden Pflicht- bzw. mittleren Positionsparameter in
       `selectRenditions` (`src/lib/rendition-quality.ts:114-118`) und
       `applyRulesetFilters` (`src/matching/series-rulesets.ts:256-264`) sowie
       `matchMovieItems`/`matchSonarrEpisodes`/`searchWindow` übergeben diese
       6 Aufrufer übergangsweise literales `true`, sodass `P4.1a` 100 %
       eigenständig grün kompiliert und testet! Alle oben genannten
       `item-builder`/`ui-nzb`-Test-Callsites im selben Commit nachziehen.
    2. `"download.enableHLS"` zu `LEGACY_IGNORED_SETTING_KEYS` in
       `src/lib/config-backup.ts` hinzufügen, damit bestehende Nutzersicherungen
       (`pingufunk_config_v1`) weiterhin sauber importieren.
    3. `docs/operations/configuration.md` im selben Commit bereinigen (ohne
       Backticks auf dem entfernten Key, damit `docs.guard` 100 % grün bleibt).
  - **Erhaltener Vertrag & Ausschlüsse:** Alle HLS-Streams bleiben unverändert
    aktiv; bestehende DB-Altzeilen mit `key = "download.enableHLS"` brechen
    `GET /api/settings` nicht (unbekannte Alt-Keys bleiben read-only/ignoriert).
  - **Binäre Abnahme & Gates:**
    - Kausale Positiv- und Negativtests:
      (a) `POST /api/settings` lehnt `download.enableHLS` mit `400` ab, während
      eine Alt-Zeile in `Config` `GET /api/settings` unberührt lässt,
      (b) Backup-Import mit `"download.enableHLS": "false"` gelingt fehlerfrei
      (ignoriert den Alt-Key), während ein echt unbekannter Key weiterhin
      fail-closed scheitert,
      (c) `git grep -n "isHlsEnabled\|download\.enableHLS" src/` findet
      ausschließlich `LEGACY_IGNORED_SETTING_KEYS` in
      `src/lib/config-backup.ts` (und dessen Test).
    - Gates: `./scripts/pf check` (inkl. `code.dead-code` & `docs.guard`),
      `./scripts/pf test --tier fast --tier contract --strict`,
      `./scripts/pf test --suite database.postgresql --strict` (CI / PG-Dev-Host),
      `./scripts/pf build`.

- [x] **P4.1b — Entfernung der verbliebenen `hlsEnabled`-Parameter in `lib`, `matching` & `orchestration` (+ Rück-Bereinigung der `P4.1a`-Übergangs-`true`-Argumente)**
  - **Abhängigkeit:** `P4.1a` (baut direkt auf `P4.1a` auf).
  - **Zielowner & Dateien/Symbole:**
    - `src/lib/stream-url.ts` (`isRenditionAllowed`, `shouldSkipItem` ohne toten `hlsEnabled`-Parameter),
      `src/lib/rendition-quality.ts`,
      `src/matching/{series-programme,series-episode-match,series-rulesets,movies,explain-movie,explain-series}.ts` (insbesondere `eligibleRenditionUrl` in `src/matching/series-programme.ts:70-81` auf unbedingte Zulassung von `isStreamingUrl(value)` umstellen!),
      `src/orchestration/{availability,movie-availability,mediathek-search,sonarr-rss-inventory,content-search,sonarr-rss,sonarr-rss-legacy,ui-search}.ts`,
      `src/orchestration/youtube/search.ts` (Zeile 92 `_hls`),
      `src/types/provider.ts`,
      mechanische Rück-Bereinigung der 6 temporären `true`-Übergangsargumente aus `P4.1a` in `src/protocol/newznab/{item-builder,tv-search-orchestrator,movie-search-orchestrator,rss-sync}.ts`, `src/protocol/ui-nzb.ts` und `src/sources/batch-enrichment.ts`,
      betroffene Tests: `src/matching/sonarr-matcher.test.ts` (Zeilen 437, 445–465 auf Ablehnung unsicherer/Nicht-Medien-URLs aktualisieren, da `.m3u8` jetzt regulär erlaubt ist), `src/sources/ard/ard-cdn-evidence.test.ts` (Zeilen 221, 715: `eligibleRenditionItem`), `src/sources/youtube/resolve.test.ts` (Zeilen 202, 208, 679), `src/matching/movie-matcher.test.ts` (Zeilen 91–92), `src/matching/stability-fixes.test.ts` (Zeile 43), `src/protocol/newznab/tv-search-orchestrator.test.ts` (Zeilen 296, 311, 549), `tests/integration/youtube-catalogue-runtime.test.ts`.
  - **Umsetzung:**
    1. Den verbliebenen, wirkungslosen Parameter `hlsEnabled` vollständig aus
       `lib`, `matching`, `orchestration` (inkl. `BuildNzbPayloadFn` in
       `src/orchestration/ui-search.ts`) und `types/provider.ts` entfernen
       sowie die 6 in `P4.1a` gesetzten temporären `true`-Argumente bei
       `selectRenditions`/`applyRulesetFilters`/`match*`/`searchWindow`-Aufrufen
       bereinigen.
    2. In `src/matching/series-programme.ts:70-81` (`eligibleRenditionUrl`) den
       bisherigen `hlsEnabled`-Zweig sauber durch unbedingtes Zulassen gültiger
       `isStreamingUrl(value)`-Referenzen ersetzen (unsichere Schemata /
       Nicht-Medien-URLs bleiben fail-closed abgelehnt!) und
       `src/matching/sonarr-matcher.test.ts:437,445-465` sowie die
       Positionsargumente der oben genannten Testdateien (inkl.
       `tv-search-orchestrator.test.ts:296,311,549`) entsprechend aktualisieren.
  - **Erhaltener Vertrag & Ausschlüsse:** Alle MP4-, HLS- und YouTube-Streams
    bleiben voll unterstützt; ungültige oder unsichere URLs (Credentials,
    `javascript:`, Nicht-Medien-Dateien) werden weiterhin strikt abgewiesen.
  - **Binäre Abnahme & Gates:**
    - Kausale Positiv- und Negativtests:
      (a) `eligibleRenditionUrl` / `matchSonarrEpisodes` akzeptiert valide
      `.m3u8`-Streams ohne Flag und lehnt Nicht-Medien- bzw. unsichere URLs
      weiterhin fail-closed ab,
      (b) `git grep -n "hlsEnabled" src/` liefert **0 Treffer**.
    - Gates: `./scripts/pf check` (inkl. `code.dead-code`),
      `./scripts/pf test --tier fast --tier contract --strict`,
      `./scripts/pf test --suite database.postgresql --strict` (CI / PG-Dev-Host),
      `./scripts/pf build`.

- [x] **P4.2 — Entfernung von Produktivcode-`catch {}`-Mock-Workarounds & `sab-api.ts`-Signatur-Ternary**
  - **Abhängigkeit:** `P2.3` (teilt `src/sources/enrichment-store.ts`).
  - **Zielowner & Dateien/Symbole:**
    - **Echte Test-Mock-Hacks entfernen (+ zugehörige Unit-Test-Mocks vervollständigen):**
      - `src/orchestration/availability-context.ts` (Zeilen 169–170, 215, 234 für fehlende `prisma.arrEpisode`/`prisma.tvdbSeries`-Mocks),
      - `src/sources/enrichment-store.ts` (Zeile 184 `getStoredEnrichments`),
      - `src/metadata/movies.ts` (Zeile 95 `hasArrMovieSnapshot` — behandelt DB-Fehler aktuell riskant als Cold Start!),
      - `src/metadata/series.ts` (Zeile 177 `hasArrSeriesSnapshot`),
      - `src/protocol/sab-api.ts` (Zeile 386: 4-Wege-Ternary rund um `addToQueue` auf einen klaren Aufruf reduzieren; zugehörige `sab-api*.test.ts` nachziehen).
    - **Bewusste Runtime-Resilienz erhalten, aber stille `catch {}` auf strukturiertes `logger.warn` härten (nicht löschen!):**
      - `src/sources/enrichment-store.ts` (Zeile 151 `getStoredEnrichment`; Zeilen 255 `JSON.parse` und 313 bereits mit `logger.warn` bleiben sauber),
      - `src/metadata/movies.ts` (Zeile 46 `readPersistentTmdbMovie`),
      - `src/metadata/series.ts` (Zeile 68 `readPersistentTvdbSeries`),
      - `src/lib/download-paths.ts` (Zeile 258 `getAvailableCategories`: Fallback auf Standard- + konfigurierte Kategorien erhalten, Mock-Begründung entfernen, `logger.warn` loggen).
  - **Umsetzung:**
    1. Die 4 reinen Test-Mock-`catch {}`-Zweige entfernen und stattdessen die
       betroffenen Unit-Tests mit vollständigen Prisma-Mocks ausstatten.
    2. An den 4 bewussten Runtime-Degradationsstellen stumme `catch {}` durch
       strukturiertes `logger.warn(..., describeError(error))` ersetzen, damit
       echte DB-Störungen sichtbar bleiben statt still verschluckt zu werden.
    3. Den 4-Wege-Ternary in `src/protocol/sab-api.ts:386` auf einen klaren
       `addToQueue(...)`-Aufruf mit optionalem Options-Objekt vereinfachen und
       die betroffenen `toHaveBeenCalledWith`-Assertions aktualisieren.
  - **Erhaltener Vertrag & Ausschlüsse:** Bewusste Betriebs-Degradation
    (z. B. `getStoredEnrichment`, `readPersistentTmdbMovie`, `readPersistentTvdbSeries`,
    `getAvailableCategories`, optionales `shows.json`) bleibt voll erhalten;
    entfernt werden ausschließlich Test-Mock-Hacks und stumme Fehler-Verschlucker.
  - **Binäre Abnahme & Gates:**
    - Kausale Positiv- und Negativtests:
      (a) Simulierter DB-Fehler in `hasArrMovieSnapshot` / `hasArrSeriesSnapshot`
      wird nicht mehr still als „leerer Snapshot“ fehlgedeutet,
      (b) simulierte DB-Fehler an den Runtime-Resilienz-Stellen (`getStoredEnrichment`,
      `readPersistentTmdbMovie`, `getAvailableCategories`) degradieren sauber
      **und** erzeugen `logger.warn`,
      (c) `sab-api.ts` reicht `priority`/`paused`/`key`/`mediaExpectations` ohne
      4-Wege-Ternary korrekt an `addToQueue` durch.
    - Gates: `./scripts/pf check`,
      `./scripts/pf test --tier fast --tier contract --strict`,
      `./scripts/pf test --suite database.postgresql --strict` (CI / PG-Dev-Host).

- [x] **P4.3 — Deduplizierung Teil A: Quellen- & Medien-Helfer (`hls-audio-classify`, `inferDirectSubtitleFormat`, `primaryItemUrl`)**
  - **Abhängigkeit:** `P1.2, P2.4, P2.5, P4.1b, P4.2` (teilt `src/sources/ard/hls.ts`, `src/sources/zdf/hls.ts`, `src/sources/arte/index.ts`, `src/server/subtitles.ts`, `src/server/enrichment-worker.ts`, `src/orchestration/availability*.ts`).
  - **Zielowner & Dateien/Symbole:**
    - `src/sources/hls-audio-classify.ts` (neu: gemeinsamer, auf `src/lib/languages.ts` gestützter HLS-Audio-Track-Klassifizierer für `src/sources/ard/hls.ts` und `src/sources/zdf/hls.ts`) + `src/sources/hls-audio-classify.test.ts` (neu — in `test-matrix/domains/catalogue-sources.json` unter `sources.unit` registrieren!),
      `src/sources/types.ts` (einziges kanonisches `inferDirectSubtitleFormat(url: string, formatHint?: string | null): SourceSubtitleFormat` direkt im bestehenden Node-freien Owner — keine 15-LOC-Einzeldatei! — für alle 5 Kopien: `src/sources/ard/media.ts:237` [`inferSubtitleFormat` inkl. Aufrufer `src/sources/ard/hls.ts:9,132`], `src/sources/arte/index.ts:60`, `src/sources/orf/media.ts:88`, `src/sources/srf/public-il.ts:219`, `src/server/subtitles.ts:70` [`inferFormatFromUrl`]),
      `src/sources/enrichment-renditions.ts` (`primaryItemUrl` als einziger Owner; alle 4 Duplikate entfernen aus `src/orchestration/availability-context.ts:32` [Consumer in `availability-context.ts:87` & `src/orchestration/availability.ts:19,209,212,245,248` umhängen], `src/server/enrichment-worker.ts:108`, `src/server/enrichment-warmup-youtube.ts:22` und `src/matching/explain-common.ts:72` [Consumer `src/matching/explain.ts:11,40` direkt an `@/sources/enrichment-renditions` anbinden!]),
      `test-matrix/domains/catalogue-sources.json`.
  - **Umsetzung:**
    1. Die gedrifteten `classifyHlsAudioTrack`-Implementierungen aus ARD und ZDF
       in `src/sources/hls-audio-classify.ts` (gestützt auf `src/lib/languages.ts`)
       konsolidieren.
    2. Alle 5 `inferDirectSubtitleFormat`-/`inferSubtitleFormat`-/`inferFormatFromUrl`-Kopien
       (inkl. des 2-Argument-Formats in `src/sources/srf/public-il.ts:219` sowie
       `src/sources/ard/media.ts:237` samt Aufrufer `src/sources/ard/hls.ts:9,132`)
       auf das zentrale `inferDirectSubtitleFormat(url, formatHint?)` in
       `src/sources/types.ts` umstellen (architektursauber: `server -> sources`
       ist über Top-Level-Facade `@/sources/types` erlaubt).
    3. Alle 5 `primaryItemUrl`-/`primaryUrl`-Stellen auf
       `src/sources/enrichment-renditions.ts` zusammenführen: Duplikate aus
       `availability-context.ts:32`, `enrichment-worker.ts:108`,
       `enrichment-warmup-youtube.ts:22` und `explain-common.ts:72` entfernen
       und die realen Consumer (`availability-context.ts:87`, `availability.ts`,
       `enrichment-worker.ts`, `enrichment-warmup-youtube.ts` und
       `src/matching/explain.ts:11,40` — **nicht** `explain-common.ts`, das
       `primaryUrl` selbst gar nicht aufruft!) direkt auf `primaryItemUrl` aus
       `@/sources/enrichment-renditions` umhängen.
    4. Neues `src/sources/hls-audio-classify.test.ts` in
       `test-matrix/domains/catalogue-sources.json` (`sources.unit`) eintragen.
  - **Erhaltener Vertrag & Ausschlüsse:** `#rundfunkarr-height=` in
    `src/lib/stream-url.ts` bleibt unverändert erhalten; keine neuen
    Client-Bundle-Imports.
  - **Binäre Abnahme & Gates:**
    - Kausale Unit-Tests in `src/sources/hls-audio-classify.test.ts` (de, ov,
      ad, dgs, ks, unbekannte/mehrdeutige Labels) sowie Tests für
      `inferDirectSubtitleFormat(url, formatHint?)` (`vtt`, `srt`, `ttml`, `xml`,
      expliziter Format-Hint); bestehende ARD/ZDF/ARTE/ORF/SRF/Subtitles-Tests
      grün.
    - Gates: `./scripts/pf check` (inkl. `architecture.guard`,
      `matrix.self-check`, `code.dead-code`),
      `./scripts/pf test --tier fast --tier contract --strict`,
      `./scripts/pf test --suite database.postgresql --strict` (CI / PG-Dev-Host, wegen `subtitles.ts`/`enrichment-worker.ts`/`availability*.ts`).

- [x] **P4.4 — Deduplizierung Teil B: Core-Lib/Downloads, deklarative `SETTING_DEFINITIONS`-Flags & dynamischer Source-Boundary-Guard**
  - **Abhängigkeit:** `P4.1a, P4.2` (teilt `src/lib/settings-schema.ts`, `src/app/api/settings/route.ts`, `src/metadata/movies.ts`, `src/lib/download-paths.ts`).
  - **Zielowner & Dateien/Symbole:**
    - `src/lib/xml.ts` (kanonisches `escapeXml` & `decodeXmlEntities`, Node-frei, für `src/lib/subtitle-convert.ts`, `src/protocol/nzb-release.ts`, `src/protocol/newznab/request-params.ts`, `src/protocol/newznab/serializer.ts`),
      `src/lib/title-search-terms.ts` (bestehender gerouteter Node-freier Owner für kanonisches `parseAliases` statt ungerouteter 9-LOC-Einzeldatei — für `src/inventory/store.ts`, `src/metadata/arr-bridge.ts`, `src/metadata/movies.ts`),
      `src/lib/download-paths.ts` (bestehender Server-only-Owner — niemals client-importiert — für kanonisches `removeEmptyJobDirectory` für `src/downloads/history.ts` & `src/downloads/queue-mutations.ts`),
      `src/lib/settings-schema.ts` & `src/app/api/settings/route.ts` (deklarative Metadaten-Flags exakt für die realen 3 Invalidierungspfade in `route.ts:50-71`: `invalidatesMetadataCache`, `invalidatesSearchSnapshots`, `invalidatesTtlCache`),
      `scripts/tooling/verify-architecture-boundaries.mjs` (`PRIVATE_SOURCE_MODULE_RE` dynamisch aus Unterverzeichnissen von `<ROOT>/src/sources/` ableiten),
      `scripts/test/verify-matrix-self-check.mjs` (Case F Zeilen 489–506 um das reale Verzeichnis `src/sources/arte/index.ts` ergänzen + synthetischen 8.-Sender-Test `src/sources/foo/internal.ts` hinzufügen!).
  - **Umsetzung:**
    1. XML-Escape/Decode (`src/lib/xml.ts`), `parseAliases`
       (`src/lib/title-search-terms.ts`) und `removeEmptyJobDirectory`
       (`src/lib/download-paths.ts`) auf je einen bestehenden, gerouteten
       kanonischen Owner konsolidieren (0 ungeroutete 10-LOC-Hilfsdateien!).
    2. `SETTING_DEFINITIONS` um die 3 real genutzten Invalidierungs-Flags
       (`invalidatesMetadataCache?: boolean`, `invalidatesSearchSnapshots?: boolean`,
       `invalidatesTtlCache?: boolean`) erweitern und die hartkodierten
       Schlüssel-Abfragen in `src/app/api/settings/route.ts:50-71` vollständig
       darauf umstellen.
    3. `scripts/tooling/verify-architecture-boundaries.mjs` so umstellen, dass
       alle Unterverzeichnisse unter `<ROOT>/src/sources/` dynamisch als
       private Sendermodule gesperrt werden, und Case F in
       `scripts/test/verify-matrix-self-check.mjs:489-506` synchron anpassen
       (inkl. Beweis, dass ein neu angelegter 8. Ordner `src/sources/foo/internal.ts`
       sofort ohne Regex-Edit gesperrt wird).
  - **Erhaltener Vertrag & Ausschlüsse:** Keine Verschiebung von
    `scripts/database-config.mjs` oder `scripts/create-prisma-client.mjs`
    (`PROTECTED_RUNTIME_SCRIPTS`). `src/lib/xml.ts` bleibt Node-frei.
  - **Binäre Abnahme & Gates:**
    - Kausale Unit-Tests in `src/lib/xml.test.ts` (inkl. numeric/hex entities
      & XML-Attribut-Escaping), Settings-Invalidierungstests (jedes Flag löst
      exakt den deklarierten Cache-Reset aus) und `verify-matrix-self-check.mjs`
      (Case F + synthetischer 8. Senderordner grün).
    - Gates: `./scripts/pf check` (inkl. `architecture.guard`,
      `matrix.self-check`, `code.dead-code`),
      `./scripts/pf test --tier fast --tier contract --strict`,
      `./scripts/pf test --suite database.postgresql --strict` (CI / PG-Dev-Host).

- [x] **P4.5 — Canary- & PostgreSQL-Container-Smoke-Erweiterung** _(Gate G2 `schedule:`-Cron zurückgestellt 2026-12-27 — rein `workflow_dispatch`)_
  - **Abhängigkeit:** `P1.5, P2.1, P3.4, P4.4` (PG-Container-Smoke prüft TLS-`auto-migrate`, neue PG-Migration und `database.provider === "postgresql"`, und koordiniert `verify-matrix-self-check.mjs`).
  - **Zielowner & Dateien/Symbole:**
    - `src/sources/canary.ts` & `src/sources/canary.test.ts` (gebundener `yt-dlp`-Binary- & YouTube-Extractor-Smoke),
      `scripts/ci-pg-container-smoke.sh` (neu: kompakter Runner-Container-Boot mit `PINGUFUNK_AUTO_MIGRATE=1` gegen temporäres PG 18 — ergänzt das bestehende `scripts/postgresql-container-smoke.sh`, das den vollständigen One-Shot-Migrator-/TLS-/Rollback-Pfad testet),
      `scripts/run-integration-suites.sh` (Ausführung von `ci-pg-container-smoke.sh` unter `SUITE == all || SUITE == database`),
      `.forgejo/workflows/integration.yml`,
      `test-matrix/domains/ci-container.json`,
      `test-matrix/runtime-budgets.json` (falls neue Suite ergänzt wird),
      `scripts/test/verify-matrix-self-check.mjs`,
      `scripts/test/verify-ci-workflows.mjs`,
      `docs/development/testing-and-ci.md`.
  - **Umsetzung:**
    1. `src/sources/canary.ts` um einen gebundenen `yt-dlp`-Health-Check
       ergänzen (Version + optionaler gebundener YouTube-Metadaten-Check mit
       klarer Timeout-/Fehler-Klassifizierung, niemals in Standard-`ci.yml`!).
    2. `scripts/ci-pg-container-smoke.sh` anlegen, das im CI-/Dev-Host-Umfeld
       den gebauten Runner-Container gegen ein temporäres PostgreSQL-18-Ziel
       mit `PINGUFUNK_AUTO_MIGRATE=1` startet, `/api/health?mode=ready`,
       `/api/system` (`database.provider === "postgresql"`), Newznab-Caps,
       Neustart-Persistenz und `SIGTERM (143)` prüft und alle temporären
       Container/Volumes im `trap cleanup EXIT` restlos entfernt. Über
       `scripts/run-integration-suites.sh` in `.forgejo/workflows/integration.yml`
       und `test-matrix/domains/ci-container.json` verdrahten.
    3. **Gate G2 (Cron) — zurückgestellt (2026-12-27):** Kein
       `schedule:`-Cron-Workflow in `.forgejo/workflows/`; `integration.yml`
       bleibt rein `workflow_dispatch`-gesteuert und
       `scripts/test/verify-ci-workflows.mjs` behält das `schedule:`-Verbot
       unverändert bei.
  - **Erhaltener Vertrag & Ausschlüsse:** `ci.yml` bleibt schnell und
    netzwerkfrei (kein `canary-sources` in Standard-CI!). Niemals lokale
    Container auf macOS starten (`2026-11-01`).
  - **Binäre Abnahme & Gates:**
    - `src/sources/canary.test.ts` testet den neuen `yt-dlp`-Canary-Pfad
      (Erfolg, fehlende Binary, Timeout) ohne echte Live-Requests;
      `verify-ci-workflows.mjs` und `verify-matrix-self-check.mjs` grün;
      `scripts/ci-pg-container-smoke.sh` besteht `bash -n` und (in Forgejo CI
      `integration.yml` bzw. auf freigegebenem Dev-Host) einen echten Lauf.
    - Gates: `./scripts/pf check`,
      `./scripts/pf test --suite ci.workflows --suite matrix.self-check --strict`,
      `./scripts/pf test --tier fast --tier contract --strict`.

- [x] **P4.6 — Dokumentations-Synchronisation, Gesamtabnahme & Vertragsabschluss**
  - **Abhängigkeit:** alle Pakete `P1.1`–`P4.5`.
  - **Zielowner & Dateien/Symbole:**
    - `docs/operations/{configuration,database,deployment,reverse-proxy,troubleshooting}.md`,
      `SECURITY.md`,
      `docs/development/{api-reference,architecture,testing-and-ci}.md`,
      `README.md`, `README.de.md` (sofern nutzerrelevante Env-/Feature-Änderungen),
      `todo/production-excellence-and-ux-polish.md` (Status-Banner `AKTIV` → `ABGESCHLOSSEN`),
      `AGENTS.md` (Abgeschlossene Vorgängerverträge um `todo/production-excellence-and-ux-polish.md` ergänzen).
  - **Umsetzung:**
    1. Vollständigen Drift-Abgleich aller Betriebs- und Entwicklungs-Docs gegen
       den umgesetzten Stand durchführen (insbesondere `PINGUFUNK_YTDLP_PATH`,
       PG-`md5`-URL-Indizes & `fillfactor = 80`, `database.provider` in
       `/api/system`, Entfernung von `download.enableHLS`, Proxy-/Auth-Vertrag
       und `ci-pg-container-smoke.sh`).
    2. Alle verbleibenden Produktgates einmalig geschlossen auf dem Endstand
       verifizieren (bzw. unveränderte grüne Evidenz ehrlich ausweisen) und
       temporäre Prüfreste (Screenshots, Traces, Logs) vollständig entfernen
       (`2026-11-16`).
    3. Status-Banner dieses Dokuments von `Status: AKTIV` auf
       `Status: ABGESCHLOSSEN` umstellen, `AGENTS.md` aktualisieren und den
       Abschluss-Commit direkt auf `origin/main` pushen (`2026-12-05`).
  - **Erhaltener Vertrag & Ausschlüsse:** Kein automatisches Live-Deployment
    und kein automatischer GitHub-Release ohne separate Freigabe.
  - **Binäre Abnahme & Gates:**
    - Alle Checkboxen `P1.1`–`P4.5` sind `[x]`, `docs.guard` meldet 0 Drift,
      `./scripts/pf check`, `./scripts/pf test --tier fast --tier contract --strict`,
      `./scripts/pf test --suite quality.coverage --strict`,
      `./scripts/pf test --suite database.postgresql --strict` (CI / PG-Dev-Host)
      und `./scripts/pf build` sind grün; `git status` ist sauber und `origin/main`
      synchron.

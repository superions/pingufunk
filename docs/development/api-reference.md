# HTTP-API-Referenz (alle 34 Endpunkte)

Pingufunk stellt genau **34 Next.js-App-Router-API-Routen** unter
`src/app/api/**/route.ts` bereit — klar getrennt in externe Arr-Schnittstellen
(Newznab & SABnzbd), System-/Betriebs-Endpunkte und interne Web-UI-APIs.

---

## 1. Sicherheits-, Auth- & Fehler-Verträge

| Schutzschicht                  | Owner                                         | Geltungsbereich & Verhalten                                                                                                                                                                                                          |
| ------------------------------ | --------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **Web-UI-Authentifizierung**   | `src/proxy.ts`, `src/lib/ui-auth.ts`          | Optional über `PINGUFUNK_UI_PASSWORD(_FILE)`. Schützt alle UI-APIs (`401`); Fehlkonfiguration → `503`. Ausgenommen: `/api`, `/api/download`, `/api/newznab*`, `/api/health`, `/api/auth/*`.                                          |
| **Arr-API-Key-Schutz**         | `src/lib/api-key-auth.ts`                     | Optional über `PINGUFUNK_API_KEY(_FILE)` (`apikey` Query/Form oder `X-Api-Key`-Header) auf Newznab und SABnzbd. Fehlkonfiguration → `503`.                                                                                           |
| **Origin-/Host-CSRF-Guard**    | `src/lib/csrf-guard.ts`                       | Standardmäßig aktiv auf allen mutierenden Web-UI- und SAB-Endpunkten (Cross-Site → `403`). Direkte CLI-/Arr-Calls ohne Browser-Origin bleiben erlaubt.                                                                               |
| **Expliziter Schreibschalter** | `src/lib/write-gate.ts`                       | `PINGUFUNK_WRITES_ENABLED=0` blockiert alle schreibenden Mutationen und Syncs mit `503`. Read-Only-`POST`-Diagnosen (`match-explain`, `rulesets/test`, `proxy-test`, `test-connection`, `settings/import?dryRun=1`) bleiben erlaubt. |
| **Fehler-Antworten**           | `src/lib/api-handler.ts`, `src/lib/errors.ts` | UI-APIs nutzen `withApiHandler` + `PingufunkError` (redaktiertes JSON `{ error }`). Newznab liefert `<error code="100\|200\|201\|202\|203\|300\|900"/>`; SABnzbd liefert `{ status: false, error }`.                                 |

---

## 2. Externe Arr- & Protokoll-Endpunkte (5 Routen)

| Pfad                             | Methoden      | Auth-Schicht                                 | CSRF (mut.)          | Write-Gate          | Zweck & Besonderheiten                                                                                                                                                                                |
| -------------------------------- | ------------- | -------------------------------------------- | -------------------- | ------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `/api/newznab`                   | `GET`         | Optional API-Key (`t=caps` öffentlich)       | Nein (Read)          | Nein                | Haupt-Newznab-Indexer (`t=caps`, `tvsearch`, `movie`, `search`, `get`, `details`). Zustandslose Deflate-Tokens.                                                                                       |
| `/api/newznab/api`               | `GET`         | Optional API-Key (`t=caps` öffentlich)       | Nein (Read)          | Nein                | Direkter Re-Export von `/api/newznab` (Sonarr/Radarr hängen `/api` automatisch an).                                                                                                                   |
| `/api/newznab/fake_nzb_download` | `GET`         | Optional API-Key                             | Nein (Read)          | Nein                | Abwärtskompatibler NZB-Download-Endpunkt (gleicher Token-/Base64-Decoder wie `t=get`, `Cache-Control: no-store`).                                                                                     |
| `/api`                           | `GET`, `POST` | Optional API-Key (`mode=version` öffentlich) | Ja (mut. GET & POST) | Ja (bei Mutationen) | SABnzbd-kompatibler Download-Client (`version`, `get_config`, `get_cats`, `fullstatus`, `queue`, `history`, `pause`, `resume`, `config`, `addfile`, `addurl`). Unterstützt `X-Pingufunk-Enqueue-Key`. |
| `/api/download`                  | `GET`, `POST` | Optional API-Key (`mode=version` öffentlich) | Ja (mut. GET & POST) | Ja (bei Mutationen) | Historischer Alias für denselben SABnzbd-Handler wie `/api`.                                                                                                                                          |

---

## 3. System-, Betriebs- & Diagnose-Endpunkte (9 Routen)

| Pfad                             | Methoden      | Auth-Schicht | CSRF        | Write-Gate       | Zweck & Besonderheiten                                                                                                               |
| -------------------------------- | ------------- | ------------ | ----------- | ---------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| `/api/health`                    | `GET`         | Öffentlich   | Nein        | Nein             | `?mode=live` (Prozess lebt) und `?mode=ready` (DB erreichbar, `200` / `503`).                                                        |
| `/api/metrics`                   | `GET`         | UI-Auth      | Nein        | Nein             | Prometheus-Textformat (`text/plain; version=0.0.4`, `Cache-Control: no-store`) mit strikt fixen Low-Cardinality-Labels.              |
| `/api/system`                    | `GET`         | UI-Auth      | Nein        | Nein             | Backend, Schema, Katalog-Anzahl, Worker-Lease, FFmpeg/yt-dlp-Fähigkeiten.                                                            |
| `/api/system/orphans`            | `GET`, `POST` | UI-Auth      | Ja (`POST`) | Ja (`POST`)      | Read-Only-Scan nach verwaisten Dateien (> 10 Min) und bestätigte Einzel-Löschung per `POST`.                                         |
| `/api/diagnostics`               | `GET`         | UI-Auth      | Nein        | Nein             | Letzte 100 redaktierte Aktivitäten aus dem In-Memory-Ringpuffer.                                                                     |
| `/api/diagnostics/[id]`          | `GET`         | UI-Auth      | Nein        | Nein             | Korrelations-Entscheidungsbericht per UUID (`400` bei ungültiger UUID/Query, `404` abgelaufen/unbekannt, `Cache-Control: no-store`). |
| `/api/diagnostics/match-explain` | `POST`        | UI-Auth      | Ja          | Nein (Read-Only) | Schreibfreier Dry-Run-Match-Debugger für Serien (`tvdbId`) und Filme (`tmdbId`).                                                     |
| `/api/events`                    | `GET`         | UI-Auth      | Nein        | Nein             | Server-Sent Events (`text/event-stream`, `X-Accel-Buffering: no`, 20-s-Heartbeat, max. 32 Clients).                                  |
| `/api/providers`                 | `GET`         | UI-Auth      | Nein        | Nein             | Deklarative Provider-Karten-Übersicht aller Sendermodule aus `src/sources/registry.ts`.                                              |

---

## 4. Web-UI-Authentifizierung (3 Routen)

| Pfad                | Methoden | Auth-Schicht        | CSRF | Write-Gate | Zweck & Besonderheiten                                                                                                       |
| ------------------- | -------- | ------------------- | ---- | ---------- | ---------------------------------------------------------------------------------------------------------------------------- |
| `/api/auth/session` | `GET`    | Öffentlich (Status) | Nein | Nein       | Liefert `{ enabled, authenticated, status }` (`status`: `"missing" \| "present" \| "invalid"`; `503` bei Fehlkonfiguration). |
| `/api/auth/login`   | `POST`   | Öffentlich (Login)  | Ja   | Nein       | Prüft `PINGUFUNK_UI_PASSWORD(_FILE)` mit Rate-Limit und setzt `HttpOnly`/`SameSite=Lax` HMAC-Cookie.                         |
| `/api/auth/logout`  | `POST`   | Öffentlich          | Ja   | Nein       | Löscht das Session-Cookie (`Max-Age=0`).                                                                                     |

---

## 5. Downloads, Suche, Bestand, Katalog & Rulesets (11 Routen)

| Pfad                              | Methoden                | Auth-Schicht | CSRF                                    | Write-Gate                  | Zweck & Besonderheiten                                                                                                                                                                                           |
| --------------------------------- | ----------------------- | ------------ | --------------------------------------- | --------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `/api/downloads`                  | `GET`, `POST`           | UI-Auth      | Ja (`POST`)                             | Ja (`POST`)                 | Dedizierte Web-UI-Download-API (entkoppelt von `PINGUFUNK_API_KEY`): paginierte Queue/History inkl. `transport`-Lane, `pause`, `resume`, `priority`, `change_cat`, `delete`, `retry`, `retry_failed`, `enqueue`. |
| `/api/downloads/[id]/diagnostics` | `GET`                   | UI-Auth      | Nein                                    | Nein                        | Job-Diagnose per UUID (`400` bei ungültiger UUID/Query, `404` unbekannt, `Cache-Control: no-store`).                                                                                                             |
| `/api/search`                     | `GET`                   | UI-Auth      | Nein                                    | Nein                        | Konsolidierte Web-UI-Suche (Serien & Filme) mit gecachten `SourceEnrichment`-Fakten und `channel`-Filter.                                                                                                        |
| `/api/shows`                      | `GET`                   | UI-Auth      | Nein                                    | Nein                        | Historisch zwischengespeicherte `TvdbSeries`-Einträge inkl. Episodenzähler.                                                                                                                                      |
| `/api/inventory`                  | `GET`                   | UI-Auth      | Nein                                    | Nein                        | Gesuchter Arr-Bestand × Katalog × `SourceEnrichment` inkl. `?expiringWithinDays=1..90`, `match_blocked` sowie schlankem `?mode=targets` (ohne Katalogabfragen für `/logs`).                                      |
| `/api/inventory/sync`             | `GET`, `POST`           | UI-Auth      | Ja (`POST`)                             | Ja (`POST`)                 | Status und manueller Read-Only-Sync des Sonarr-/Radarr-Snapshots.                                                                                                                                                |
| `/api/catalogue/sync`             | `GET`, `POST`           | UI-Auth      | Ja (`POST`)                             | Ja (`POST`)                 | Status und manueller Katalog-Sync (`mode: "auto" \| "full" \| "diff"`, optional `force: true` zur Umgehung von Conditional-GET `If-None-Match`/`If-Modified-Since`; `502` bei Upstream-Fehler).                  |
| `/api/cache`                      | `GET`, `DELETE`         | UI-Auth      | Ja (`DELETE`)                           | Nur bei `?scope=enrichment` | Enrichment-Gesundheit pro Sender und gezieltes Leeren (`?scope=enrichment&sourceModule=…`; ohne Query leert nur In-Memory-Caches auch im Lesemodus).                                                             |
| `/api/rulesets`                   | `GET`, `POST`, `DELETE` | UI-Auth      | Ja (`POST`/`DELETE`)                    | Ja (`POST`/`DELETE`)        | CRUD für benutzerdefinierte Matching-Rulesets (optional `?includeBundled=1` inkl. gebündelter Vorlagen) mit ReDoS-Prüfung und globaler Cache-Invalidierung.                                                      |
| `/api/rulesets/test`              | `POST`                  | UI-Auth      | Ja                                      | Nein (Read-Only)            | Schreibfreier Katalog-Dry-Run (inkl. lokaler Snapshot-Episodenauflösung bei `tvdbId`) sowie Muster-Vorschlag (`mode: "suggest"`) mit ReDoS-Prüfung.                                                              |
| `/api/youtube/catalogue`          | `GET`, `POST`           | UI-Auth      | Ja (`POST`, `X-Pingufunk-Catalogue: 1`) | Ja (`POST`)                 | Snapshot, paginiertes Inventar, URL-Inspektion (`inspect`), optimistisches Speichern (`revision`) und Scan-Steuerung (CSRF wird vor Write-Gate geprüft).                                                         |

---

## 6. Einstellungen, Backup & Verbindungstests (6 Routen)

| Pfad                            | Methoden                | Auth-Schicht | CSRF                 | Write-Gate             | Zweck & Besonderheiten                                                                                                                                                                                                                                                                            |
| ------------------------------- | ----------------------- | ------------ | -------------------- | ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `/api/settings`                 | `GET`, `POST`, `DELETE` | UI-Auth      | Ja (`POST`/`DELETE`) | Ja (`POST`/`DELETE`)   | Liest/speichert/setzt validierte `SETTING_DEFINITIONS` zurück (`DELETE ?key=…`). Liefert 6 Status-Header (`X-Pingufunk-Invalid-Settings`, `X-Pingufunk-Writes-Enabled`, `X-Pingufunk-Arr-Credentials`, `X-Pingufunk-Api-Key-Status`, `X-Pingufunk-Ui-Auth-Status`, `X-Pingufunk-Webhook-Status`). |
| `/api/settings/export`          | `GET`                   | UI-Auth      | Nein                 | Nein                   | Geheimnisfreies Konfigurations-Backup (`pingufunk_config_v1`: Settings, Rulesets, YouTube-Register).                                                                                                                                                                                              |
| `/api/settings/import`          | `POST`                  | UI-Auth      | Ja                   | Ja (außer `?dryRun=1`) | Validiert und importiert `pingufunk_config_v1` atomar in einer Prisma-Transaktion (`?mode=merge` Standard oder `?mode=replace` zum Entfernen fehlender nicht-geheimer Settings/Rulesets); `?dryRun=1` arbeitet schreibfrei.                                                                       |
| `/api/settings/test-connection` | `POST`                  | UI-Auth      | Ja                   | Nein (Read-Only)       | Serverseitiger 5-s-Verbindungstest (`sonarr`, `radarr`, `tvdb`, `tmdb`, `srgssr`) mit redaktierter Antwort.                                                                                                                                                                                       |
| `/api/proxy-test`               | `GET`, `POST`           | UI-Auth      | Ja (`POST`)          | Nein (Read-Only)       | Prüft `yt-dlp`-Verfügbarkeit (`GET`) und optionalen Streaming-Proxy (`POST`), auch im Lesemodus nutzbar.                                                                                                                                                                                          |
| `/api/notifications/test`       | `POST`                  | UI-Auth      | Ja                   | Nein (Read-Only)       | Sendet einen SSRF-geschützten Test-Webhook (`redirect: "error"`, 5-s-Timeout) an das konfigurierte Ziel.                                                                                                                                                                                          |

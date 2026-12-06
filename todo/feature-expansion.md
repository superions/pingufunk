# Pingufunk: Funktionsausbau — Quellen-Parität, UI-Self-Service, Hygiene & Medien-Features (Phasen-TODOs)

Gültig gegen den jeweils aktuellen Stand von `origin/main` (bewusst ohne
festgeschriebene Commit-SHAs).

Dieses Dokument ist der **aktive ausführbare Phasenvertrag** für den
Funktionsausbau von Pingufunk nach dem erfolgreichen Abschluss von
Architektur-Umbau (`todo/architecture-overhaul.md`), Release-Hardening
(`todo/release-hardening.md`), erstem Produktausbau (`todo/product-evolution.md`)
und Homelab-Rollout (`A6.1`/`R5.1`).

---

## Gemeinsame Leitlinien, Nutzerentscheidungen und Abnahmepolitik

- **Bestätigte Nutzerentscheidungen (2026-12-06):**
  - **Aktive Homelab-Nutzung von ORF und YouTube:** Sowohl das native
    ORF-ON-Sendermodul (`F1.3`) als auch der vollständige YouTube-Ausbau (`F4.2`)
    sind produktiv genutzte Kernfunktionen, keine Randfeatures.
  - **Genehmigter Gesamtumfang:** Alle 4 Phasen (`F1.1`–`F4.4`) inklusive
    Bandbreiten-Limit & Zeitfenster (`F4.1`), vollständigem YouTube-Ausbau
    (`F4.2`), ARD-Dual-Audio (`F4.3`) und erweiterten Webhook-Presets (`F4.4`).
  - **Bewusste Ausschlüsse (KISS & empirisch geprüft):**
    - **Kein** SRF-Dual-Audio (SRF-HLS-Manifeste führen keine fremdsprachige
      OV-Tonspur) und **kein** `RTS`/`RSI`/`RTR`-Ausbau.
    - **Kein** `/api/metrics`- oder Prometheus-Endpunkt und **kein**
      Multi-Arch-Container-Build (`linux/arm64` bleibt ausgeschlossen).
    - **Keine** fest einkodierten Sender-API-Secrets oder obfuskierten
      API-Salts im Quellcode (ORF nutzt ausschließlich öffentliches
      `on.orf.at`-JSON-LD + HLS-Manifeste; SRF nutzt öffentliche `il.srgssr.ch`-
      Metadaten + optionales OAuth nur für Live-Suche).
- **KISS & Verantwortlichkeitsgrenzen:**
  - Pingufunk verantwortet ausschließlich **Suche, Metadaten-/Quellen-Anreicherung
    und Download**. Sonarr, Radarr und Prowlarr bleiben alleinige _Source of
    Truth_ für Bibliotheksbesitz, Qualitätsprofile, Filterung und Import.
  - Keine versteckten Filter im Code: jede optionale Einschränkung (ORF,
    Bandbreiten-Limit, History-Retention, Dual-Audio, Benachrichtigungen) muss
    sichtbar in `/settings` steuerbar sein.
  - Keine destruktiven Hintergrund-Löschungen auf der Platte: automatische
    History-Retention bereinigt ausschließlich Datenbankzeilen; das Löschen
    verwaister Dateien im Orphan-Scanner erfolgt ausschließlich nach expliziter
    Nutzerwahl und Bestätigungsdialog.
- **Architektur-Grenzen & Null-Leichen-Regel:**
  - Strikte 4-Säulen-Grenzen gemäß `scripts/tooling/verify-architecture-boundaries.mjs`
    (`src/sources/**` darf **niemals** `src/catalogue/**` oder `src/inventory/**`
    importieren; `src/services/` bleibt dauerhaft aufgelöst) und 0 Knip-6-Findings
    (`code.dead-code`).
  - Keine Datei über ~450 LOC ohne zwingenden Datentabellen-Grund; neue Logik
    sauber modular schneiden und prägnante englische Inline-Verträge gemäß
    `pingufunk-inline-doc` ergänzen.
- **Dual-Backend-Parität & Migrations-Disziplin (SQLite & PostgreSQL 18 gleichwertig):**
  - Alle 4 Phasen kommen **ohne neue Prisma-Schema-Migration** aus: vorhandene
    Erweiterungspunkte (`SourceEnrichment.extraJson`, `Config["internal.*"]`,
    `SETTING_DEFINITIONS`, abwärtskompatible optionale Felder in `job_spec_v1` /
    `youtubeSelectionSchema`, `GeneratedRuleset`) gezielt nutzen.
  - Jede Persistenz-, Protokoll-, API-, Source- und Worker-Änderung kausal auf
    disposable SQLite **und** disposable PostgreSQL 18 testen (inkl. Negativfällen
    und `PINGUFUNK_WRITES_ENABLED=0`; niemals Live-Netzwerkzugriffe auf Sender
    oder Arr-Instanzen in Tests — ausschließlich sanitisierte synthetische
    Fixtures).
- **Secret-, CSRF- & SSRF-Schutz:**
  - Alle Secrets ausschließlich serverseitig via `*_FILE`/Env; automatische
    Redaktion im Logger und vollständiger Ausschluss aus `/api/settings` und
    `pingufunk_config_v1`-Backups (`src/lib/config-backup.ts`).
  - Alle neuen mutierenden Web-UI-Routen (`POST`/`PUT`/`DELETE`) erzwingen
    `checkCsrfOrigin(request)` und `writesEnabled()` (`503` im Wartungsmodus).
  - Alle externen Metadaten-Abrufe nutzen strikte HTTPS-Host-Grenzen,
    `redirect: "error"`, Byte-Caps (`readBoundedProviderJson` /
    `readBoundedProviderBytes`) und `AbortSignal`-Timeouts; Medien-CDNs bleiben
    frei von brüchigen Host-Allowlists.
- **Arbeitsbranch, Push- & Verifikationsregeln:**
  - Direkt auf `main` arbeiten; abgeschlossene, grün verifizierte Checkpoints in
    kleinen englischen Conventional Commits sofort auf `origin/main` pushen und
    auf `dev-01` (`/home/roekvar/dev/pingufunk`) per `git pull --ff-only origin main`
    nachziehen.
  - Verbindliche Gates pro Paket auf `dev-01`: `./scripts/pf check`,
    `./scripts/pf test --tier fast --tier contract --strict`,
    `./scripts/pf test --suite database.postgresql --strict`, `./scripts/pf build`
    sowie bei UI-Änderungen Desktop-only Visual QA (`pingufunk-visual-qa`:
    Maus für Klicks/Navigation, Tastatur nur für Texteingaben, Matched-Screenshots,
    0 Konsolen- und 0 Netzwerkfehler; keine Mobil-/Gerätechecks).
  - Lebende Doku (`docs/architecture.md`, `docs/providers.md`, `README.md`,
    `README.de.md`) und `test-matrix/domains/*.json` im selben Cutover pflegen.
  - Planfreigabe ersetzt keine Produktions-Rollout-, Live-Grab- oder
    Dateilösch-Freigabe im Homelab.
- **Umsetzungsregel:** Beginn beim ersten offenen Punkt auf dem gewählten
  Abhängigkeitspfad. Ein Punkt wird erst `[x]`, wenn Producer, Consumer, Tests,
  `test-matrix/` und Doku gemeinsam aktualisiert, ohne offene Review-Findings
  geprüft und alle Gates grün verifiziert sind.

### Phasen-Übersicht und Abhängigkeiten

1. **Phase 1 — Sendermodule auf Voll-Parität (`F1.1`–`F1.4`):**
   ARD strukturierte Untertitel & HLS-Fallback (`F1.1`), SRF öffentliches
   `SourceEnrichment` via `il.srgssr.ch` (`F1.2`), natives ORF-ON-Modul &
   `(ÖGS)`-Gebärdensprache-Erkennung (`F1.3`), ARTE-Bereinigung der toten
   Live-`mediathekviewweb.de`-Funktion (`F1.4`). _Alle 4 Punkte sofort und
   unabhängig parallel startbar._
2. **Phase 2 — Web-UI-Self-Service & Transparenz (`F2.1`–`F2.4`):**
   `/shows` Episoden-Drilldown + 1-Klick-Deep-Link in die Match-Diagnose (`F2.1`),
   `/search` Sender-Filter, gecachte `SourceEnrichment`-Badges &
   Kategorie-Auswahl (`F2.2`), `/rulesets` interaktiver Editor + Neuanlage +
   Katalog-Dry-Run (`F2.3`), `/downloads` Bulk-History-Aktionen (`F2.4`).
   _Unabhängig von Phase 1 startbar; `F2.1` & `F2.2` profitieren direkt von den
   neuen Ablaufdaten und Untertitel-Fakten aus Phase 1._
3. **Phase 3 — Download-Hygiene, MKV-Metadaten & Sync-Alarme (`F3.1`–`F3.3`):**
   Sidecar-`.srt`-Cleanup-Fix + konfigurierbare History-Retention +
   Read-Only-Orphan-Scanner (`F3.1`), verlustfreie MKV-Container-Metadaten
   (`F3.2`), Webhook-Alarm bei wiederholten Katalog-/Arr-Sync-Störungen (`F3.3`).
   _Unabhängig startbar._
4. **Phase 4 — Bandbreiten-Steuerung, YouTube-Ausbau, ARD-Dual-Audio & Webhook-Presets (`F4.1`–`F4.4`):**
   Globales Bandbreiten-Limit & Zeitfenster inkl. SABnzbd-`speedlimit` (`F4.1`),
   vollständige YouTube-Modernisierung — Cinemascope-Buckets, VP9/AV1,
   `LanguagePolicy` & manuelle Untertitel (`F4.2`), ARD-Dual-Audio über die
   kleinste OV-MP4-Rendition (`F4.3`, _benötigt `F1.1` und `F3.2`/`F4.1` für
   sauberen Single-Pass-MKV- & Throttled-Transfer-Pfad_), erweiterte
   Webhook-Presets für Discord, Telegram & Pushover (`F4.4`, _empfohlen nach
   `F3.3`, damit `sync.failed` direkt in allen 6 Formaten abgedeckt ist_).
   _`F4.1` und `F4.2` sind unabhängig sofort startbar._

---

## Phase 1 — Sendermodule auf Voll-Parität (`ARD`, `SRF`, `ORF`, `ARTE`)

Ziel: ARD, SRF und ORF auf dasselbe Qualitäts- und Faktendaten-Niveau wie ZDF
und ARTE heben (Ablaufdaten, strukturierte Untertitel, Geoblock-/Sperrflags,
HLS-Auflösung, `(ÖGS)`-Erkennung) und die letzte ungenutzte
`mediathekviewweb.de`-Altlast aus `src/sources/arte/` entfernen.

- [ ] **F1.1 — ARD-Sendermodul: Strukturierte Page-Gateway-Untertitel & schlanker HLS-Fallback.**

  - **Voraussetzung:** keine (sofort startbar).
  - **Owner:** `src/sources/ard/index.ts`,
    `src/sources/ard/ard-cdn-evidence.test.ts`, `src/sources/sources.test.ts`,
    `tests/integration/sources-enrichment-runtime.test.ts`, `docs/providers.md`.
  - **Umsetzung:**
    1. **Strukturierte ARD-Untertitel (`src/sources/ard/index.ts`):**
       - `widgetSchema` um `mediaCollection.embedded.subtitles` erweitern
         (`kind?: string`, `languageCode?: string`,
         `sources: Array<{ kind?: string; url: string }>`).
       - Sichere HTTPS-Untertitelspuren extrahieren (bevorzugt `webvtt` bzw.
         `ebutt`, Sprache per `normalizeLanguageIso639_2`, HoH/SDH-Erkennung
         bei `kind`-Hinweisen auf Hörgeschädigte), mit optionalem
         `item.url_subtitle`-Fallback dedupliziert zusammenführen und in
         `SourceFacts` (`subtitleTracks`, `subtitleLanguages`, `subtitleLanguage`,
         `extraJson.subtitleTracks`) sowohl in `enrich` als auch in
         `enrichRenditions` ausliefern.
    2. **Schlanker HLS-Fallback & `resolveStream` (`src/sources/ard/index.ts`):**
       - Neben primären progressiven `video/mp4`-Slots auch ARD-HLS-Einträge
         (`mimeType === "application/vnd.apple.mpegurl"` oder `.m3u8`-URL) über
         den gemeinsamen Parser `src/lib/hls-manifest.ts` auswerten (Auflösung,
         `bandwidthBps`, `audios`-Fassungstrennung), `supportsStreaming: true`
         setzen und `resolveStream(url, ctx)` für ARD-`.m3u8`-Streams ergänzen.
       - Bestehende ARD-Invarianten strikt erhalten: `availableTo: null` /
         `mediaCollection: null` / Block-Flags (`blockedByFsk`, `geoblocked`,
         `blockedByLoginOnly`) ohne Crash, `origLang=de` niemals als `OV`, keine
         CDN-Host-Allowlists.
  - **Abnahme:** Kausale Unit- und Dual-Backend-Integrationstests (SQLite +
    PostgreSQL 18) mit synthetischen ARD-Fixtures belegen: (a) `ebutt`/`webvtt`-
    Untertitel aus `mediaCollection.embedded.subtitles` werden in
    `SourceEnrichment.extraJson.subtitleTracks` persistiert und beim Readback
    hydriert; (b) ein ARD-Eintrag mit reinem `.m3u8`-Slot wird sauber mit
    Auflösung, Sprache und `availableUntil` angereichert und über
    `resolveSourceStream` aufgelöst; (c) bestehende progressive MP4-Fixtures,
    `origLang=de` und Block-Flags bestehen unverändert. Gates:
    `./scripts/pf check`, `./scripts/pf test --tier fast --tier contract --strict`,
    `./scripts/pf test --suite database.postgresql --strict`.

- [ ] **F1.2 — SRF-Sendermodul: Öffentliches `SourceEnrichment` (`validTo`, `blockReason`, `subtitleList`, 1080p-HLS) über `il.srgssr.ch`.**

  - **Voraussetzung:** keine (parallel zu `F1.1` startbar).
  - **Owner:** `src/sources/srf/client.ts`, `src/sources/srf/index.ts`,
    `src/sources/srf/srf.test.ts` (neu), `src/sources/sources.test.ts`,
    `tests/integration/sources-enrichment-runtime.test.ts`,
    `test-matrix/domains/catalogue-sources.json`, `docs/providers.md`,
    `docs/architecture.md`.
  - **Umsetzung:**
    1. **URN-Extraktion aus Filmliste & `srgssr:` (`src/sources/srf/index.ts`):**
       - Neben `srgssr:urn:srf:video:...` auch `?urn=urn:srf:video:<id>` aus
         `item.url_website` (`https://www.srf.ch/play/tv/...`) strikt validiert
         parsen.
    2. **Öffentliche SRG-SSR-Integration-Layer-Auflösung ohne OAuth-Zwang (`src/sources/srf/client.ts`):**
       - Neue Funktion `fetchPublicSrfComposition(urn, budget, signal)` gegen
         `https://il.srgssr.ch/integrationlayer/2.0/srf/mediaComposition/video/<id>.json?onlyChapters=true`
         mit striktem SSRF-Check (ausschließlich `https://il.srgssr.ch`,
         `redirect: "error"`, Byte-Cap `2 MiB` via `readBoundedProviderJson`,
         Zod-Schema für `chapterList`: `validFrom`, `validTo`, `blockReason`,
         `subtitleList`, `resourceList`).
       - Live-SRG-SSR-Suche (`searchSrfItems`) nutzt weiterhin explizit
         konfigurierte OAuth-Credentials (`api.srgssr.consumerKey`/`Secret`);
         Filmlisten-SRF-Enrichment und `resolveStream`-Fallback funktionieren
         dank `il.srgssr.ch` auch ohne Developer-Account!
    3. **Vollständige SRF-Fakten & HLS-Inspektion (`src/sources/srf/index.ts`):**
       - Bei `blockReason` (`GEOBLOCK`, `LEGAL`, `AGERATING_18`, `AGERATING_12`,
         `STARTDATE`, `ENDDATE`) fail-closed `status: "unavailable"` liefern und
         `recordDecision("availability", "rights_expired", "unavailable")`
         setzen.
       - `validTo` → `availableUntil` + `SourceAvailability` (`declared_rights`),
         `subtitleList` (`VTT`/`TTML`) + HLS-`#EXT-X-MEDIA:TYPE=SUBTITLES`
         `CHARACTERISTICS` (HoH/SDH) + Filmlisten-`url_subtitle` →
         `SourceSubtitleTrack[]` in `SourceEnrichment.extraJson.subtitleTracks`.
       - HLS-Master-Manifest über `src/lib/hls-manifest.ts` für verifizierte
         `width`/`height` (inkl. `1920×1080`) und `bandwidthBps` auswerten;
         bestätigte deutsche Tonspur als `audioLanguage: "de"` speichern.
       - `src/sources/srf/srf.test.ts` in `test-matrix/domains/catalogue-sources.json`
         (`sources.unit`) aufnehmen.
  - **Abnahme:** Kausale Unit- und Dual-Backend-Integrationstests (SQLite +
    PostgreSQL 18) ohne Live-Netzwerk belegen: (a) SRF-Filmlisten-Item mit
    `?urn=...` wird ohne OAuth-Credentials über `il.srgssr.ch` angereichert
    (`validTo` → `availableUntil`, `subtitleList` VTT/TTML + HoH-Flag,
    `1920×1080`, `bandwidthBps`); (b) `blockReason: "GEOBLOCK"` bzw.
    `"ENDDATE"` liefert fail-closed `status: "unavailable"`; (c)
    `resolveStream` löst SRF-HLS sowohl mit als auch ohne OAuth-Credentials
    sauber auf; (d) SSRF-/Redirect-/Malformed-Antworten werden fail-closed
    behandelt. Gates: `./scripts/pf check`,
    `./scripts/pf test --tier fast --tier contract --strict`,
    `./scripts/pf test --suite database.postgresql --strict`.

- [ ] **F1.3 — Natives ORF-ON-Sendermodul (`src/sources/orf/`) & `(ÖGS)`-Gebärdensprache-Erkennung.**

  - **Voraussetzung:** keine (parallel zu `F1.1`/`F1.2` startbar).
  - **Owner:** `src/sources/orf/index.ts` (neu), `src/sources/orf/orf.test.ts`
    (neu), `src/sources/types.ts`, `src/sources/modules.ts`,
    `src/sources/generic/index.ts`, `src/lib/language-editions.ts`,
    `src/matching/release-title.ts`, `src/sources/sources.test.ts`,
    `tests/integration/sources-enrichment-runtime.test.ts`,
    `test-matrix/domains/catalogue-sources.json`, `docs/providers.md`,
    `docs/architecture.md`, `README.md`, `README.de.md`.
  - **Umsetzung:**
    1. **Österreichische Gebärdensprache (`ÖGS`) erkennen (`src/lib/language-editions.ts`, `src/matching/release-title.ts`):**
       - `hasSignLanguageEvidence` um `/(?:^|[\s([{._-])(?:ÖGS|OEGS|DGS)(?=$|[\s)\]},._:-])/i`
         und `/österreichische\s+gebärdensprache/i` erweitern; in
         `applyLanguageEdition` `(ÖGS)`/`ÖGS`/`DGS` sauber bereinigen, sodass
         `includeSignLanguage: false` ORF-ÖGS-Varianten zuverlässig ausfiltert.
    2. **Salt-freies ORF-ON-Sendermodul (`src/sources/orf/index.ts`):**
       - `SourceModuleId` um `"orf"` erweitern (7 isolierte Sendermodule:
         `ard`, `zdf`, `arte`, `srf`, `orf`, `youtube`, `generic`), `orfSource`
         in `src/sources/modules.ts` vor `genericSource` registrieren und an das
         bestehende Setting `provider.orf.enabled` anbinden (`isEnabled` /
         `getStatus`).
       - `matches(item)`: greift deterministisch für `^ORF\b/i`-Kanäle sowie
         `https://on.orf.at/video/...`-Website-URLs.
       - **Stufe 1 (Öffentliches `on.orf.at`-JSON-LD — strikt ohne API-Salts/Secrets):**
         SSRF-gesicherter HTTPS-Fetch (`hostname === "on.orf.at"`, ohne
         Port/Credentials, `redirect: "error"`, Byte-Cap `2 MiB`), parst
         `<script type="application/ld+json">` (`VideoObject`: `expires` →
         `availableUntil` + `SourceAvailability`) und prüft fail-closed auf
         DRM-/AT-Geoblock-Hinweise (`"is_drm_protected":true` → `status: "unavailable"`).
       - **Stufe 2 (HLS-Manifest-Inspektion via `src/lib/hls-manifest.ts`):**
         Liest ORF-`.m3u8`-Master-/Media-Playlists für echte `width`/`height`,
         `bandwidthBps` und eingebettete Untertitelspuren (zusammengeführt mit
         Filmlisten-`url_subtitle` als `SourceSubtitleTrack[]`); bei
         HTTP-`403` auf dem Stream (AT-Geoblock von DE-IP) sauber
         `status: "unavailable"` melden statt fehlerhafte Downloads einzureihen.
       - **Stufe 3 (Graceful Degradation):** Bei fehlerhaftem `on.orf.at`-HTML
         bleibt der Eintrag über HLS-Fakten + Filmlisten-Untertitel nutzbar und
         crasht niemals.
       - `genericSource`-Beschreibung auf verbleibende generische Sender (KiKA,
         Phoenix, DW usw.) aktualisieren; `src/sources/orf/orf.test.ts` in
         `test-matrix/domains/catalogue-sources.json` (`sources.unit`) aufnehmen;
         Doku (`docs/providers.md`, `docs/architecture.md`, `README.md`,
         `README.de.md`) auf 7 Sendermodule aktualisieren.
  - **Abnahme:** Kausale Unit- und Dual-Backend-Integrationstests (SQLite +
    PostgreSQL 18) ohne Live-Netzwerk belegen: (a) ORF-HLS-Items werden über
    `orfSource` angereichert (`expires` → `availableUntil`, `1080p`/`720p`,
    `bandwidthBps`, `subtitleTracks`); (b) `(ÖGS)`-Titel werden als
    `signLanguage: true` erkannt und bei Standard-`LanguagePolicy`
    ausgefiltert; (c) DRM-geschützte oder per `HTTP 403` geoblockte ORF-Items
    liefern `status: "unavailable"`; (d) SSRF-Negativfälle (fremde Hosts,
    Redirects, >2-MiB-HTML) schlagen fail-closed fehl; (e) `/api/providers`
    meldet `orf` sauber gemäß `provider.orf.enabled`. Gates:
    `./scripts/pf check`, `./scripts/pf test --tier fast --tier contract --strict`,
    `./scripts/pf test --suite database.postgresql --strict`.

- [ ] **F1.4 — ARTE: Ungenutzte Live-`mediathekviewweb.de`-Funktion (`findArteCatalogueEditions`) bereinigen.**

  - **Voraussetzung:** keine (sofort parallel startbar).
  - **Owner:** `src/sources/arte/player.ts`, `src/sources/arte/index.ts`,
    `docs/providers.md`.
  - **Umsetzung:**
    1. Die ungenutzte Alt-Funktion `findArteCatalogueEditions` samt ihrem
       `queryMediathekView`-Import aus `src/sources/arte/player.ts` und dem
       Re-Export in `src/sources/arte/index.ts` entfernen (0 Aufrufer in `src/`
       und `tests/`; `src/sources/**` importiert damit gar keinen
       `mediathekviewweb.de`-Client mehr und respektiert dauerhaft die
       4-Säulen-Grenze aus `verify-architecture-boundaries.mjs`).
    2. Sicherstellen, dass `resolveArteSeriesEditions`, `arte-consumer.test.ts`
       und `sources.test.ts` vollständig unberührt grün laufen.
  - **Abnahme:** Kein Import von `@/lib/mediathek-client` mehr unter
    `src/sources/**`; `./scripts/pf check` (inkl. `architecture.guard` und
    Knip 6 `code.dead-code`) sowie
    `./scripts/pf test --suite sources.unit --suite catalogue.sqlite --strict`
    grün.

---

## Phase 2 — Web-UI-Self-Service & Transparenz (`/shows`, `/search`, `/rulesets`, `/downloads`)

Ziel: Alle im Backend vorhandenen Fakten und Steuerungswege intuitiv in der
Desktop-Web-UI nutzbar machen — Episoden-Drilldown & 1-Klick-Match-Diagnose,
reichhaltige Suche, vollwertiger Ruleset-Editor mit Live-Test und sichere
Bulk-Aktionen in der Download-History.

- [ ] **F2.1 — `/shows`: Aufklappbare Episoden-Ebene pro Serie & 1-Klick-Deep-Link in die Match-Diagnose.**

  - **Voraussetzung:** keine (profitiert von Ablaufdaten aus `F1.2`/`F1.3`).
  - **Owner:** `src/orchestration/availability.ts`,
    `src/app/api/inventory/route.ts`, `src/app/shows/page.tsx`,
    `src/app/logs/page.tsx`, `src/app/logs/match-debugger.tsx`,
    `tests/integration/metadata-inventory-runtime.test.ts`, `docs/architecture.md`.
  - **Umsetzung:**
    1. **Episoden-Ebene in `computeInventoryAvailability` (`src/orchestration/availability.ts`):**
       - `WantedSeriesAvailability` um `episodes: WantedEpisodeAvailability[]`
         (gedeckelt auf max. 50 fehlende Episoden pro Serie, sortiert nach
         Staffel/Episode) erweitern: `seasonNumber`, `episodeNumber`, `title`,
         `airDate`, `status` (`"available" | "ad_or_ov_only" | "not_found"`),
         `earliestAvailableUntil`, `sources`, `matchExplainHref`
         (`/logs?tab=match&kind=series&tvdbId=<id>&season=<S>&episode=<E>`).
       - Zuordnung fehlender Episoden zu den bereits geladenen lokalen
         Serien-Katalogkandidaten rein lesend über `parseEpisodeFromTitle` /
         Airdate-Abgleich (0 zusätzliche DB-Queries oder API-Calls!).
       - Auch auf Serien- und Film-Ebene `matchExplainHref` ausliefern
         (`/logs?tab=match&kind=series&tvdbId=<id>` bzw.
         `/logs?tab=match&kind=movie&tmdbId=<id>`).
    2. **Aufklappbare Zeilen auf `/shows` (`src/app/shows/page.tsx`):**
       - Pro Serie ein Aufklapp-Button (Mausklick), der die konkreten
         fehlenden `SxxEyy`-Episoden mit eigenem Status-, Sender- und
         Ablauf-Badge anzeigt, plus Button **„Match prüfen“** je Serie, Episode
         und Film.
    3. **Deep-Link-Auto-Start in `/logs` (`src/app/logs/page.tsx`, `src/app/logs/match-debugger.tsx`):**
       - Query-Parameter `tab=match`, `kind=series|movie`, `tvdbId`/`tmdbId`,
         `season`, `episode` beim Laden auswerten: Tab _Match-Diagnose_
         aktivieren, Formular vorbefüllen und den schreibfreien Dry-Run
         (`POST /api/diagnostics/match-explain`) automatisch genau einmal starten.
  - **Abnahme:** Tests auf disposable SQLite + PostgreSQL 18 belegen korrekte
    Episoden-Verfügbarkeit und `matchExplainHref`-Erzeugung ohne Zusatz-Writes.
    Desktop-only Visual QA (`pingufunk-visual-qa`) auf `/shows` (Serie per Maus
    aufklappen, Episoden-Zeilen prüfen, Klick auf _Match prüfen_) → `/logs`
    (Tab _Match-Diagnose_ öffnet vorbefüllt mit Dry-Run-Ergebnis), Matched-
    Screenshots, 0 Konsolen- und 0 Netzwerkfehler. Gates: `./scripts/pf check`,
    `./scripts/pf test --tier fast --tier contract --strict`,
    `./scripts/pf test --suite database.postgresql --strict`, `./scripts/pf build`.

- [ ] **F2.2 — `/search`: Sender-Filter, gecachte `SourceEnrichment`-Badges & Ziel-Kategorie-Auswahl.**

  - **Voraussetzung:** keine (profitiert direkt von `F1.1`–`F1.3`).
  - **Owner:** `src/app/api/search/route.ts`, `src/hooks/use-content-search.ts`,
    `src/app/search/page.tsx`,
    `tests/integration/protocol-sab-newznab-runtime.test.ts`, `docs/architecture.md`.
  - **Umsetzung:**
    1. **Zero-Latency Enrichment-Hydrierung & Sender-Filter (`src/app/api/search/route.ts`):**
       - Alle Suchtreffer (ARD, ZDF, ARTE, SRF, ORF, YouTube, Generic) aus
         `getStoredEnrichments` + `applyStoredFacts` lokal hydrieren (ohne
         blockierende Live-API-Lawine; ARTE-Live-Auflösung bleibt unverändert).
       - Optionalen Query-Parameter `channel` (z. B. `ARD`, `ZDF`, `ARTE`, `SRF`,
         `ORF`, `YouTube`, streng validiert `<= 64` Zeichen) unterstützen und in
         der Antwort sowohl verfügbare `channels: string[]` der Treffermenge als
         auch strukturierte Anreicherungs-Fakten pro Treffer (`resolution`,
         `audioLanguage`, `subtitleLanguages`, `availableUntil`,
         `audioDescription`, `signLanguage`, `originalVersion`, `clearSpeech`)
         mitliefern.
    2. **UI-Filter, Badges & Kategorie-Auswahl (`src/app/search/page.tsx`):**
       - Sender-Filter-Leiste (Pills/Select aus Treffermenge bzw. `?channel=`
         URL-sync), klare Badges je Ergebnis (Auflösung, Sprache, Untertitel,
         `formatExpiryBadge(availableUntil)` sowie AD/DGS/OV-Hinweis).
       - Ziel-Kategorie-Auswahl für den manuellen Download-Button (geladen aus
         `GET /api/downloads` `categories`: `sonarr`, `radarr`, `tv`, `movies`
         plus konfigurierte `download.categories`; Default bleibt sinnvoll nach
         Medientyp vorbelegt).
  - **Abnahme:** Integrationstests auf SQLite + PostgreSQL 18 belegen: (a)
    `/api/search` hydriert gecachte `SourceEnrichment`-Fakten (Auflösung,
    Sprache, Untertitel, `availableUntil`) für ARD/ZDF/SRF/ORF; (b) `channel=`
    filtert exakt und weist ungültige Werte mit `400` ab. Desktop-only Visual QA
    (`pingufunk-visual-qa`) auf `/search` (Suche, Sender-Filter-Klick,
    Badges-Sichtprüfung, Kategorie-Auswahl), Matched-Screenshots, 0 Konsolen-
    und 0 Netzwerkfehler. Gates: `./scripts/pf check`,
    `./scripts/pf test --tier fast --tier contract --strict`,
    `./scripts/pf test --suite database.postgresql --strict`, `./scripts/pf build`.

- [ ] **F2.3 — `/rulesets`: Interaktiver Ruleset-Editor, Neuanlage & Live-Dry-Run gegen den lokalen Katalog.**

  - **Voraussetzung:** keine (unabhängig startbar).
  - **Owner:** `src/app/api/rulesets/route.ts`,
    `src/app/api/rulesets/test/route.ts` (neu), `src/matching/rulesets.ts`,
    `src/app/rulesets/page.tsx`, `src/app/rulesets/ruleset-editor-dialog.tsx`
    (neu), `tests/integration/settings-runtime.test.ts`,
    `test-matrix/domains/matching-protocol.json`, `docs/architecture.md`.
  - **Umsetzung:**
    1. **Gehärtete Ruleset-API (`src/app/api/rulesets/route.ts`):**
       - Strikte Zod-Validierung für `POST` (Neuanlage via `prisma.generatedRuleset.create`
         oder Update via `id`) inkl. kanonischem `MatchingStrategy`-Enum
         (`SeasonAndEpisodeNumber`, `ItemTitleExact`, `ItemTitleIncludes`,
         `ByAirDate`), gültigen JSON-Arrays für `filters` und `titleRegexRules`,
         Syntax- & Längenprüfung (max. 512 Zeichen, ReDoS-Schutz gegen
         verschachtelte Quantifier) auf `seasonRegex`/`episodeRegex` und sauberem
         `409`-Konfliktfehler bei doppeltem `(tvdbId, topic)`.
       - CSRF-Guard (`checkCsrfOrigin`) und `writesEnabled()` (`503`) strikt
         durchsetzen; `loadGeneratedRulesets()` + `clearMetadataCaches()`
         nach jeder Änderung aufrufen.
    2. **Schreibfreier Ruleset-Dry-Run (`POST /api/rulesets/test`):**
       - CSRF-geschützter Zero-Write-Endpunkt (funktioniert auch bei
         `PINGUFUNK_WRITES_ENABLED=0`!): Nimmt einen Ruleset-Entwurf entgegen,
         sucht max. 25 lokale `CatalogueStore`-Einträge zum angegebenen `topic`,
         wendet `filters`, `titleRegexRules`, `seasonRegex` und `episodeRegex`
         an und liefert pro Kandidat extrahierte Staffel-/Episoden-Koordinaten
         oder Filter-Ablehnungsgrund zurück.
    3. **Interaktiver Editor auf `/rulesets` (`src/app/rulesets/page.tsx`, `ruleset-editor-dialog.tsx`):**
       - Veraltete Strategie-Badges (`TitleMatch`/`DateBased`) auf die realen
         Enum-Werte korrigieren.
       - Buttons **„Neues Ruleset“** und **„Bearbeiten“** (pro Zeile) öffnen
         einen übersichtlichen Editor-Dialog (Topic, TVDB-ID, Show-Name,
         Deutscher Name, Strategie, `seasonRegex`, `episodeRegex`, `filters`,
         `titleRegexRules`) mit Inline-Validierung und integriertem Button
         **„Gegen Katalog testen“**, der die Dry-Run-Treffer live im Dialog
         anzeigt.
  - **Abnahme:** Integrationstests auf SQLite + PostgreSQL 18 belegen: (a)
    Create/Update/Delete von Custom-Rulesets inkl. Ablehnung kaputter Regex,
    ungültiger Strategie, CSRF-Cross-Origin (`403`) und Maintenance-Mode (`503`);
    (b) `POST /api/rulesets/test` extrahiert Staffel/Episode gegen lokale
    Katalog-Fixtures mit 0 DB-Writes. Desktop-only Visual QA
    (`pingufunk-visual-qa`) auf `/rulesets` (Neuanlage, Dry-Run-Test, Bearbeiten,
    Reload-Readback, Löschen), Matched-Screenshots, 0 Konsolen- und
    0 Netzwerkfehler. Gates: `./scripts/pf check`,
    `./scripts/pf test --tier fast --tier contract --strict`,
    `./scripts/pf test --suite database.postgresql --strict`, `./scripts/pf build`.

- [ ] **F2.4 — `/downloads`: Bulk-Aktionen für die History (Abgeschlossene leeren & Fehlgeschlagene wiederholen).**

  - **Voraussetzung:** keine (unabhängig startbar).
  - **Owner:** `src/downloads/history.ts`, `src/downloads/download.ts`,
    `src/app/api/downloads/route.ts`, `src/app/downloads/page.tsx`,
    `tests/integration/download-read-runtime.test.ts`, `docs/architecture.md`.
  - **Umsetzung:**
    1. **Backend-Bulk-Operationen (`src/downloads/history.ts`, `src/app/api/downloads/route.ts`):**
       - `deleteHistoryItems` um optionalen Status-Filter
         (`"all" | "completed" | "failed" | string[]`) erweitern; bestehende
         SAB-API-Signatur (`"all" | string[]`) bleibt 100 % kompatibel.
       - Neue Hilfsfunktion `retryFailedDownloads(limit = 50)` in
         `src/downloads/history.ts`: reiht fehlgeschlagene History-Jobs über
         `retryDownload` sauber neu ein (einzelne korrupte Altzeilen isoliert
         überspringen und zählen) und meldet `{ retried, skipped }`.
       - `POST /api/downloads`: `action: "delete"` für `target: "history"` um
         `ids: "completed" | "failed" | "all"` (mit `delFiles` Default `false`!)
         sowie neue Aktion `action: "retry_failed"` ergänzen (CSRF +
         `writesEnabled()`).
    2. **Bestätigte Bulk-Buttons im History-Tab (`src/app/downloads/page.tsx`):**
       - Button **„Alle fehlgeschlagenen wiederholen“** (sichtbar/aktiv bei
         vorhandenen `Failed`-Einträgen) und **„Abgeschlossene leeren“** (öffnet
         `AlertDialog` mit expliziter Opt-in-Checkbox _„Dateien auf Datenträger
         mitlöschen“_, standardmäßig **deaktiviert**).
  - **Abnahme:** Integrationstests auf SQLite + PostgreSQL 18 belegen: (a)
    `ids: "completed"` löscht ausschließlich `completed`-Zeilen und belässt
    `failed`- und aktive Queue-Zeilen unberührt; (b) `delFiles: false` belässt
    Dateien auf der Platte; (c) `retry_failed` reiht fehlgeschlagene Jobs neu
    ein; (d) `503` unter `PINGUFUNK_WRITES_ENABLED=0` und `403` bei fremdem
    Origin. Desktop-only Visual QA (`pingufunk-visual-qa`) auf `/downloads`
    (History-Tab: Dialoge & Aktionen per Maus, 0 Konsolen-/Netzwerkfehler).
    Gates: `./scripts/pf check`,
    `./scripts/pf test --tier fast --tier contract --strict`,
    `./scripts/pf test --suite database.postgresql --strict`, `./scripts/pf build`.

---

## Phase 3 — Download-Hygiene, MKV-Metadaten & Sync-Alarme

Ziel: Saubere Dateisystem- und Datenbank-Hygiene (ohne blindes Löschen),
wertigere MKV-Container-Metadaten und proaktive Warnungen bei wiederholten
Hintergrund-Sync-Ausfällen.

- [ ] **F3.1 — Sidecar-`.srt`-Cleanup-Fix, konfigurierbare History-Retention & Read-Only-Orphan-Scanner.**

  - **Voraussetzung:** keine (unabhängig startbar).
  - **Owner:** `src/downloads/history.ts`, `src/lib/settings-schema.ts`,
    `src/contexts/settings-context.tsx`,
    `src/app/settings/general-settings-cards.tsx`,
    `src/server/worker/supervisor.ts`, `src/server/orphan-scanner.ts` (neu),
    `src/app/api/system/orphans/route.ts` (neu),
    `src/app/settings/system-info-card.tsx`,
    `src/app/settings/orphan-files-card.tsx` (neu),
    `tests/integration/download-read-runtime.test.ts`,
    `tests/integration/settings-runtime.test.ts`,
    `test-matrix/domains/downloads-transports.json`, `docs/architecture.md`.
  - **Umsetzung:**
    1. **Sidecar-`.srt`-Cleanup-Bugfix (`src/downloads/history.ts`):**
       - Löscht `deleteHistoryItem(nzoId, true)` eine lokale Videodatei
         `<dir>/<base>.mp4`, werden im selben Job-Ordner auch zugehörige
         Sidecar-Untertitel (`<base>.*.srt`, strikt einzeln über
         `assertLocalFileSafeForRemoval` geprüft und ohne Symlink-Verfolgung)
         mitentfernt, sodass `removeEmptyJobDirectory` leere MP4+SRT-Ordner
         sauber abräumt.
    2. **Konfigurierbare History-Retention (nur DB-Zeilen, niemals Dateien!):**
       - Zwei neue nicht-geheime Settings in `src/lib/settings-schema.ts`:
         `downloads.historyRetentionDays` (`integer`, `0..365`, Default `0` = aus)
         und `downloads.historyMaxEntries` (`integer`, `0..10000`, Default `0` =
         unbegrenzt) samt Feldern in `GeneralSettingsCards`.
       - Funktion `pruneDownloadHistory()` in `src/downloads/history.ts`,
         aufgerufen periodisch im Worker-Supervisor (`supervisor.ts`, unter
         aktivem Worker-Lease und `writesEnabled()`): entfernt ausschließlich
         älteste `completed`/`failed`-DB-Zeilen außerhalb der konfigurierten
         Grenze — **niemals** aktive Queue-Zeilen und **niemals** Dateien auf
         dem Datenträger.
    3. **Read-Only-Orphan-Scanner mit expliziter Bestätigung (`src/server/orphan-scanner.ts`, `/api/system/orphans`, `/settings` Tab _System_):**
       - `GET /api/system/orphans`: scannt `DOWNLOAD_FOLDER_PATH` (Tiefe max. 3
         unterhalb bekannter Kategorien) und `DOWNLOAD_TEMP_PATH` rein lesend,
         gleicht gegen alle `Download`-DB-Zeilen (`filePath` + `jobDirectoryName`)
         ab und ignoriert alles mit `mtime < 10 min` (Schutz gegen aktive
         Transfers und laufende Sonarr-/Radarr-Importe). Liefert Liste mit
         relativem Pfad, Bereich (`complete` | `temp`), Größe in Bytes und
         Änderungsdatum (streng ohne absolute Host-Pfad-Leaks außerhalb Root).
       - `POST /api/system/orphans`: CSRF- & `writesEnabled()`-geschützt;
         löscht **ausschließlich** explizit übergebene relative Pfade (max. 50
         pro Request), die erneut gegen DB-Referenzen, `mtime >= 10 min` und
         `assertLocalFileSafeForRemoval` verifiziert werden, inkl.
         non-rekursiver Bereinigung leerer Job-Ordner.
       - Neue Karte `OrphanFilesCard` im Tab _System_ auf `/settings`:
         Button **„Verwaiste Dateien prüfen“**, tabellarische Anzeige mit
         Checkbox-Auswahl und `AlertDialog`-bestätigtem Löschen.
  - **Abnahme:** Tests auf SQLite + PostgreSQL 18 belegen: (a)
    `deleteHistoryItem(..., true)` entfernt MP4, zugehörige Sidecar-`.srt` und
    den leeren Job-Ordner, ohne fremde Dateien anzutasten; (b)
    `pruneDownloadHistory()` respektiert sowohl `RetentionDays` als auch
    `MaxEntries` ohne aktive Jobs oder Dateien auf Platte zu löschen; (c)
    Orphan-Scanner findet verwaiste Altdateien, schützt Dateien mit
    `mtime < 10 min` sowie DB-referenzierte Dateien und lehnt Path-Traversal
    (`../`) und Cross-Origin-POSTs (`403`) fail-closed ab. Desktop-only Visual
    QA (`pingufunk-visual-qa`) auf `/settings` (Tab _Allgemein_ & Tab _System_),
    Matched-Screenshots, 0 Konsolen-/Netzwerkfehler. Gates: `./scripts/pf check`,
    `./scripts/pf test --tier fast --tier contract --strict`,
    `./scripts/pf test --suite database.postgresql --strict`, `./scripts/pf build`.

- [ ] **F3.2 — Verlustfreie MKV-Container-Metadaten (`title`, `date`, Sender).**

  - **Voraussetzung:** keine (unabhängig startbar).
  - **Owner:** `src/server/ffmpeg.ts`, `src/server/worker/job-runner.ts`,
    `src/catalogue/types.ts`, `src/catalogue/store-pg.ts`,
    `src/catalogue/store-sqlite.ts`, `src/server/ffmpeg.test.ts`,
    `tests/integration/source-workers-runtime.test.ts`, `docs/architecture.md`.
  - **Umsetzung:**
    1. **Sanitisierte Container-Tags (`src/server/ffmpeg.ts`):**
       - Optionales Interface `MkvContainerMetadata { title?: string; date?: string; broadcaster?: string }`
         an `convertMp4ToMkv`, `muxSubtitlesIntoMkv` und `mergeVideoAudio`
         ergänzen.
       - Steuerzeichen/NUL/Zeilenumbrüche strikt entfernen, max. 250 Zeichen;
         verlustfrei per `-metadata title=...`, `-metadata date=...` (ISO-Datum
         `YYYY-MM-DD`) und `-metadata comment=Sender: ...` im selben
         `-c copy`-Durchgang schreiben (0 Re-Encoding, 0 Zusatz-CPU).
    2. **Token-freie Metadaten-Auflösung im Worker (`src/server/worker/job-runner.ts`):**
       - Beim MKV-Abschluss optional Kanal & Ausstrahlungsdatum (`broadcastAt`)
         aus dem lokalen `CatalogueStore` über die Video-URL (bzw. Fallback nur
         `Download.title`) nachschlagen — 0 externe API-Calls, 0 Token-Bloat.
  - **Abnahme:** Unit-Tests (`src/server/ffmpeg.test.ts`) und Integrationstests
    mit lokalem `ffmpeg`/`ffprobe` belegen, dass erzeugte MKVs die gesetzten
    `title`/`date`/`comment`-Container-Tags enthalten, während Video-/Audio-
    Streams bitgenau kopiert bleiben und fehlende Katalog-Einträge den Download
    niemals verzögern oder abbrechen. Gates: `./scripts/pf check`,
    `./scripts/pf test --tier fast --tier contract --strict`,
    `./scripts/pf test --suite database.postgresql --strict`.

- [ ] **F3.3 — Webhook-Alarm bei wiederholten Katalog-/Arr-Sync-Störungen.**

  - **Voraussetzung:** keine (unabhängig startbar).
  - **Owner:** `src/lib/settings-schema.ts`, `src/contexts/settings-context.tsx`,
    `src/app/settings/general-settings-cards.tsx`, `src/lib/notifications.ts`,
    `src/lib/notifications.test.ts`, `src/catalogue/sync.ts`,
    `src/inventory/sync.ts`, `tests/integration/settings-runtime.test.ts`,
    `docs/architecture.md`.
  - **Umsetzung:**
    1. **Setting & UI-Toggle:** `notifications.onSyncFailed` (`boolean`,
       Default `false`) in `src/lib/settings-schema.ts` + Checkbox in der
       Benachrichtigungs-Karte (`src/app/settings/general-settings-cards.tsx`).
    2. **Rauschfreie Fehler-Eskalation (`src/lib/notifications.ts`, `src/catalogue/sync.ts`, `src/inventory/sync.ts`):**
       - `NotificationPayload["event"]` um `"sync.failed"` erweitern; neue
         Funktion `notifySyncFailure({ source: "catalogue" | "sonarr" | "radarr", consecutiveFailures, error })`.
       - In `catalogue/sync.ts` und `inventory/sync.ts` aufeinanderfolgende
         Fehler je Quelle zählen (bei erstem Erfolg sofort auf `0` zurücksetzen)
         und `notifySyncFailure` erst ab **≥ 3 aufeinanderfolgenden Fehlern**
         auslösen — dedupliziert pro Quelle und Tag über
         `Config["internal.notifications.sent"]`, komplett fire-and-forget und
         redaktiert (niemals URLs/API-Keys im Payload!).
  - **Abnahme:** Unit- und Dual-Backend-Integrationstests (SQLite + PG 18)
    belegen: (a) 1–2 transiente Sync-Fehler lösen 0 Webhooks aus; (b) ab dem 3.
    Fehler in Folge feuert genau 1 redaktierter `sync.failed`-Webhook (keine
    Duplikate beim 4./5. Fehler am selben Tag); (c) ein erfolgreicher Sync setzt
    den Fehlerzähler zurück; (d) Desktop-only Visual QA auf `/settings` für den
    neuen Toggle. Gates: `./scripts/pf check`,
    `./scripts/pf test --tier fast --tier contract --strict`,
    `./scripts/pf test --suite database.postgresql --strict`, `./scripts/pf build`.

---

## Phase 4 — Bandbreiten-Steuerung, YouTube-Ausbau, ARD-Dual-Audio & Webhook-Presets

Ziel: Die 4 gezielt beauftragten Erweiterungs-Features (Homelab-Bandbreiten-
Management, moderner YouTube-Ausbau, ARD-Dual-Audio und Discord/Telegram/
Pushover-Webhooks) sauber, sicher und ohne Architektur-Bruch ergänzen.

- [ ] **F4.1 — Bandbreiten-Limit, Zeitfenster & SABnzbd-`speedlimit`-Kompatibilität.**

  - **Voraussetzung:** keine (sofort startbar).
  - **Owner:** `src/lib/bandwidth-policy.ts` (neu),
    `src/lib/bandwidth-policy.test.ts` (neu), `src/lib/settings-schema.ts`,
    `src/contexts/settings-context.tsx`,
    `src/app/settings/general-settings-cards.tsx`,
    `src/server/download-transfer.ts`, `src/server/download-transfer.test.ts`,
    `src/transports/mp4.ts`, `src/transports/youtube.ts`,
    `src/transports/hls-downloader.ts`, `src/transports/hls.ts`,
    `src/downloads/sab-status.ts`, `src/downloads/queue-read.ts`,
    `src/protocol/sab-api.ts`,
    `tests/integration/protocol-sab-newznab-runtime.test.ts`,
    `tests/integration/source-workers-runtime.test.ts`,
    `test-matrix/domains/downloads-transports.json`, `docs/architecture.md`,
    `README.md`, `README.de.md`.
  - **Umsetzung:**
    1. **Pure Zeitfenster- & Raten-Policy (`src/lib/bandwidth-policy.ts`, `src/lib/settings-schema.ts`):**
       - Neue nicht-geheime Settings: `download.speedLimitKbps` (`integer`,
         `0..1_000_000`, Default `0` = unbegrenzt), `download.schedule.enabled`
         (`boolean`, Default `false`), `download.schedule.startTime` (`time-hhmm`,
         Default `"07:00"`), `download.schedule.endTime` (`time-hhmm`, Default
         `"23:00"`), `download.schedule.speedLimitKbps` (`integer`,
         `0..1_000_000`, Default `0`).
       - Reine Funktion `resolveActiveSpeedLimitBytesPerSec(policy, now)`:
         behandelt Tages- (`07:00–23:00`) und Nachtfenster (`23:00–07:00`)
         korrekt und deterministisch.
    2. **Drosselung über alle 3 Transporte:**
       - **MP4 & YouTube (`src/server/download-transfer.ts`):** Kooperatives
         Token-Bucket-Pacing im Body-Read-Loop über optionalen
         `getMaxBytesPerSec?: () => number` Callback (reagiert live auf
         geänderte Limits oder Zeitfenster-Wechsel, pausiert während des
         gewollten Pacing-Sleeps den Stall-Timer und respektiert `AbortSignal`
         sofort).
       - **HLS (`src/transports/hls-downloader.ts`):** Übergibt
         `--limit-rate <N>K` an `yt-dlp`, sobald ein aktives Limit `> 0` gilt
         (fair aufgeteilt auf konfigurierte parallele HLS-Slots).
    3. **SABnzbd-`speedlimit`-API & UI (`src/protocol/sab-api.ts`, `src/downloads/sab-status.ts`, `/settings`):**
       - `mode=config&name=set_speedlimit&value=<kbps|N%>` (und
         `name=speedlimit`) unterstützt `0` (unbegrenzt) sowie KB/s-Werte
         (unter `writesEnabled()`); `mode=queue` und `mode=fullstatus` melden
         ehrliche `speedlimit`- und `speedlimit_abs`-Felder.
       - Einstellungen für globales Limit & Zeitfenster inkl. Validierung in
         `GeneralSettingsCards` (`/settings`).
  - **Abnahme:** Unit-Tests (`bandwidth-policy.test.ts`,
    `download-transfer.test.ts`) und Integrationstests auf SQLite + PG 18
    belegen: (a) Tages- und Über-Nacht-Zeitfenster lösen exakt auf; (b)
    gedrosselter MP4-Transfer gegen lokalen HTTP-Server hält Zielrate ein,
    bricht bei `AbortSignal` sofort ab und löst keinen falschen Stall-Timeout
    aus; (c) HLS übergibt `--limit-rate`; (d) SAB `mode=config&name=set_speedlimit`
    persistiert das Limit und erscheint in `mode=queue`/`fullstatus`; (e)
    Desktop-only Visual QA auf `/settings`. Gates: `./scripts/pf check`,
    `./scripts/pf test --tier fast --tier contract --strict`,
    `./scripts/pf test --suite database.postgresql --strict`, `./scripts/pf build`.

- [ ] **F4.2 — YouTube-Modernisierung: Cinemascope-Buckets, VP9/AV1 (1440p/4K), `LanguagePolicy` & manuelle Untertitel.**

  - **Voraussetzung:** keine (sofort startbar).
  - **Owner:** `src/lib/youtube-source.ts`, `src/lib/rendition-quality.ts`,
    `src/sources/youtube/resolve.ts`, `src/sources/youtube/index.ts`,
    `src/sources/youtube/audio.ts`, `src/sources/facts-hydration.ts`,
    `src/matching/release-title.ts`, `src/protocol/newznab/item-builder.ts`,
    `src/sources/sources.test.ts`,
    `tests/integration/youtube-catalogue-runtime.test.ts`,
    `tests/integration/youtube-mapping-runtime.test.ts`,
    `tests/integration/source-workers-runtime.test.ts`, `docs/providers.md`,
    `docs/architecture.md`.
  - **Umsetzung:**
    1. **Cinemascope-Buckets statt starrer Höhen-Whitelist (`src/sources/youtube/resolve.ts`, `src/lib/rendition-quality.ts`):**
       - `[480, 576, 720, 1080, 2160].includes(row.height)` durch
         `resolutionBucket(row.width, row.height) !== "UNKNOWN"` ersetzen; auch
         `selectRenditions` (`src/lib/rendition-quality.ts`) nutzt
         `resolutionBucket(width, height)` statt `${height}p`, sodass
         Cinemascope (`1920×800` → `1080p`, `1280×536` → `720p`) und
         `2560×1440` (→ `1080p` als sauberer Sonarr/Radarr-Standard-Bucket)
         valide `RENDITION_SELECTORS` bleiben.
    2. **VP9 & AV1 mit ehrlichem Codec-Vertrag (`src/lib/youtube-source.ts`, `src/sources/youtube/resolve.ts`, `src/matching/release-title.ts`, `src/protocol/newznab/item-builder.ts`):**
       - `youtubeSelectionSchema` um optionales `vcodec?: "h264" | "vp9" | "av1"`
         erweitern (historische `job_spec_v1`-Zeilen ohne `vcodec` bleiben 100 %
         lesbar und gelten als `"h264"`).
       - `resolveYoutubeMedia` akzeptiert neben `avc1`/`h264` auch `vp09`/`vp9`
         und `av01`/`av1` (bei identischem Auflösungs-Bucket bleibt `h264`
         bevorzugt; für `2160p`/4K oder fehlendes `h264` greifen `vp9`/`av1`),
         und `renditionSuffix` sowie `<newznab:attr name="video">` emittieren
         faktenbasiert `h264`, `VP9` bzw. `AV1` (niemals falsches `h264` auf
         einen VP9/AV1-Stream!).
    3. **`LanguagePolicy`-Integration statt hartem Deutsch-Zwang (`src/sources/youtube/resolve.ts`, `index.ts`, `facts-hydration.ts`, `rendition-quality.ts`):**
       - Standardmäßig weiterhin Deutsch bevorzugt; erlaubt die konfigurierte
         `LanguagePolicy` Originalton (`includeOriginalAudio: true`), werden
         verifizierte fremdsprachige Audiospuren (z. B. `en`, `fr`, niemals AD)
         mit ihrem echten ISO-639-1-Code und `originalVersion: true` statt
         hartem `"de"` geführt — niemals fremdsprachigen Ton als Deutsch
         umetikettieren!
    4. **Manuelle YouTube-Untertitel (`src/sources/youtube/resolve.ts`, `index.ts`):**
       - Ausschließlich redaktionelle `raw.subtitles` (strikt **keine**
         `automatic_captions`!) mit sicherer `https:`-VTT-URL extrahieren und
         als `SourceSubtitleTrack[]` in `SourceEnrichment.extraJson.subtitleTracks`
         speichern, sodass `stageSubtitlesForDownload` (`src/server/subtitles.ts`)
         YouTube-Downloads ohne Sonderpfad automatisch mit SRT-Untertiteln
         (MKV-Mux bzw. Sidecar) versorgt.
  - **Abnahme:** Kausale Unit- und Dual-Backend-Integrationstests (SQLite +
    PostgreSQL 18) mit synthetischen `yt-dlp`-JSON-Fixtures belegen: (a)
    Cinemascope `1920×800` wird als `1080p` akzeptiert; (b) 4K-VP9/AV1-Streams
    werden korrekt aufgelöst und im Release-Titel / Newznab-XML ehrlich mit
    `VP9`/`AV1` statt `h264` getaggt, während Alt-Jobs ohne `vcodec`
    weiterhin ladbar bleiben; (c) englischer Originalton wird bei Standard-
    Policy abgewiesen und bei `includeOriginalAudio: true` ehrlich mit `en`/`OV`
    ausgeliefert; (d) manuelle VTT-Untertitel (nicht `automatic_captions`)
    landen in `SourceEnrichment` und werden im Download-Worker gemuxt. Gates:
    `./scripts/pf check`, `./scripts/pf test --tier fast --tier contract --strict`,
    `./scripts/pf test --suite database.postgresql --strict`, `./scripts/pf build`.

- [ ] **F4.3 — ARD-Dual-Audio (Deutsch + Originalton via kleinste OV-MP4-Rendition).**

  - **Voraussetzung:** `F1.1`, `F3.2`, `F4.1`.
  - **Owner:** `src/sources/ard/index.ts`, `src/sources/types.ts`,
    `src/server/ffmpeg.ts`, `src/server/worker/job-runner.ts`,
    `src/app/settings/general-settings-cards.tsx`,
    `src/sources/ard/ard-cdn-evidence.test.ts`,
    `tests/integration/source-workers-runtime.test.ts`, `docs/providers.md`,
    `docs/architecture.md`, `README.md`, `README.de.md`.
  - **Umsetzung:**
    1. **Token-freie OV-Spur-Auflösung in `ardSource` (`src/sources/ard/index.ts`):**
       - Hat ein ARD-Item im Page-Gateway `ovLanguageCode` ungleich `"de"` und
         mindestens eine `video/mp4`-Rendition mit `audios[0].kind === "standard"`
         und genau dieser Fremdsprache (strikter Ausschluss von
         `audio-description`, `speech-optimized` und DGS!), wählt `ardSource`
         die **kleinste** gültige OV-MP4-Rendition (geringste Auflösung für
         minimalen Zusatz-Traffic bei identischer AAC-Tonspur) und speichert
         `secondaryAudioMp4: { url, language, label }` in
         `SourceEnrichment.extraJson`.
    2. **Single-Pass-MKV-Dual-Audio-Muxing (`src/server/worker/job-runner.ts`, `src/server/ffmpeg.ts`):**
       - Bei aktivem `download.includeOriginalAudio === true` und
         `convertToMkv === true` prüft der Worker für MP4-Jobs tokenfrei das
         gespeicherte `SourceEnrichment.extraJson.secondaryAudioMp4`, lädt die
         kleine OV-MP4 über das gedrosselte `downloadFile` (mit eigenem Timeout
         - `AbortSignal`) ins Job-Staging und muxt in `convertMp4ToMkv` in einem
           einzigen verlustfreien Durchgang Video (`0:v:0`), Deutsch (`0:a:0`,
           `language=deu`, `disposition=default`), Originalton (`1:a:0`,
           `language=<iso639_2>`, `disposition=0`), Untertitel und
           Container-Metadaten zusammen.
       - **Fehlertoleranz:** Scheitert Download oder Muxing der optionalen
         OV-MP4 (404/Timeout/korrupte Spur), protokolliert der Worker eine
         Warnung und fällt nahtlos auf das einspurige deutsche MKV zurück;
         Temp-Datei der OV-MP4 wird im `finally` zuverlässig entfernt.
       - Beschreibung des bestehenden Toggles `download.includeOriginalAudio` in
         `GeneralSettingsCards` um ARD ergänzen.
  - **Abnahme:** Tests mit synthetischen ARD-Fixtures und realem lokalem
    `ffmpeg`/`ffprobe` auf disposable SQLite + PostgreSQL 18 belegen: (a)
    `ardSource` wählt deterministisch die kleinste OV-MP4 (niemals AD/KS); (b)
    bei `includeOriginalAudio = true` & `convertToMkv = true` enthält die
    fertige MKV exakt 2 Tonspuren (`deu` default + z. B. `fra`/`eng`
    non-default) bei voller 1080p-Video-Qualität aus der Haupt-MP4; (c) bei
    `includeOriginalAudio = false` erfolgt kein Zusatz-Download; (d) HTTP 404
    auf der OV-MP4 liefert dennoch erfolgreich das deutsche MKV. Gates:
    `./scripts/pf check`, `./scripts/pf test --tier fast --tier contract --strict`,
    `./scripts/pf test --suite database.postgresql --strict`, `./scripts/pf build`.

- [ ] **F4.4 — Erweiterte Webhook-Presets (Discord, Telegram & Pushover).**

  - **Voraussetzung:** `F3.3` (damit alle 4 Event-Typen `download.failed`,
    `inventory.expiring`, `sync.failed`, `notification.test` direkt in allen 6
    Formaten abgedeckt sind).
  - **Owner:** `src/lib/notifications.ts`, `src/lib/notifications.test.ts`,
    `src/lib/settings-schema.ts`, `src/contexts/settings-context.tsx`,
    `src/app/settings/general-settings-cards.tsx`,
    `tests/integration/settings-runtime.test.ts`, `docs/architecture.md`,
    `README.md`, `README.de.md`.
  - **Umsetzung:**
    1. **3 neue sichere Webhook-Formate ohne neue Env-Secrets (`src/lib/notifications.ts`, `src/lib/settings-schema.ts`):**
       - `NotificationFormat` und `notifications.format` um `"discord"`,
         `"telegram"` und `"pushover"` erweitern (weiterhin ausschließlich
         serverseitige Ziel-URL über `PINGUFUNK_WEBHOOK_URL_FILE` und optionales
         Token über `PINGUFUNK_WEBHOOK_TOKEN_FILE`, `redirect: "error"`,
         5-s-Timeout, automatische Redaktion):
         - **`discord`:** Discord-Webhook-JSON mit farbcodiertem `embeds`-Block
           (`title`, `description`, `color` nach Severity, `timestamp`, `fields`).
         - **`telegram`:** Telegram-Bot-API-`sendMessage`-JSON (`chat_id` aus
           neuem nicht-geheimem Setting `notifications.telegramChatId`,
           validiertes Format `^-?\d{1,20}$` bzw. `@channel`, sicher im
           Konfigurations-Backup exportierbar; der Bot-Token bleibt streng in
           `PINGUFUNK_WEBHOOK_URL_FILE`).
         - **`pushover`:** Pushover-`messages.json`-JSON (`token` & `user`
           serverseitig aus `PINGUFUNK_WEBHOOK_TOKEN_FILE` im Format
           `<app_token>:<user_key>`, fail-closed bei fehlendem/ungültigem Paar;
           Mapping der Severity auf Pushover-Priority `-1`/`0`/`1`).
    2. **UI in `/settings` (`src/app/settings/general-settings-cards.tsx`):**
       - Dropdown `Payload-Format` um _Discord_, _Telegram_ und _Pushover_
         ergänzen; bei Auswahl _Telegram_ das validierte Feld _Telegram Chat-ID_
         einblenden sowie kontextabhängige kurze Hinweise zur serverseitigen
         Secret-Datei-Belegung anzeigen.
  - **Abnahme:** Kausale Unit- und Dual-Backend-Integrationstests (SQLite +
    PostgreSQL 18) gegen lokalen Mock-HTTP-Empfänger belegen: (a) alle 6 Formate
    (`generic`, `ntfy`, `gotify`, `discord`, `telegram`, `pushover`) erzeugen
    spezifikationskonforme Header/Bodies für alle 4 Events ohne Secret-Leak im
    Log; (b) Telegram ohne gültige `chat_id` und Pushover ohne `<token>:<user>`
    schlagen fail-closed fehl; (c) 3xx-Redirects bleiben für alle Formate
    blockiert; (d) Desktop-only Visual QA (`pingufunk-visual-qa`) auf `/settings`
    (Formatwechsel, Telegram-Chat-ID-Validierung, Test-Button), Matched-
    Screenshots, 0 Konsolen-/Netzwerkfehler. Gates: `./scripts/pf check`,
    `./scripts/pf test --tier fast --tier contract --strict`,
    `./scripts/pf test --suite database.postgresql --strict`, `./scripts/pf build`.

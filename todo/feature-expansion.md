# Pingufunk: Funktionsausbau — Quellen-Parität, UI-Self-Service, Hygiene & Medien-Features (Phasen-TODOs)

> **Status: ABGESCHLOSSEN**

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
    ORF-ON-Sendermodul (`F1.3`) als auch der vollständige YouTube-Ausbau
    (`F4.2`–`F4.3`) sind produktiv genutzte Kernfunktionen, keine Randfeatures.
  - **Genehmigter Gesamtumfang:** Alle 4 Phasen (`F1.1`–`F4.5`, 17 kohärente
    Pakete) inklusive Bandbreiten-Limit & Zeitfenster (`F4.1`), vollständigem
    YouTube-Ausbau (`F4.2`–`F4.3`), ARD-Dual-Audio (`F4.4`) und erweiterten
    Webhook-Presets (`F4.5`).
  - **Bewusste Ausschlüsse (KISS & empirisch geprüft):**
    - **Kein** SRF-Dual-Audio (SRF-HLS-Manifeste führen keine fremdsprachige
      OV-Tonspur) und **kein** `RTS`/`RSI`/`RTR`-Ausbau.
    - **Kein** `/api/metrics`- oder Prometheus-Endpunkt und **kein**
      Multi-Arch-Container-Build (`linux/arm64` bleibt ausgeschlossen).
    - **Keine** fest einkodierten Sender-API-Secrets oder obfuskierten
      API-Salts im Quellcode (ORF nutzt ausschließlich öffentliches
      `on.orf.at`-JSON-LD + HLS-Manifeste; SRF nutzt öffentliche
      `il.srgssr.ch`-Metadaten ohne OAuth-Zwang + optionales OAuth nur für
      Live-Suche).
- **KISS & Verantwortlichkeitsgrenzen:**
  - Pingufunk verantwortet ausschließlich **Suche, Metadaten-/Quellen-Anreicherung
    und Download**. Sonarr, Radarr und Prowlarr bleiben alleinige _Source of
    Truth_ für Bibliotheksbesitz, Qualitätsprofile, Filterung und Import.
  - Keine versteckten Filter im Code: jede optionale Einschränkung (ORF,
    Bandbreiten-Limit, History-Retention, Dual-Audio, Benachrichtigungen) muss
    sichtbar in `/settings` steuerbar sein und im `pingufunk_config_v1`-Backup
    (`src/lib/config-backup.ts`) sauber rundreisen.
  - Keine destruktiven Hintergrund-Löschungen auf der Platte: automatische
    History-Retention (`F3.1`) bereinigt ausschließlich Datenbankzeilen; das
    Löschen verwaister Dateien im Orphan-Scanner (`F3.2`) erfolgt ausschließlich
    nach expliziter Nutzerwahl und Bestätigungsdialog.
- **Architektur-Grenzen & Null-Leichen-Regel:**
  - Strikte 4-Säulen-Grenzen gemäß `scripts/tooling/verify-architecture-boundaries.mjs`
    (`src/lib/**` importiert nur `lib`/`types`; `src/sources/**` darf **niemals**
    `src/catalogue/**` oder `src/inventory/**` importieren; `src/services/`
    bleibt dauerhaft aufgelöst) und 0 Knip-6-Findings (`code.dead-code`).
  - Keine Datei über ~450 LOC ohne zwingenden Datentabellen-Grund; neue Logik
    und Settings-Karten modular schneiden und prägnante englische
    Inline-Verträge gemäß `pingufunk-inline-doc` ergänzen.
- **Dual-Backend-Parität & Migrations-Disziplin (SQLite & PostgreSQL 18 gleichwertig):**
  - Alle 4 Phasen kommen **ohne neue Prisma-Schema-Migration** aus: vorhandene
    Erweiterungspunkte (`SourceEnrichment.extraJson`, `SourceAudioTrack`,
    `Config["internal.*"]`, `SETTING_DEFINITIONS`, abwärtskompatible optionale
    Felder in `job_spec_v1` / `youtubeSelectionSchema`, `GeneratedRuleset`)
    gezielt nutzen.
  - Jede Persistenz-, Protokoll-, API-, Source- und Worker-Änderung kausal auf
    disposable SQLite **und** disposable PostgreSQL 18 testen (inkl. Negativfällen
    und `PINGUFUNK_WRITES_ENABLED=0`; niemals Live-Netzwerkzugriffe auf Sender
    oder Arr-Instanzen in Tests — ausschließlich sanitisierte synthetische
    Fixtures).
- **Secret-, Auth-, CSRF- & SSRF-Schutz:**
  - Alle Secrets ausschließlich serverseitig via `*_FILE`/Env; automatische
    Redaktion im Logger (`src/lib/logger.ts`) und vollständiger Ausschluss aus
    `/api/settings` und `pingufunk_config_v1`-Backups.
  - Alle neuen Web-UI-Routen unter `/api/**` (z. B. `/api/rulesets/test`,
    `/api/system/orphans`) liegen automatisch hinter der optionalen
    Web-UI-Authentifizierung in `src/proxy.ts`; alle mutierenden Routen
    (`POST`/`PUT`/`DELETE`) erzwingen `checkCsrfOrigin(request)` und (sofern
    schreibend) `writesEnabled()` (`503` im Wartungsmodus).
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
    `README.de.md`, ggf. `AGENTS.md`) und `test-matrix/domains/*.json` im selben
    Cutover pflegen.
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
   `(ÖGS)`-Gebärdensprache-Erkennung (`F1.3`), ARTE HLS-Faktenparität &
   Bereinigung der toten `findArteCatalogueEditions`-Altlast (`F1.4`). _Alle 4
   Punkte sofort und unabhängig parallel startbar._
2. **Phase 2 — Web-UI-Self-Service & Transparenz (`F2.1`–`F2.4`):**
   `/shows` Episoden-Drilldown + 1-Klick-Deep-Link in die Match-Diagnose (`F2.1`),
   `/search` Zero-Latency-Enrichment-Badges, Sender-Filter & Kategorie-Auswahl
   (`F2.2`), `/rulesets` interaktiver Editor + Neuanlage + Katalog-Dry-Run
   (`F2.3`), `/downloads` Bulk-History-Aktionen (`F2.4`). _Unabhängig von Phase 1
   startbar; `F2.1` & `F2.2` profitieren direkt von den neuen Ablaufdaten und
   Untertitel-Fakten aus Phase 1._
3. **Phase 3 — Download-Hygiene, MKV-Metadaten & Sync-Alarme (`F3.1`–`F3.4`):**
   Sidecar-`.srt`-Cleanup-Fix & konfigurierbare DB-History-Retention (`F3.1`),
   Read-Only-Orphan-Scanner & bestätigte Dateibereinigung (`F3.2`), verlustfreie
   MKV-Container-Metadaten über MP4/HLS/YouTube (`F3.3`), Webhook-Alarm bei
   wiederholten Katalog-/Arr-Sync-Störungen (`F3.4`). _Alle 4 Punkte unabhängig
   startbar._
4. **Phase 4 — Bandbreiten-Steuerung, YouTube-Ausbau, ARD-Dual-Audio & Webhook-Presets (`F4.1`–`F4.5`):**
   Globales Bandbreiten-Limit, Zeitfenster & SABnzbd-`speedlimit` (`F4.1`),
   YouTube Video-Modernisierung — Cinemascope-Buckets & VP9/AV1 (`F4.2`),
   YouTube Sprach- & Untertitel-Parität — `LanguagePolicy` & redaktionelle
   VTT-Untertitel (`F4.3`, _empfohlen nach `F4.2` wegen gemeinsamer `resolve.ts`-
   Änderungen_), ARD-Dual-Audio über die kleinste OV-MP4-Rendition (`F4.4`,
   _benötigt `F1.1`, `F3.3`, `F4.1`_), erweiterte Webhook-Presets für Discord,
   Telegram & Pushover (`F4.5`, _benötigt `F3.4`, damit `sync.failed` und der
   modulare Formatter-Split gemeinsam greifen_). _`F4.1` und `F4.2` sind sofort
   startbar._

---

## Phase 1 — Sendermodule auf Voll-Parität (`ARD`, `SRF`, `ORF`, `ARTE`)

Ziel: ARD, SRF, ORF und ARTE auf einheitliches Fakten-Niveau heben (Ablaufdaten,
strukturierte Untertitel, Geoblock-/Sperrflags, HLS-Auflösung/Bitrate,
`(ÖGS)`-Erkennung) und die letzte ungenutzte `mediathekviewweb.de`-Altlast aus
`src/sources/arte/` entfernen.

- [x] **F1.1 — ARD-Sendermodul: Strukturierte Page-Gateway-Untertitel & schlanker HLS-Fallback.** _(Umgesetzt: `src/sources/ard/media.ts`, `src/sources/ard/hls.ts`, `src/sources/ard/index.ts`, `src/sources/registry.ts`, `docs/providers.md` sowie Unit- und Dual-Backend-Integrationstests; `pf check`, `fast`/`contract` und `database.postgresql` grün.)_

  - **Voraussetzung:** keine (sofort startbar).
  - **Owner:** `src/sources/ard/index.ts`, `src/sources/ard/media.ts` (neu,
    Modularisierung unter 450 LOC), `src/sources/registry.ts`,
    `src/sources/ard/ard-cdn-evidence.test.ts`, `src/sources/sources.test.ts`,
    `tests/integration/sources-enrichment-runtime.test.ts`, `docs/providers.md`.
  - **Umsetzung:**
    1. **Strukturierte ARD-Untertitel (`src/sources/ard/media.ts`, `src/sources/ard/index.ts`):**
       - `widgetSchema` um `mediaCollection.embedded.subtitles` erweitern
         (`kind?: string`, `languageCode?: string`,
         `sources: Array<{ kind?: string; url: string }>`).
       - Sichere HTTPS-Untertitelspuren extrahieren (bevorzugt `webvtt` bzw.
         `ebutt`, Sprache per `normalizeLanguageIso639_2` für `subtitleTracks`
         und `normalizeLanguageIso639_1` für `subtitleLanguages`, HoH/SDH-Flag
         bei `kind`-Hinweisen auf Hörgeschädigte), mit optionalem
         `item.url_subtitle`-Fallback dedupliziert zusammenführen und sowohl in
         `ardSource.enrich` als auch in `ardSource.enrichRenditions`
         (`sourceSubtitleTracks`, `subtitleLanguages`, `subtitleLanguage`)
         ausliefern, damit `batch-enrichment.ts` und `saveStoredEnrichment` sie
         verlustfrei in `SourceEnrichment.extraJson.subtitleTracks` persistieren.
    2. **Schlanker HLS-Fallback, `resolveStream` & `verifySourceAudio` (`src/sources/ard/media.ts`, `src/sources/ard/index.ts`, `src/sources/registry.ts`):**
       - Neben primären progressiven `video/mp4`-Slots auch ARD-HLS-Einträge
         (`mimeType === "application/vnd.apple.mpegurl"` oder `.m3u8`-URL) in
         `ardEdition`, `enrich` und `enrichRenditions` (bisher lehnte
         `enrichRenditions` reine HLS-Items pauschal ab) über den gemeinsamen
         Parser `src/lib/hls-manifest.ts` auswerten (Auflösung, `bandwidthBps`,
         `audios`-Fassungstrennung), `supportsStreaming: true` setzen und
         `resolveStream(url, ctx)` für ARD-`.m3u8`-Streams ergänzen.
       - In `verifySourceAudio` (`src/sources/registry.ts`) den `ard_media`-Pfad
         neben `isArdProgressiveMp4(url)` auch für verifizierte ARD-HLS-URLs
         konsistent machen (Abgleich gegen `ardEdition` / persistiertes
         `SourceEnrichment` analog `zdf_media`, ohne den MP4-Vertrag zu
         lockern).
       - Bestehende ARD-Invarianten strikt erhalten: `availableTo: null` /
         `mediaCollection: null` / Block-Flags (`blockedByFsk`, `geoblocked`,
         `blockedByLoginOnly`) ohne Crash, `origLang=de` niemals als `OV`, keine
         CDN-Host-Allowlists.
  - **Abnahme:** Kausale Unit- und Dual-Backend-Integrationstests (SQLite +
    PostgreSQL 18) mit synthetischen ARD-Fixtures belegen: (a) `ebutt`/`webvtt`-
    Untertitel aus `mediaCollection.embedded.subtitles` werden über sowohl
    `enrich` als auch `enrichRenditions` in `SourceEnrichment.extraJson.subtitleTracks`
    persistiert und beim Readback hydriert; (b) ein ARD-Eintrag mit reinem
    `.m3u8`-Slot wird mit Auflösung, `bandwidthBps`, Sprache und `availableUntil`
    angereichert, per `verifySourceAudio` bestätigt und über `resolveSourceStream`
    aufgelöst; (c) bestehende progressive MP4-Fixtures, `origLang=de` und
    Block-Flags bestehen unverändert. Gates: `./scripts/pf check`,
    `./scripts/pf test --tier fast --tier contract --strict`,
    `./scripts/pf test --suite database.postgresql --strict`.

- [x] **F1.2 — SRF-Sendermodul: Öffentliches `SourceEnrichment` (`validTo`, `blockReason`, `subtitleList`, 1080p-HLS) über `il.srgssr.ch`.** _(Umgesetzt: `src/sources/srf/public-il.ts`, `src/sources/srf/client.ts`, `src/sources/srf/index.ts`, `src/sources/enrichment-store.ts`, `src/lib/content-dates.ts`, `src/sources/srf/srf.test.ts`, `test-matrix/domains/catalogue-sources.json`, `docs/providers.md`, `docs/architecture.md` sowie Dual-Backend-Tests; `pf check`, `fast`/`contract` und `database.postgresql` grün.)_

  - **Voraussetzung:** keine (parallel zu `F1.1` startbar).
  - **Owner:** `src/sources/srf/client.ts`, `src/sources/srf/index.ts`,
    `src/sources/enrichment-store.ts`, `src/sources/srf/srf.test.ts` (neu),
    `src/sources/sources.test.ts`,
    `tests/integration/sources-enrichment-runtime.test.ts`,
    `test-matrix/domains/catalogue-sources.json`, `docs/providers.md`,
    `docs/architecture.md`.
  - **Umsetzung:**
    1. **URN-Extraktion & saubere Trennung Live-Suche vs. Filmlisten-Enrichment (`src/sources/srf/index.ts`):**
       - Neben `srgssr:urn:srf:video:...` auch `?urn=urn:srf:video:<id>` aus
         `item.url_website` (`https://www.srf.ch/play/tv/...`) strikt validiert
         parsen.
       - **`isSrfEnabled()` für Live-Suche unverändert strikt belassen:**
         `mediathek-search.ts` ruft `searchSrfItems` weiterhin nur auf, wenn
         `provider.srf.enabled !== "false"` **und** OAuth-Credentials
         (`api.srgssr.consumerKey`/`Secret`) konfiguriert sind — sonst würde die
         Live-Suche ohne Developer-Account fehlschlagen.
       - `srfSource.enrich` und `srfSource.resolveStream` prüfen hingegen nur
         `(await getSetting("provider.srf.enabled")) !== "false"` und funktionieren
         für Filmlisten-SRF-Einträge dank öffentlichem `il.srgssr.ch` **auch ohne
         OAuth-Credentials**; `getStatus()` weist klar aus, ob öffentliches
         Enrichment aktiv und ob optionale OAuth-Live-Suche konfiguriert ist.
    2. **Öffentliche SRG-SSR-Integration-Layer-Auflösung (`src/sources/srf/client.ts`):**
       - Neue Funktion `fetchPublicSrfComposition(urn, budget, signal)` gegen
         `https://il.srgssr.ch/integrationlayer/2.0/srf/mediaComposition/video/<id>.json?onlyChapters=true`
         mit striktem SSRF-Check (ausschließlich `https://il.srgssr.ch`, kein
         Port/Userinfo, `redirect: "error"`, Byte-Cap `2 MiB` via
         `readBoundedProviderJson`, Zod-Schema für `chapterList`: `validFrom`,
         `validTo`, `blockReason`, `subtitleList`, `resourceList`).
    3. **Vollständige SRF-Fakten, HLS-Inspektion & `expiresAt`-Schutz (`src/sources/srf/index.ts`, `src/sources/enrichment-store.ts`):**
       - Bei `blockReason` (`GEOBLOCK`, `LEGAL`, `AGERATING_18`, `AGERATING_12`,
         `STARTDATE`, `ENDDATE`) fail-closed `status: "unavailable"` liefern und
         `recordDecision("availability", "rights_expired", "unavailable")`
         setzen.
       - Bugfix in `saveStoredEnrichment` (`src/sources/enrichment-store.ts`):
         Für `status === "unavailable"` oder ein bereits in der Vergangenheit
         liegendes `availableUntil` darf `expiresAt` **nicht** in die
         Vergangenheit geklemmt werden (sonst verfällt der Negativ-Cache sofort
         und löst Dauer-Refetches aus); Mindest-TTL `>= 60 s` (Standard `900 s`
         für `unavailable`) einhalten.
       - `validTo` → `availableUntil` + `SourceAvailability` (`declared_rights`);
         direkte `subtitleList`-Dateien (`VTT`/`TTML`) + Filmlisten-`url_subtitle`
         als herunterladbare `SourceSubtitleTrack[]` in
         `SourceEnrichment.extraJson.subtitleTracks` speichern (kompatibel mit
         `src/server/subtitles.ts`, das `.m3u8`-Playlisten bewusst abweist).
         HLS-`#EXT-X-MEDIA:TYPE=SUBTITLES`-Spuren aus `src/lib/hls-manifest.ts`
         (`transcribesSpokenDialog` / `describesMusicAndSound`) reichern das
         HoH/SDH-Flag passender `subtitleList`-Sprachen sowie `subtitleLanguages`
         an — ohne `.m3u8`-URLs an `convertSubtitleToSrt` durchzureichen.
       - HLS-Master-Manifest über `src/lib/hls-manifest.ts` für verifizierte
         `width`/`height` (inkl. `1920×1080`) und `bandwidthBps` (`bandwidth` /
         `averageBandwidth`) auswerten; bestätigte deutsche Tonspur als
         `audioLanguage: "de"` speichern. Fehlt eine gültige SRF-URN oder
         liefert `il.srgssr.ch` HTTP `404`, gibt `srfSource.enrich` unverändert
         `null` zurück (kein leeres `status: "ok"`, damit `genericSource`-MP4-
         Probing weiterhin greifen kann).
       - `src/sources/srf/srf.test.ts` in `test-matrix/domains/catalogue-sources.json`
         (`sources.unit`) aufnehmen.
  - **Abnahme:** Kausale Unit- und Dual-Backend-Integrationstests (SQLite +
    PostgreSQL 18) ohne Live-Netzwerk belegen: (a) SRF-Filmlisten-Item mit
    `?urn=...` wird ohne OAuth-Credentials über `il.srgssr.ch` angereichert
    (`validTo` → `availableUntil`, `subtitleList` VTT/TTML + HoH-Flag,
    `1920×1080`, `bandwidthBps`), während `mediathek-search` ohne OAuth weiterhin
    keinen fehlgeschlagenen `srf`-Live-Search-Aufruf auslöst; (b)
    `blockReason: "GEOBLOCK"` bzw. `"ENDDATE"` mit vergangenem `validTo` liefert
    fail-closed `status: "unavailable"` und bleibt stabil gecacht (kein
    Refetch-Loop); (c) `resolveStream` löst SRF-HLS auch ohne OAuth-Credentials
    auf; (d) SSRF-/Redirect-/Malformed-Antworten schlagen fail-closed fehl.
    Gates: `./scripts/pf check`,
    `./scripts/pf test --tier fast --tier contract --strict`,
    `./scripts/pf test --suite database.postgresql --strict`.

- [x] **F1.3 — Natives ORF-ON-Sendermodul (`src/sources/orf/`) & `(ÖGS)`-Gebärdensprache-Erkennung.** _(Umgesetzt: `src/sources/orf/{media,index,orf.test}.ts`, kanonisches `SOURCE_MODULE_IDS` inkl. `"orf"`, Unicode-sichere `(ÖGS)`-Erkennung & -Bereinigung, 7-Modul-Verdrahtung, Matrix & Doku inkl. `AGENTS.md`/`README`; `pf check`, `fast`/`contract` und `database.postgresql` grün.)_

  - **Voraussetzung:** keine (parallel zu `F1.1`/`F1.2` startbar).
  - **Owner:** `src/sources/orf/index.ts` (neu), `src/sources/orf/orf.test.ts`
    (neu), `src/sources/types.ts`, `src/sources/modules.ts`,
    `src/sources/enrichment-store.ts`, `src/sources/registry.ts`,
    `src/sources/generic/index.ts`, `src/orchestration/availability.ts`,
    `src/lib/language-editions.ts`, `src/matching/release-title.ts`,
    `src/sources/sources.test.ts`,
    `tests/integration/sources-enrichment-runtime.test.ts`,
    `test-matrix/domains/catalogue-sources.json`, `docs/providers.md`,
    `docs/architecture.md`, `README.md`, `README.de.md`, `AGENTS.md`.
  - **Umsetzung:**
    1. **Österreichische Gebärdensprache (`ÖGS`) erkennen & bereinigen (`src/lib/language-editions.ts`, `src/matching/release-title.ts`):**
       - `hasSignLanguageEvidence` um Unicode-/Trennzeichen-sicheres Pattern
         `/(?:^|[\s([{._-])(?:ÖGS|OEGS|DGS)(?=$|[\s)\]},._:-])/i` (kein
         ASCII-`\b` vor `Ö`!) und `/österreichische\s+gebärdensprache/i`
         erweitern.
       - `applyLanguageEdition` (`src/matching/release-title.ts`) mit demselben
         Unicode-sicheren Pattern ergänzen, sodass `(ÖGS)`/`ÖGS`/`OEGS`/`DGS`
         sauber entfernt werden und `includeSignLanguage: false` ORF-ÖGS-Varianten
         zuverlässig ausfiltert.
    2. **Salt-freies ORF-ON-Sendermodul & vollständige 7-Modul-Verdrahtung:**
       - Kanonisches `SOURCE_MODULE_IDS`-Tupel (`"ard"`, `"zdf"`, `"arte"`,
         `"srf"`, `"orf"`, `"youtube"`, `"generic"`) in `src/sources/types.ts`
         einführen und in `src/sources/enrichment-store.ts` (`mapRow`) nutzen,
         damit persistierte ORF-Zeilen beim Readback **nicht** auf `"generic"`
         herabgestuft werden.
       - `orfSource` in `src/sources/modules.ts` vor `genericSource` registrieren,
         in `src/sources/registry.ts` (`getProvidersOverview`) an `orfSource.getStatus!()`
         anbinden und in `src/orchestration/availability.ts` (`sourceDisplayName`)
         `sourceModule === "orf" || /^orf/i.test(channel)` sauber abbilden.
       - `orfSource`: `supportsStreaming: true`; `matches(item)` greift für
         `^ORF\b/i`-Kanäle sowie `https://on.orf.at/video/...`-URLs;
         `isEnabled()` liest `provider.orf.enabled === "true"` (ist ORF
         deaktiviert, liefert `enrich` ohne externe Abrufe `null`).
       - **Stufe 1 (Öffentliches `on.orf.at`-JSON-LD — strikt ohne API-Salts/Secrets):**
         SSRF-gesicherter HTTPS-Fetch (`hostname === "on.orf.at"`, ohne
         Port/Credentials, `redirect: "error"`, Byte-Cap `2 MiB`), parst
         `<script type="application/ld+json">` (`VideoObject`: `expires` →
         `availableUntil` + `SourceAvailability`) und prüft fail-closed auf
         DRM-Hinweise (`"is_drm_protected":true` → `status: "unavailable"`).
       - **Stufe 2 (HLS-Manifest-Inspektion via `src/lib/hls-manifest.ts`):**
         Liest ORF-`.m3u8`-Master-/Media-Playlists für echte `width`/`height`,
         `bandwidthBps` (`bandwidth` / `averageBandwidth`) und deklarierte
         Untertitel-Sprachen (`subtitleLanguages` inkl. HoH-Hinweis aus
         `transcribesSpokenDialog` / `describesMusicAndSound`); direkte
         Filmlisten-`url_subtitle`-Dateien (`.ttml`/`.xml`/`.vtt`, strikt keine
         `.m3u8`) landen als herunterladbare `SourceSubtitleTrack[]` in
         `SourceEnrichment.extraJson.subtitleTracks`. Bei HTTP-`403` auf dem
         Stream (AT-Geoblock von DE-IP) sauber `status: "unavailable"` melden
         (mit positivem Cache-TTL aus `saveStoredEnrichment`).
       - **Stufe 3 (Graceful Degradation):** Bei fehlerhaftem `on.orf.at`-HTML
         bleibt der Eintrag über HLS-Fakten + Filmlisten-Untertitel nutzbar und
         crasht niemals.
       - `genericSource`-Beschreibung, `test-matrix/domains/catalogue-sources.json`
         (`sources.unit`: `src/sources/orf/orf.test.ts`), `docs/providers.md`,
         `docs/architecture.md`, `README.md`, `README.de.md` und `AGENTS.md` auf
         7 Sendermodule aktualisieren.
  - **Abnahme:** Kausale Unit- und Dual-Backend-Integrationstests (SQLite +
    PostgreSQL 18) ohne Live-Netzwerk belegen: (a) ORF-HLS-Items werden über
    `orfSource` angereichert (`expires` → `availableUntil`, `1080p`/`720p`,
    `bandwidthBps`, `subtitleLanguages`, direkte Filmlisten-`subtitleTracks`)
    und beim Readback aus `SourceEnrichment` mit `sourceModule: "orf"` (nicht
    `"generic"`) geladen; (b) `(ÖGS)`-Titel werden als `signLanguage: true`
    erkannt, bei Standard-`LanguagePolicy` ausgefiltert und in
    `applyLanguageEdition` bereinigt; (c) DRM-geschützte oder per HTTP `403`
    geoblockte ORF-Items liefern `status: "unavailable"`; (d) SSRF-Negativfälle
    (fremde Hosts, Redirects, >2-MiB-HTML) schlagen fail-closed fehl; (e)
    `/api/providers` meldet `orf` über `orfSource.getStatus()`. Gates:
    `./scripts/pf check`, `./scripts/pf test --tier fast --tier contract --strict`,
    `./scripts/pf test --suite database.postgresql --strict`.

- [x] **F1.4 — ARTE-Sendermodul: HLS-Faktenparität (`bandwidthBps`, `subtitleLanguages`) & Entfernung der toten `mediathekviewweb.de`-Altlast.** _(Umgesetzt: `src/sources/arte/{hls,index,player}.ts`, `src/sources/sources.test.ts`, `docs/providers.md`; 0 `@/lib/mediathek-client`-Importe unter `src/sources/**`, 0 Knip-Findings, `pf check` und `fast`/`contract` grün.)_

  - **Voraussetzung:** keine (sofort parallel startbar).
  - **Owner:** `src/sources/arte/hls.ts`, `src/sources/arte/index.ts`,
    `src/sources/arte/player.ts`, `src/sources/arte/arte-consumer.test.ts`,
    `src/sources/sources.test.ts`, `docs/providers.md`.
  - **Umsetzung:**
    1. **HLS-Faktenparität ohne Zusatz-Request (`src/sources/arte/hls.ts`, `src/sources/arte/index.ts`):**
       - `parseArteHls` gibt aus dem bereits geladenen HLS-Master-Manifest
         zusätzlich `bandwidthBps` (`bandwidth` / `averageBandwidth` des
         gewählten Video-Variants) sowie deklarierte `#EXT-X-MEDIA:TYPE=SUBTITLES`-
         Sprachen (`subtitleLanguages`, inkl. HoH-Flag aus
         `transcribesSpokenDialog` / `describesMusicAndSound` und optionalen
         `format: "hls"`-Metadaten — ohne `.m3u8`-Playlisten an den Single-File-
         SRT-Konverter in `src/server/subtitles.ts` durchzureichen) zurück —
         0 zusätzliche HTTP-Aufrufe!
       - `arteSource.enrich` persistiert `bandwidthBps` (`extraJson.bandwidthBps`),
         `subtitleLanguages` und direkte `url_subtitle`-Tracks (falls vorhanden);
         `arteSource.enrichRenditions` reicht im HLS-/Progressive-Zweig
         (`arteSource.enrich`-Delegation) alle Felder (`subtitleLanguages`,
         `sourceSubtitleTracks`, `bandwidthBps`) vollständig weiter, sodass
         `batch-enrichment.ts`, `<newznab:attr name="subs">` und
         Newznab-Größenschätzung sie direkt nutzen.
    2. **Altlast-Bereinigung (`src/sources/arte/player.ts`, `src/sources/arte/index.ts`):**
       - Die ungenutzte Alt-Funktion `findArteCatalogueEditions` samt ihrem
         `queryMediathekView`-Import aus `src/sources/arte/player.ts` und dem
         Re-Export in `src/sources/arte/index.ts` entfernen (0 Aufrufer in `src/`
         und `tests/`; kein Modul unter `src/sources/**` importiert damit mehr
         `@/lib/mediathek-client`).
  - **Abnahme:** Kausale Unit-Tests (`arte-consumer.test.ts`, `sources.test.ts`)
    belegen: (a) ARTE-HLS-Enrichment liefert `bandwidthBps` und
    `subtitleLanguages` (inkl. HoH-Metadaten, ohne `.m3u8`-URLs an
    `convertSubtitleToSrt` durchzureichen) ohne zusätzlichen HTTP-Request; (b)
    `resolveArteSeriesEditions` bleibt unverändert grün; (c) 0 Importe von
    `@/lib/mediathek-client` unter `src/sources/**` und 0 Knip-6-Findings.
    Gates: `./scripts/pf check`,
    `./scripts/pf test --tier fast --tier contract --strict`.

---

## Phase 2 — Web-UI-Self-Service & Transparenz (`/shows`, `/search`, `/rulesets`, `/downloads`)

Ziel: Alle im Backend vorhandenen Fakten und Steuerungswege intuitiv in der
Desktop-Web-UI nutzbar machen — Episoden-Drilldown & 1-Klick-Match-Diagnose,
reichhaltige Suche, vollwertiger Ruleset-Editor mit Live-Test und sichere
Bulk-Aktionen in der Download-History.

- [x] **F2.1 — `/shows`: Aufklappbare Episoden-Ebene pro Serie & 1-Klick-Deep-Link in die Match-Diagnose.** _(Umgesetzt: `src/orchestration/episode-availability.ts`, `src/orchestration/availability.ts`, `src/app/shows/wanted-series-table.tsx`, `src/app/shows/page.tsx`, `src/app/logs/page.tsx`, `src/app/logs/match-debugger.tsx`, `test-matrix/domains/metadata-inventory.json`, `tests/integration/metadata-inventory-runtime.test.ts`, `docs/architecture.md`; `pf check`, `fast`/`contract`, `database.postgresql`, `pf build` sowie Desktop-Visual-QA auf `/shows` → `/logs` mit 0 Konsolen-/Netzwerkfehlern grün.)_

  - **Voraussetzung:** keine (profitiert von Ablaufdaten aus `F1.2`/`F1.3`).
  - **Owner:** `src/orchestration/availability.ts`,
    `src/orchestration/episode-availability.ts` (neu, Modularisierung < 450 LOC),
    `src/app/api/inventory/route.ts`, `src/app/shows/page.tsx`,
    `src/app/shows/wanted-series-table.tsx` (neu, entlastet das 522-LOC-`shows/page.tsx`),
    `src/app/logs/page.tsx`, `src/app/logs/match-debugger.tsx`,
    `tests/integration/metadata-inventory-runtime.test.ts`,
    `test-matrix/domains/metadata-inventory.json`, `docs/architecture.md`.
  - **Umsetzung:**
    1. **Episoden-Ebene in `computeInventoryAvailability` (`src/orchestration/episode-availability.ts`, `src/orchestration/availability.ts`):**
       - `WantedSeriesAvailability` um `episodes: WantedEpisodeAvailability[]`
         (gedeckelt auf max. 50 fehlende Episoden pro Serie, sortiert nach
         Staffel/Episode; bestehendes `sampleEpisodes` bleibt für
         Abwärtskompatibilität erhalten) erweitern: `seasonNumber`,
         `episodeNumber`, `title`, `airDate`, `status` (`"available" | "ad_or_ov_only" | "not_found"`),
         `earliestAvailableUntil`, `sources`, `matchExplainHref`
         (`/logs?tab=match&kind=series&tvdbId=<id>&season=<S>&episode=<E>`).
       - Zuordnung fehlender Episoden rein lesend gegen die bereits geladenen
         `seriesCandidates` (Katalog-Titel via `parseEpisodeFromTitle`,
         Airdate-Abgleich und exakte YouTube-`sourceRef.programme`-Koordinaten)
         — **0 zusätzliche DB-Queries oder externe API-Calls**.
       - Auch auf Serien- und Film-Ebene `matchExplainHref` ausliefern
         (`/logs?tab=match&kind=series&tvdbId=<id>` bzw.
         `/logs?tab=match&kind=movie&tmdbId=<id>`) und
         `"src/orchestration/episode-availability.ts"` in
         `test-matrix/domains/metadata-inventory.json` (`metadata-inventory.sources`)
         aufnehmen.
    2. **Aufklappbare Zeilen auf `/shows` (`src/app/shows/wanted-series-table.tsx`, `src/app/shows/page.tsx`):**
       - Serien-Tabelle aus `shows/page.tsx` in `wanted-series-table.tsx`
         auslagern (beide Dateien < 450 LOC).
       - Pro Serie ein Aufklapp-Button (Mausklick), der die konkreten
         fehlenden `SxxEyy`-Episoden mit eigenem Status-, Sender- und
         Ablauf-Badge anzeigt, plus Link/Button **„Match prüfen“** je Serie,
         Episode und Film.
    3. **Kontrollierte Tabs & Deep-Link-Auto-Start in `/logs` (`src/app/logs/page.tsx`, `src/app/logs/match-debugger.tsx`):**
       - `<Tabs>` auf `/logs` von unkontrolliertem `defaultValue` auf
         kontrolliertes `value={activeTab}` umstellen und URL-Query-Parameter
         (`tab=match`, `kind=series|movie`, `tvdbId`/`tmdbId`, `season`,
         `episode`) Next-16-Build-sicher (Client-`window.location.search`-Read
         analog `/search` oder `<Suspense>`-Grenze) auswerten.
       - `MatchDebugger` um optionale Initial-Props + `useRef`-One-Shot-Guard
         erweitern, sodass ein Deep-Link den schreibfreien Dry-Run
         (`POST /api/diagnostics/match-explain`) exakt einmal automatisch
         startet (auch bei `PINGUFUNK_WRITES_ENABLED=0`).
  - **Abnahme:** Tests auf disposable SQLite + PostgreSQL 18 belegen korrekte
    Episoden-Verfügbarkeit (inkl. YouTube-Binding & `ad_or_ov_only`) und
    `matchExplainHref`-Erzeugung ohne Zusatz-Writes. Desktop-only Visual QA
    (`pingufunk-visual-qa`) auf `/shows` (Serie per Maus aufklappen,
    Episoden-Zeilen prüfen, Klick auf _Match prüfen_) → `/logs` (Tab
    _Match-Diagnose_ öffnet vorbefüllt mit Dry-Run-Ergebnis), Matched-Screenshots,
    0 Konsolen- und 0 Netzwerkfehler. Gates: `./scripts/pf check`,
    `./scripts/pf test --tier fast --tier contract --strict`,
    `./scripts/pf test --suite database.postgresql --strict`, `./scripts/pf build`.

- [x] **F2.2 — `/search`: Zero-Latency-`SourceEnrichment`-Badges, Sender-Filter & Ziel-Kategorie-Auswahl.** _(Umgesetzt: `src/app/api/search/route.ts`, `src/hooks/use-content-search.ts`, `src/app/search/page.tsx`, `src/lib/ui-enqueue.ts`, `tests/integration/protocol-sab-newznab-runtime.test.ts`, `docs/architecture.md`; `pf check`, `fast`/`contract`, `database.postgresql`, `pf build` sowie Desktop-Visual-QA auf `/search` mit 0 Konsolen-/Netzwerkfehlern grün.)_

  - **Voraussetzung:** keine (profitiert direkt von `F1.1`–`F1.4`).
  - **Owner:** `src/app/api/search/route.ts`, `src/hooks/use-content-search.ts`,
    `src/app/search/page.tsx`,
    `tests/integration/protocol-sab-newznab-runtime.test.ts`, `docs/architecture.md`.
  - **Umsetzung:**
    1. **Zero-Latency Enrichment-Hydrierung & Sender-Filter (`src/app/api/search/route.ts`):**
       - Für alle Nicht-ARTE-Treffer (ARD, ZDF, SRF, ORF, YouTube, Generic)
         ausschließlich rein lesendes `getStoredEnrichments` + `applyStoredFacts`
         anwenden (keine blockierende Live-API-Lawine; bestehende
         ARTE-Auflösung bleibt unverändert).
       - Optionalen Query-Parameter `channel` (`<= 64` Zeichen, keine
         Steuerzeichen `/[\x00-\x1f\x7f]/`, in die Duplikat-Parameter-Prüfung
         aufgenommen; ungültige Werte → HTTP `400`) unterstützen.
       - Antwort um `channels: string[]` (distinkte Sender der kompletten
         Treffermenge vor dem `channel`-Filter) sowie je `SearchResult` um die
         über `CatalogueMetadata` hinaus fehlenden Anreicherungs-Fakten
         (`resolution`, `subtitleLanguages`, `availableUntil`) ergänzen.
    2. **UI-Filter, Badges & Kategorie-Auswahl (`src/hooks/use-content-search.ts`, `src/app/search/page.tsx`):**
       - `useContentSearch` um optionalen `channel`-Parameter und `channels`-State
         erweitern; auf `/search` Sender-Filter-Leiste (inkl. `?channel=`
         URL-Sync über `window.history.replaceState`) sowie kompakte Badges je
         Ergebnis (Auflösung, Ton-Sprache, Untertitel-Sprachen,
         `formatExpiryBadge(availableUntil)` aus `src/lib/expiry-format.ts`,
         AD/DGS/OV-Hinweis) rendern.
       - Ziel-Kategorie-Select für den manuellen Download-Button (geladen aus
         `GET /api/downloads?queueLimit=1&historyLimit=1` `categories`:
         `sonarr`, `radarr`, `tv`, `movies`, `default` plus konfigurierte
         `download.categories`; Default korrigiert auf `movies`/`tv`/`default`
         statt bisherigem Singulär-`"movie"`).
  - **Abnahme:** Integrationstests auf SQLite + PostgreSQL 18 belegen: (a)
    `/api/search` hydriert gecachte `SourceEnrichment`-Fakten (`resolution`,
    `audioLanguage`, `subtitleLanguages`, `availableUntil`) für ARD/ZDF/SRF/ORF
    ohne externe HTTP-Calls; (b) `channel=` filtert exakt, liefert `channels[]`
    und weist ungültige/doppelte `channel`-Parameter mit `400` ab. Desktop-only
    Visual QA (`pingufunk-visual-qa`) auf `/search` (Suche, Sender-Filter-Klick,
    Badges-Sichtprüfung, Kategorie-Auswahl), Matched-Screenshots, 0 Konsolen-
    und 0 Netzwerkfehler. Gates: `./scripts/pf check`,
    `./scripts/pf test --tier fast --tier contract --strict`,
    `./scripts/pf test --suite database.postgresql --strict`, `./scripts/pf build`.

- [x] **F2.3 — `/rulesets`: Interaktiver Ruleset-Editor, Neuanlage, Strategie-Angleichung & Katalog-Dry-Run.** _(Umgesetzt: `src/matching/ruleset-eval.ts`, `src/matching/series-rulesets.ts`, `src/lib/config-backup.ts`, `src/lib/config-backup.test.ts`, `src/app/api/rulesets/route.ts`, `src/app/api/rulesets/test/route.ts`, `src/app/rulesets/ruleset-editor-dialog.tsx`, `src/app/rulesets/page.tsx`, `tests/integration/settings-runtime.test.ts`, `docs/architecture.md`; `pf check`, `fast`/`contract`, `database.postgresql`, `pf build` sowie Desktop-Visual-QA auf `/rulesets` mit 0 Konsolen-/Netzwerkfehlern grün.)_

  - **Voraussetzung:** keine (unabhängig startbar).
  - **Owner:** `src/app/api/rulesets/route.ts`,
    `src/app/api/rulesets/test/route.ts` (neu), `src/matching/ruleset-eval.ts`
    (neu, extrahierte pure Filter-/Regex-Auswertung gemeinsam mit
    `src/matching/series-rulesets.ts`), `src/matching/series-rulesets.ts`,
    `src/matching/rulesets.ts`, `src/lib/config-backup.ts`,
    `src/lib/config-backup.test.ts`, `src/app/rulesets/page.tsx`,
    `src/app/rulesets/ruleset-editor-dialog.tsx` (neu),
    `tests/integration/settings-runtime.test.ts`, `docs/architecture.md`.
  - **Umsetzung:**
    1. **Kanonische `MatchingStrategy`-Angleichung & geteilte Auswertung (`src/matching/ruleset-eval.ts`, `src/matching/series-rulesets.ts`, `src/lib/config-backup.ts`):**
       - Alle 5 realen Enum-Werte aus `src/types/index.ts` (`SeasonAndEpisodeNumber`,
         `ItemTitleExact`, `ItemTitleIncludes`, `ItemTitleEqualsAirdate`,
         `ByAbsoluteEpisodeNumber`) durchgängig in Ruleset-API, Editor,
         UI-Badges und `configBackupRulesetSchema` (`src/lib/config-backup.ts`,
         bisher fehlten `ItemTitleEqualsAirdate` und `ByAbsoluteEpisodeNumber`;
         historisches `"ByAirDate"` im Import-Pfad sauber auf
         `"ItemTitleEqualsAirdate"` normalisieren) vereinheitlichen.
       - Pure Filter-/Regex-Evaluation (`filterMatches`, `extractValueUsingRegex`,
         `buildTitleFromRegexRules`, sichere Regex-Prüfung mit Längenlimit 512
         Zeichen und Schutz gegen verschachtelte ReDoS-Quantifier) inkl.
         expliziter Behandlung aller 5 Strategien (auch `ByAbsoluteEpisodeNumber`
         via `episodeRegex` im Dry-Run & Matcher) in `src/matching/ruleset-eval.ts`
         bündeln, damit Live-Matching und Dry-Run garantiert identische
         Ergebnisse liefern.
    2. **Gehärtete Ruleset-API (`src/app/api/rulesets/route.ts`):**
       - Strikte Zod-Validierung für `POST` (Neuanlage via `prisma.generatedRuleset.create`
         oder Update via `id`) inkl. strukturierter Prüfung jedes `Filter`- und
         `TitleRegexRule`-Objekts, Regex-Syntax-/ReDoS-Prüfung, `409` bei
         Prisma `P2002` (doppeltes `(tvdbId, topic)`) und `404` bei Prisma
         `P2025` (unbekannte `id` bei Update/Delete).
       - CSRF-Guard (`checkCsrfOrigin`) und `writesEnabled()` (`503`) strikt
         durchsetzen; nach jeder Änderung `loadGeneratedRulesets()`,
         `rulesetsCache.clear()` und `clearMetadataCaches()` ausführen.
    3. **Schreibfreier Ruleset-Dry-Run (`POST /api/rulesets/test`):**
       - CSRF- & `src/proxy.ts`-geschützter Zero-Write-Endpunkt (funktioniert
         auch bei `PINGUFUNK_WRITES_ENABLED=0`): nimmt einen Ruleset-Entwurf
         entgegen, lädt max. 25 lokale `CatalogueStore`-Einträge zum angegebenen
         `topic`, wertet sie über `src/matching/ruleset-eval.ts` aus und liefert
         pro Kandidat extrahierte Staffel-/Episoden-Koordinaten bzw. den
         Filter-Ablehnungsgrund zurück.
    4. **Interaktiver Editor auf `/rulesets` (`src/app/rulesets/page.tsx`, `src/app/rulesets/ruleset-editor-dialog.tsx`):**
       - Veraltete Badges (`TitleMatch`/`DateBased`) auf die 5 kanonischen
         Strategie-Werte korrigieren.
       - Buttons **„Neues Ruleset“** und **„Bearbeiten“** (pro Zeile) öffnen den
         Dialog (Topic, TVDB-ID, Show-Name, Deutscher Name, Strategie,
         `seasonRegex`, `episodeRegex`, `filters`, `titleRegexRules`) mit
         Inline-Validierung und integriertem Button **„Gegen Katalog testen“**,
         der die Dry-Run-Treffer direkt im Dialog anzeigt.
  - **Abnahme:** Unit- und Integrationstests auf SQLite + PostgreSQL 18 belegen:
    (a) Create/Update/Delete von Custom-Rulesets inkl. Ablehnung kaputter oder
    ReDoS-anfälliger Regex, ungültiger Strategie, `409`-Duplikat, `404`-ID,
    CSRF-Cross-Origin (`403`) und Maintenance-Mode (`503`); (b)
    `config-backup.test.ts` bestätigt Export/Import-Roundtrip aller 5
    `MatchingStrategy`-Werte; (c) `POST /api/rulesets/test` liefert identische
    Ergebnisse zum Matcher bei 0 DB-Writes (auch im Wartungsmodus). Desktop-only
    Visual QA (`pingufunk-visual-qa`) auf `/rulesets` (Neuanlage, Dry-Run-Test,
    Bearbeiten, Reload-Readback, Löschen), Matched-Screenshots, 0 Konsolen- und
    0 Netzwerkfehler. Gates: `./scripts/pf check`,
    `./scripts/pf test --tier fast --tier contract --strict`,
    `./scripts/pf test --suite database.postgresql --strict`, `./scripts/pf build`.

- [x] **F2.4 — `/downloads`: Bulk-Aktionen für die History (Abgeschlossene leeren & Fehlgeschlagene wiederholen).** _(Abgeschlossen: `deleteHistoryItemsDetailed` mit Status-Filtern `"all" | "completed" | "failed"` inkl. Shared-File-Skipping und kompatibler `deleteHistoryItems`-Signatur, `retryFailedDownloads` mit Isolierung korrupter Altzeilen, getrennte `queue`/`history`-Delete-Schemas & `retry_failed` in `/api/downloads`, neue `HistorySection` inkl. bestätigtem `AlertDialog` mit standardmäßig deaktivierter `delFiles`-Checkbox auf `/downloads`; Dual-Backend-Tests SQLite + PG 18, `pf check`, `fast`/`contract`, `pf build` und Desktop-Visual-QA ohne Konsolen-/Netzwerkfehler grün.)_

  - **Voraussetzung:** keine (unabhängig startbar).
  - **Owner:** `src/downloads/history.ts`, `src/downloads/download.ts`,
    `src/app/api/downloads/route.ts`, `src/app/downloads/page.tsx`,
    `tests/integration/download-read-runtime.test.ts`, `docs/architecture.md`.
  - **Umsetzung:**
    1. **Backend-Bulk-Operationen (`src/downloads/history.ts`, `src/downloads/download.ts`, `src/app/api/downloads/route.ts`):**
       - `deleteHistoryItems` um Status-Filter (`"all" | "completed" | "failed" | string[]`)
         erweitern; bestehende SAB-API-Signatur (`"all" | string[]`) bleibt
         100 % kompatibel. Bei `delFiles: true` bleiben geteilte Dateien anderer
         Jobs weiterhin über `UnsafeDownloadPathError` geschützt (bei Bulk-Status-
         Löschung betroffene Zeile überspringen & in `skipped` zählen statt halb
         abzubrechen).
       - Neue Funktion `retryFailedDownloads(limit = 50)` in
         `src/downloads/history.ts` (und Re-Export über `src/downloads/download.ts`):
         reiht bis zu `limit` fehlgeschlagene History-Jobs über `retryDownload`
         sauber neu ein (einzelne korrupte Altzeilen isoliert überspringen) und
         meldet `{ retried, skipped, nzo_ids }`.
       - `POST /api/downloads`: Schema sauber trennen — für `target: "history"`
         zusätzlich `ids: "completed" | "failed" | "all"` (mit `delFiles` Default
         `false`; bei Bulk-Filter auf leerer Menge idempotent `200 { status: true, deleted: 0 }`,
         während explizite `idListSchema` und `target: "queue"` ihren Vertrag
         unverändert behalten), sowie neue Aktion `action: "retry_failed"` (CSRF +
         `writesEnabled()`, saubere `recordActivity`-Formatierung für String- und
         Array-`ids`).
    2. **Bestätigte Bulk-Buttons im History-Tab (`src/app/downloads/page.tsx`):**
       - Button **„Alle fehlgeschlagenen wiederholen“** (sichtbar/aktiv bei
         vorhandenen `Failed`-Einträgen) und **„Abgeschlossene leeren“** (öffnet
         `AlertDialog` mit expliziter Opt-in-Checkbox _„Dateien auf Datenträger
         mitlöschen“_, standardmäßig **deaktiviert**).
  - **Abnahme:** Integrationstests auf SQLite + PostgreSQL 18 belegen: (a)
    `ids: "completed"` löscht ausschließlich `completed`-Zeilen und belässt
    `failed`- und aktive Queue-Zeilen unberührt; (b) `target: "queue"` lehnt
    `ids: "completed"` mit `400` ab; (c) `delFiles: false` belässt Dateien auf
    der Platte; (d) `retry_failed` reiht fehlgeschlagene Jobs neu ein und
    isoliert eine korrupte Zeile sauber; (e) `503` unter
    `PINGUFUNK_WRITES_ENABLED=0` und `403` bei fremdem Origin. Desktop-only
    Visual QA (`pingufunk-visual-qa`) auf `/downloads` (History-Tab: Dialoge &
    Aktionen per Maus, 0 Konsolen-/Netzwerkfehler). Gates: `./scripts/pf check`,
    `./scripts/pf test --tier fast --tier contract --strict`,
    `./scripts/pf test --suite database.postgresql --strict`, `./scripts/pf build`.

---

## Phase 3 — Download-Hygiene, MKV-Metadaten & Sync-Alarme

Ziel: Saubere Dateisystem- und Datenbank-Hygiene (ohne blindes Löschen),
wertigere MKV-Container-Metadaten über alle Transporte und proaktive Warnungen
bei wiederholten Hintergrund-Sync-Ausfällen.

- [x] **F3.1 — Sidecar-`.srt`-Cleanup-Fix & konfigurierbare DB-History-Retention.** _(Abgeschlossen: `deleteHistoryItem(..., true)` entfernt in eigenen Job-Ordnern nun auch zugehörige `<base>.*.srt`-Sidecars strikt ohne Symlink-Verfolgung und gegen DB-Referenzen abgesichert vor `removeEmptyJobDirectory`; neues zyklenfreies Leaf-Modul `src/server/history-retention.ts` mit `pruneDownloadHistory(lease?)` & 6h-Scheduler in `supervisor.ts`/`download-manager.ts`/`instrumentation.ts` (strikt DB-only unter `WorkerLease` + `writesEnabled()`); neue Settings `download.historyRetentionDays`/`download.historyMaxEntries` inkl. `HistoryRetentionCard` & `config-backup`-Roundtrip; Dual-Backend-Tests SQLite + PG 18, `pf check`, `fast`/`contract`, `pf build` und Desktop-Visual-QA auf `/settings` ohne Konsolen-/Netzwerkfehler grün.)_

  - **Voraussetzung:** keine (unabhängig startbar).
  - **Owner:** `src/downloads/history.ts`, `src/server/history-retention.ts`
    (neu, zyklenfreies Leaf-Modul unter `src/server/`),
    `src/server/download-manager.ts`, `src/server/worker/supervisor.ts`,
    `src/instrumentation.ts`, `src/lib/settings-schema.ts`,
    `src/contexts/settings-context.tsx`,
    `src/app/settings/history-retention-card.tsx` (neu, hält
    `general-settings-cards.tsx` unabhängig von `F3.4` unter 450 LOC),
    `src/app/settings/general-settings-cards.tsx`,
    `tests/integration/download-read-runtime.test.ts`,
    `tests/integration/settings-runtime.test.ts`, `docs/architecture.md`.
  - **Umsetzung:**
    1. **Sidecar-`.srt`-Cleanup-Bugfix (`src/downloads/history.ts`):**
       - Löscht `deleteHistoryItem(nzoId, true)` eine lokale Videodatei
         `<category>/<jobDir>/<base>.mp4` (oder `.mkv`) innerhalb eines eigenen
         Job-Ordners (mindestens Tiefe `<category>/<jobDir>` analog
         `removeEmptyJobDirectory`), werden im selben Ordner auch zugehörige
         Sidecar-Untertitel (`<base>.*.srt`, strikt ohne Symlink-Verfolgung via
         `lstat`, einzeln über `assertLocalFileSafeForRemoval` geprüft und gegen
         andere DB-Referenzen abgesichert) mitentfernt, sodass
         `removeEmptyJobDirectory` leere MP4+SRT-Ordner zuverlässig abräumt.
    2. **Konfigurierbare DB-History-Retention (ausschließlich DB-Zeilen, niemals Dateien!):**
       - Zwei neue nicht-geheime Settings in `src/lib/settings-schema.ts`
         (konsistenter Singular-Präfix `download.*`, automatisch vom
         `pingufunk_config_v1`-Backup abgedeckt):
         `download.historyRetentionDays` (`integer`, `0..365`, Einheit `"days"`,
         Default `0` = aus) und `download.historyMaxEntries` (`integer`,
         `0..10000`, Default `0` = unbegrenzt) samt eigener kompakter Karte
         `HistoryRetentionCard` (`src/app/settings/history-retention-card.tsx`,
         eingebunden in `GeneralSettingsCards`, inkl. Hinweis _„Empfohlen ≥ 7
         Tage, damit Sonarr/Radarr fertige Downloads sicher importieren
         können“_) und Typen in `src/contexts/settings-context.tsx`.
       - Zyklenfreies Leaf-Modul `src/server/history-retention.ts` mit
         `pruneDownloadHistory(lease?)`, `startHistoryRetentionScheduler()` und
         `stopHistoryRetentionScheduler()` (kein Zyklus mit
         `downloads/history.ts` → `queue-mutations.ts` → `download-manager.ts` →
         `supervisor.ts`!): entfernt unter `writesEnabled()` und exklusivem
         `WorkerLease` ausschließlich älteste `completed`/`failed`-DB-Zeilen
         außerhalb der konfigurierten Grenzen — **niemals** aktive Queue-Zeilen
         und **niemals** Dateien auf dem Datenträger.
       - Aufruf am Ende eines Queue-Drains in `src/server/worker/supervisor.ts`
         sowie periodisch alle 6 Stunden über `src/server/download-manager.ts` →
         `src/instrumentation.ts` (inkl. sauberem Stop im Shutdown-Handler),
         damit die Retention auch bei Download-Flaute sicher und
         multi-prozess-fest greift.
  - **Abnahme:** Tests auf disposable SQLite + PostgreSQL 18 belegen: (a)
    `deleteHistoryItem(..., true)` entfernt MP4, zugehörige Sidecar-`.srt` und
    den leeren Job-Ordner, ohne fremde Dateien oder Symlinks anzutasten; (b)
    `pruneDownloadHistory()` respektiert sowohl `RetentionDays` als auch
    `MaxEntries`, lässt aktive Queue-Jobs und Dateien auf der Platte unberührt
    und ist unter `PINGUFUNK_WRITES_ENABLED=0` ein No-Op; (c) Settings-Roundtrip
    inkl. `config-backup` und Desktop-only Visual QA (`pingufunk-visual-qa`) auf
    `/settings` (Tab _Allgemein_), Matched-Screenshots, 0 Konsolen-/Netzwerkfehler.
    Gates: `./scripts/pf check`,
    `./scripts/pf test --tier fast --tier contract --strict`,
    `./scripts/pf test --suite database.postgresql --strict`, `./scripts/pf build`.

- [x] **F3.2 — Read-Only-Orphan-Scanner & bestätigte Dateibereinigung (`/settings` Tab _System_).** _(Abgeschlossen: sicherer Read-Only-Orphan-Scanner in `src/server/orphan-scanner.ts` mit 10-Minuten-Altersgrenze, Symlink-Ausschluss, verschachteltem `<base>/incomplete`-Duplikatschutz, DB-/Mapping-/`jobDirectoryName`-Abgleich, 500er-Cap und strikt relativen Pfaden; `/api/system/orphans` (GET auch unter Maintenance `200`, POST CSRF + `writesEnabled()` + erneute Verifikation + leeres Job-Dir-Cleanup); `OrphanFilesCard` im Tab *System*; Matrix-Einbindung in `test-matrix/domains/downloads-transports.json`; Unit- & Dual-Backend-Tests SQLite + PG 18, `pf check`, `fast`/`contract`, `pf build` und Desktop-Visual-QA ohne Konsolen-/Netzwerkfehler grün.)_

  - **Voraussetzung:** keine (unabhängig startbar).
  - **Owner:** `src/server/orphan-scanner.ts` (neu),
    `src/server/orphan-scanner.test.ts` (neu),
    `src/app/api/system/orphans/route.ts` (neu),
    `src/app/settings/orphan-files-card.tsx` (neu), `src/app/settings/page.tsx`,
    `tests/integration/download-read-runtime.test.ts`,
    `test-matrix/domains/downloads-transports.json`, `docs/architecture.md`.
  - **Umsetzung:**
    1. **Sicherer Orphan-Scanner (`src/server/orphan-scanner.ts`):**
       - Scannt `DOWNLOAD_FOLDER_PATH` (Tiefe max. 3 unterhalb bekannter
         Kategorien) und `DOWNLOAD_TEMP_PATH` rein lesend, überspringt dabei
         `DOWNLOAD_TEMP_PATH` beim Scan von `DOWNLOAD_FOLDER_PATH` (Standard
         `<base>/incomplete` liegt innerhalb des Root — keine Doppelzählung!),
         ignoriert Symlinks vollständig (`entry.isSymbolicLink()`) und deckelt die
         Ergebnisliste auf max. 500 Einträge (`truncated: boolean`).
       - Gleicht alle gefundenen Dateien gegen sämtliche `Download`-DB-Zeilen ab
         (sowohl `filePath` normalisiert inkl. `DOWNLOAD_FOLDER_PATH_MAPPING`-
         Rückabbildung als auch `jobDirectoryName(row.title, row.id)` in
         `complete` und `temp`) und schließt alles mit `mtime < 10 min` strikt
         aus (Schutz laufender Transfers und aktiver Sonarr-/Radarr-Importe).
       - Liefert ausschließlich relative Pfade, Bereich (`"complete" | "temp"`),
         Größe in Bytes und Änderungsdatum (niemals absolute Host-Pfade).
    2. **API-Endpunkt (`src/app/api/system/orphans/route.ts`):**
       - Automatisch durch `src/proxy.ts` geschützt.
       - `GET /api/system/orphans`: rein lesend (funktioniert auch im
         Wartungsmodus `PINGUFUNK_WRITES_ENABLED=0`).
       - `POST /api/system/orphans`: CSRF- & `writesEnabled()`-geschützt; nimmt
         `{ items: Array<{ scope: "complete" | "temp"; relativePath: string }> }`
         (1..50 Einträge, strikt ohne `..`, NUL oder führenden `/`), verifiziert
         jeden Pfad unmittelbar vor dem Löschen erneut gegen DB-Referenzen,
         `mtime >= 10 min` und `assertLocalFileSafeForRemoval`, löscht einzeln
         und räumt nur eigene leere Job-Ordner non-rekursiv auf.
    3. **UI im Tab _System_ (`src/app/settings/orphan-files-card.tsx`, `src/app/settings/page.tsx`):**
       - Neue Karte `OrphanFilesCard` direkt unter `<SystemInfoCard />` im Tab
         _System_: Button **„Verwaiste Dateien prüfen“**, tabellarische Anzeige
         mit Bereich-Badge, Größe, Alter, Checkbox-Auswahl und `AlertDialog`-
         bestätigtem Löschen.
       - `src/server/orphan-scanner.test.ts` in `test-matrix/domains/downloads-transports.json`
         (`transports.unit`) sowie `"src/app/api/system/orphans/**"` in
         `downloads-transports.paths` ergänzen.
  - **Abnahme:** Unit- und Dual-Backend-Integrationstests (SQLite + PostgreSQL 18)
    mit isolierten `mkdtemp`-Verzeichnissen belegen: (a) verwaiste Altdateien
    in `complete` und `temp` (inkl. verschachteltem `<base>/incomplete`) werden
    ohne Duplikate gefunden; (b) Dateien mit `mtime < 10 min`, DB-referenzierte
    Dateien (inkl. `DOWNLOAD_FOLDER_PATH_MAPPING`) und Symlinks bleiben geschützt;
    (c) Path-Traversal (`../`), Cross-Origin-POST (`403`) und Maintenance-Mode
    (`503` auf POST, `200` auf GET) verhalten sich fail-closed. Desktop-only
    Visual QA (`pingufunk-visual-qa`) auf `/settings` (Tab _System_),
    Matched-Screenshots, 0 Konsolen-/Netzwerkfehler. Gates: `./scripts/pf check`,
    `./scripts/pf test --tier fast --tier contract --strict`,
    `./scripts/pf test --suite database.postgresql --strict`, `./scripts/pf build`.

- [x] **F3.3 — Verlustfreie MKV-Container-Metadaten (`title`, `date`, Sender) über MP4, HLS & YouTube.** _(Abgeschlossen: Pure FFmpeg-Argument-Helfer inkl. `sanitizeMkvMetadata`/`buildMkvMetadataArgs`/`buildSubtitleMuxArgs` nach `src/server/ffmpeg-args.ts` ausgelagert (`ffmpeg.ts` jetzt 433 LOC); `MkvContainerMetadata` & `mkvMetadata` in `src/types/provider.ts`; einmaliger lokaler `CatalogueStore.findDownloadMetadataByVideoUrl`-Lookup auf SQLite + PostgreSQL mit kompatiblem `findSubtitleUrlByVideoUrl`-Wrapper; verlustfreies Tagging (`title`, ISO-`date`, `comment=Sender: ...`) im selben `-c copy`-Durchgang über MP4, HLS und YouTube sowie Erhalt via `-map_metadata 0` bei `muxSubtitlesIntoMkv` und `correctGermanAudioTag`; Unit- & reale `ffmpeg`/`ffprobe`-Dual-Backend-Integrationstests SQLite + PG 18, `pf check` und `fast`/`contract` grün.)_

  - **Voraussetzung:** keine (unabhängig startbar).
  - **Owner:** `src/server/ffmpeg-args.ts` (neu, entlastet das 524-LOC-`ffmpeg.ts`),
    `src/server/ffmpeg.ts`, `src/server/worker/job-runner.ts`,
    `src/types/provider.ts`, `src/transports/hls.ts`,
    `src/transports/hls-downloader.ts`, `src/transports/youtube.ts`,
    `src/catalogue/types.ts`, `src/catalogue/store-pg.ts`,
    `src/catalogue/store-sqlite.ts`, `src/server/subtitles.ts`,
    `src/server/ffmpeg.test.ts`,
    `tests/integration/source-workers-runtime.test.ts`, `docs/architecture.md`.
  - **Umsetzung:**
    1. **Sanitisierte Container-Tags & Argument-Helfer (`src/types/provider.ts`, `src/server/ffmpeg-args.ts`, `src/server/ffmpeg.ts`):**
       - Pure FFmpeg-Argument-Helfer (`buildSubtitleMuxArgs`, `sanitizeMkvMetadata`,
         `buildMkvMetadataArgs`) nach `src/server/ffmpeg-args.ts` auslagern,
         damit `src/server/ffmpeg.ts` deutlich unter 450 LOC rückt.
       - Optionales Interface `MkvContainerMetadata { title?: string; date?: string; broadcaster?: string }`
         in der Basis-Typschicht `src/types/provider.ts` definieren (keine
         Aufwärts-Abhängigkeit von `src/types/` auf `src/server/`!) und an
         `convertMp4ToMkv`, `muxSubtitlesIntoMkv` (inkl. `-map_metadata 0`,
         damit vorhandene Container-Tags beim Untertitel-Mux erhalten bleiben)
         und `mergeVideoAudio` ergänzen.
       - Steuerzeichen/NUL/Zeilenumbrüche strikt entfernen, max. 250 Zeichen;
         verlustfrei per `-metadata title=...`, `-metadata date=...` (ISO
         `YYYY-MM-DD`) und `-metadata comment=Sender: ...` im selben `-c copy`-
         Durchgang schreiben (0 Re-Encoding, 0 Zusatz-CPU).
    2. **Einmaliger lokaler Metadaten-Lookup & Single-Pass über alle 3 Transporte (`src/catalogue/*`, `src/server/subtitles.ts`, `src/server/worker/job-runner.ts`, `src/types/provider.ts`, `src/transports/{hls,hls-downloader,youtube}.ts`):**
       - `CatalogueStore` (`store-sqlite.ts` und `store-pg.ts`) um
         `findDownloadMetadataByVideoUrl(videoUrl): Promise<{ urlSubtitle: string | null; channel: string; broadcastAt: number } | null>`
         erweitern (bestehendes `findSubtitleUrlByVideoUrl` bleibt kompatibler
         Wrapper) — **ein** lokaler Lookup pro Download statt doppelter Scans,
         0 externe API-Calls, 0 Token-Bloat.
       - Optionales `mkvMetadata?: MkvContainerMetadata` in `SourceDownloadContext`
         (`src/types/provider.ts`) übergeben, sodass MP4 (`convertMp4ToMkv`),
         HLS (`downloadHlsStream` → `mergeVideoAudio`) und YouTube
         (`youtubeDownloadAdapter` → `mergeVideoAudio`) die Container-Tags
         direkt im ersten Mux-Durchgang schreiben (Fallback nur `Download.title`,
         falls kein Katalog-Eintrag existiert).
  - **Abnahme:** Unit-Tests (`src/server/ffmpeg.test.ts`) und Dual-Backend-
    Integrationstests (SQLite + PostgreSQL 18) mit lokalem `ffmpeg`/`ffprobe`
    belegen: (a) erzeugte MKVs über MP4, HLS und YouTube enthalten die gesetzten
    `title`/`date`/`comment`-Container-Tags bei bitgenauer Stream-Kopie (und
    bleiben nach `muxSubtitlesIntoMkv` und `correctAudioLanguage` erhalten);
    (b) Steuerzeichen werden bereinigt; (c) fehlende Katalog-Einträge verzögern
    oder brechen den Download niemals ab. Gates: `./scripts/pf check`,
    `./scripts/pf test --tier fast --tier contract --strict`,
    `./scripts/pf test --suite database.postgresql --strict`.

- [x] **F3.4 — Webhook-Alarm bei wiederholten Katalog-/Arr-Sync-Störungen.** _(Abgeschlossen: `NotificationsSettingsCard` nach `src/app/settings/notifications-settings-card.tsx` und pure Request-Formatter nach `src/lib/notification-formats.ts` ausgelagert; neues Setting `notifications.onSyncFailed` inkl. UI-Toggle; `sync.failed`-Event & `notifySyncFailure` mit ≥ 3-Fehler-Schwelle, Tages-/Quellen-Deduplizierung in `Config["internal.notifications.sent"]`, URL-/Secret-Redaktion und automatischem Zähler-Reset bei Erfolg oder Deaktivierung in `catalogue/sync.ts` & `inventory/sync.ts`; Matrix-Einbindung in `test-matrix/domains/matching-protocol.json`; Unit- & Dual-Backend-Tests SQLite + PG 18, `pf check`, `fast`/`contract`, `pf build` und Desktop-Visual-QA ohne Konsolen-/Netzwerkfehler grün.)_

  - **Voraussetzung:** keine (unabhängig startbar).
  - **Owner:** `src/lib/settings-schema.ts`, `src/contexts/settings-context.tsx`,
    `src/app/settings/general-settings-cards.tsx`,
    `src/app/settings/notifications-settings-card.tsx` (neu, Split aus
    `general-settings-cards.tsx` unter 450 LOC),
    `src/lib/notification-formats.ts` (neu, Split aus dem 444-LOC-`notifications.ts`),
    `src/lib/notifications.ts`, `src/lib/notifications.test.ts`,
    `src/catalogue/sync.ts`, `src/inventory/sync.ts`,
    `tests/integration/settings-runtime.test.ts`,
    `test-matrix/domains/matching-protocol.json`, `docs/architecture.md`.
  - **Umsetzung:**
    1. **Modularer Split & Setting-Toggle:**
       - `NotificationsSettingsCard` aus `general-settings-cards.tsx` nach
         `src/app/settings/notifications-settings-card.tsx` herauslösen (beide
         Komponenten < 300 LOC) und die puren Request-Formatter aus
         `src/lib/notifications.ts` nach `src/lib/notification-formats.ts`
         auslagern (saubere Basis für `F4.5`).
       - Neues Setting `notifications.onSyncFailed` (`boolean`, Default `false`)
         in `src/lib/settings-schema.ts`, Typ in `settings-context.tsx` und
         Checkbox in `NotificationsSettingsCard`.
    2. **Rauschfreie Fehler-Eskalation (`src/lib/notifications.ts`, `src/catalogue/sync.ts`, `src/inventory/sync.ts`):**
       - `NotificationPayload["event"]` um `"sync.failed"` erweitern; neue
         Funktion `notifySyncFailure({ source: "catalogue" | "sonarr" | "radarr", consecutiveFailures, error })`.
       - In `catalogue/sync.ts` und `inventory/sync.ts` aufeinanderfolgende
         Fehler je Quelle zählen (bei erstem Erfolg oder Deaktivierung einer
         Integration sofort auf `0` zurücksetzen; sauberer Reset-Helfer für
         isolierte Tests) und `notifySyncFailure` erst ab **≥ 3 aufeinanderfolgenden
         Fehlern** auslösen — dedupliziert pro Quelle und Kalendertag über
         `Config["internal.notifications.sent"]` (unter `writesEnabled()`),
         komplett fire-and-forget und redaktiert (niemals URLs/API-Keys im
         Payload!).
       - `src/lib/notifications.test.ts` in `test-matrix/domains/matching-protocol.json`
         (`protocol.unit`) und `"src/lib/notification*"` in `matching-protocol.paths`
         aufnehmen.
  - **Abnahme:** Unit- und Dual-Backend-Integrationstests (SQLite + PostgreSQL 18)
    belegen: (a) 1–2 transiente Sync-Fehler lösen 0 Webhooks aus; (b) ab dem 3.
    Fehler in Folge feuert genau 1 redaktierter `sync.failed`-Webhook (keine
    Duplikate beim 4./5. Fehler am selben Tag); (c) ein erfolgreicher Sync (oder
    Deaktivieren der Integration) setzt den Zähler auf `0` zurück; (d) Desktop-
    only Visual QA (`pingufunk-visual-qa`) auf `/settings` (Tab _Allgemein_:
    neue Benachrichtigungs-Karte & Toggle), Matched-Screenshots, 0 Konsolen- und
    0 Netzwerkfehler. Gates: `./scripts/pf check`,
    `./scripts/pf test --tier fast --tier contract --strict`,
    `./scripts/pf test --suite database.postgresql --strict`, `./scripts/pf build`.

---

## Phase 4 — Bandbreiten-Steuerung, YouTube-Ausbau, ARD-Dual-Audio & Webhook-Presets

Ziel: Die beauftragten Erweiterungs-Features (Homelab-Bandbreiten-Management,
vollständiger YouTube-Ausbau in Video + Sprache/Untertitel, ARD-Dual-Audio und
Discord/Telegram/Pushover-Webhooks) sauber, modular und ohne Architektur-Bruch
umsetzen.

- [x] **F4.1 — Globales Bandbreiten-Limit, Zeitfenster & SABnzbd-`speedlimit`-Kompatibilität.** _(Abgeschlossen: Pure Zeitfenster-/Raten-Policy in `src/lib/bandwidth-policy.ts`, neue Setting-Typen `"time-hhmm"`/`"KB/s"` und 5 Bandbreiten-Settings inkl. `config-backup`-Roundtrip; kooperativer globaler `TokenBucketPacer` in `src/server/bandwidth-pacer.ts` über MP4 & YouTube (pausiert `stallTimer`, bricht sofort auf `AbortSignal` ab) sowie `--limit-rate <N>K` (min. `64K`/Slot) für HLS/`yt-dlp`; SABnzbd `mode=config&name=set_speedlimit`/`speedlimit` + ehrliche `speedlimit`/`speedlimit_abs`-Felder in `queue`/`fullstatus`; neue `BandwidthSettingsCard` auf `/settings`; Matrix-Einbindung in `test-matrix/domains/downloads-transports.json`; Unit- & Dual-Backend-Tests SQLite + PG 18, `pf check`, `fast`/`contract`, `pf build` und Desktop-Visual-QA ohne Konsolen-/Netzwerkfehler grün.)_

  - **Voraussetzung:** keine (sofort startbar).
  - **Owner:** `src/lib/bandwidth-policy.ts` (neu),
    `src/lib/bandwidth-policy.test.ts` (neu), `src/lib/settings-schema.ts`,
    `src/contexts/settings-context.tsx`,
    `src/app/settings/bandwidth-settings-card.tsx` (neu, eingebunden in
    `general-settings-cards.tsx`, hält beide Dateien < 450 LOC),
    `src/app/settings/general-settings-cards.tsx`,
    `src/server/bandwidth-pacer.ts` (neu, gemeinsamer Token-Bucket-Pacer, hält
    das 553-LOC-`download-transfer.ts` schlank),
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
       - `Definition["kind"]` in `src/lib/settings-schema.ts` um `"time-hhmm"`
         (`/^([01]\d|2[0-3]):[0-5]\d$/`) und `Definition["unit"]` um `"KB/s"`
         erweitern (`normalizeSetting` + `config-backup.ts`-Roundtrip prüfen).
       - Neue nicht-geheime Settings: `download.speedLimitKbps` (`integer`,
         `0..1_000_000`, `"KB/s"`, Default `0` = unbegrenzt),
         `download.schedule.enabled` (`boolean`, Default `false`),
         `download.schedule.startTime` (`time-hhmm`, Default `"07:00"`),
         `download.schedule.endTime` (`time-hhmm`, Default `"23:00"`),
         `download.schedule.speedLimitKbps` (`integer`, `0..1_000_000`,
         `"KB/s"`, Default `0`).
       - Reine Funktion `resolveActiveSpeedLimitBytesPerSec(policy, now)`:
         wertet lokale Container-Zeit (`TZ`, z. B. `Europe/Berlin`) deterministisch
         für Tages- (`07:00–23:00`) und Über-Nacht-Fenster (`23:00–07:00`) aus.
    2. **Drosselung über alle 3 Transporte (`src/server/bandwidth-pacer.ts`, `download-transfer.ts`, `mp4.ts`, `youtube.ts`, `hls-downloader.ts`, `hls.ts`):**
       - **MP4 & YouTube:** Ein prozessweiter kooperativer `TokenBucketPacer`
         in `src/server/bandwidth-pacer.ts` teilt das aktive globale Limit fair
         über alle parallelen MP4-/YouTube-Transfers (1 Transfer erhält 100 %,
         4 parallele teilen dynamisch), liest Änderungen live über den
         gecachten Settings-Store (sofort wirksam nach `clearSettingsCache()`)
         und wird über optionales `pace?: (bytes: number, signal: AbortSignal) => Promise<void>`
         in `DownloadFileOptions` (`src/server/download-transfer.ts`) im
         Body-Read-Loop aufgerufen (pausiert dabei analog zu `onProgress` den
         `stallTimer` und bricht bei `AbortSignal` sofort ab).
       - **HLS (`src/transports/hls-downloader.ts`):** Übergibt
         `--limit-rate <N>K` an `yt-dlp`, sobald ein aktives Limit `> 0` gilt
         (aufgeteilt auf konfigurierte parallele HLS-Slots `download.parallel.hls`,
         Minimum `64K`).
    3. **SABnzbd-`speedlimit`-API & UI (`src/protocol/sab-api.ts`, `src/downloads/sab-status.ts`, `src/downloads/queue-read.ts`, `src/app/settings/bandwidth-settings-card.tsx`):**
       - `GET`/`POST` `mode=config` mit `name=set_speedlimit` (und
         `name=speedlimit`): eindeutige Grammatik — `"0"` oder `"100%"` →
         unbegrenzt (`"0"`), `<N>` oder `<N>K`/`<N>KB` → `N` KB/s,
         `<N>M`/`<N>MB` → `N * 1024` KB/s, ungültige/negative/überhöhte oder
         prozentuale Werte außer `"100%"` → `400` (streng unter `writesEnabled()`,
         persistiert `download.speedLimitKbps` und ruft `clearSettingsCache()`).
       - `SabnzbdQueue` und `SabnzbdFullStatus` melden ehrliche
         `speedlimit`- und `speedlimit_abs`-Felder (aktives Limit in Bytes/s als
         String, `"0"` bei unbegrenzt).
       - Neue Karte `BandwidthSettingsCard` im Tab _Allgemein_ (`/settings`) mit
         globaler Rate, Zeitfenster-Toggle, Start-/Endzeit (`HH:MM`, Hinweis auf
         Container-Zeitzone `TZ`) und Zeitfenster-Rate.
       - `src/lib/bandwidth-policy.test.ts` in `test-matrix/domains/downloads-transports.json`
         (`transports.unit`) sowie `"src/lib/bandwidth-policy.ts"` in
         `downloads-transports.paths` aufnehmen.
  - **Abnahme:** Unit-Tests (`bandwidth-policy.test.ts`,
    `download-transfer.test.ts`) und Integrationstests auf SQLite + PostgreSQL 18
    belegen: (a) Tages- und Über-Nacht-Zeitfenster lösen exakt auf; (b)
    gedrosselter MP4-Transfer gegen lokalen HTTP-Server hält Zielrate ein,
    bricht bei `AbortSignal` sofort ab und löst keinen falschen Stall-Timeout
    aus; (c) HLS übergibt `--limit-rate`; (d) SAB `mode=config&name=set_speedlimit`
    persistiert das Limit (inkl. `503` im Wartungsmodus und `400` bei
    ungültigen Werten) und erscheint in `mode=queue`/`fullstatus`; (e)
    `config-backup`-Roundtrip und Desktop-only Visual QA (`pingufunk-visual-qa`)
    auf `/settings`, Matched-Screenshots, 0 Konsolen-/Netzwerkfehler. Gates:
    `./scripts/pf check`, `./scripts/pf test --tier fast --tier contract --strict`,
    `./scripts/pf test --suite database.postgresql --strict`, `./scripts/pf build`.

- [x] **F4.2 — YouTube Video-Modernisierung: Cinemascope-Buckets & VP9/AV1 (`1440p`/`2160p`) mit ehrlichem Codec- & Container-Vertrag.** _(Umgesetzt: `resolveYoutubeMedia` und `selectRenditions` nutzen `resolutionBucket(width, height)` inkl. Cinemascope `1920×800`/`1280×536` und deduplizieren sauber auf max. 5 eindeutige Buckets; `youtubeSelectionSchema` ergänzt optionale `vcodec`/`acodec`-Felder mit strikter Verifikation und voller Abwärtskompatibilität für historische `job_spec_v1`-Jobs; `renditionSuffix` und `buildCommonAttributes` emittieren faktenbasierte `.h264-`/`.VP9-`/`.AV1-`-Tags bzw. `video`/`audio`-Attribute; `youtubeDownloadAdapter` erzwingt verlustfreies `.mkv`-Muxing für `vp9`/`av1`/`opus` auch bei `convertToMkv=false`. Verifiziert über `resolve.test.ts`, duale SQLite/PostgreSQL-18-Tests mit echtem `ffmpeg`/`ffprobe`, `pf check`, `fast`/`contract`, `database.postgresql` und `pf build`.)_

  - **Voraussetzung:** keine (sofort startbar).
  - **Owner:** `src/lib/youtube-source.ts`, `src/lib/rendition-quality.ts`,
    `src/sources/youtube/resolve.ts`, `src/sources/youtube/audio.ts`,
    `src/matching/release-title.ts`, `src/protocol/newznab/serializer.ts`,
    `src/protocol/newznab/item-builder.ts`, `src/protocol/ui-nzb.ts`,
    `src/transports/youtube.ts`, `src/sources/sources.test.ts`,
    `tests/integration/youtube-catalogue-runtime.test.ts`,
    `tests/integration/youtube-mapping-runtime.test.ts`,
    `tests/integration/source-workers-runtime.test.ts`, `docs/providers.md`,
    `docs/architecture.md`.
  - **Umsetzung:**
    1. **Cinemascope-Buckets & saubere Bucket-Deduplizierung (`src/sources/youtube/resolve.ts`, `src/lib/rendition-quality.ts`):**
       - `[480, 576, 720, 1080, 2160].includes(row.height)` in `resolve.ts`
         durch `resolutionBucket(row.width, row.height) !== "UNKNOWN"` ersetzen.
       - Alternative `selections` in `resolveYoutubeMedia` nach
         `resolutionBucket(width, height)` statt roher `height` deduplizieren
         (max. 5 eindeutige Buckets `2160p`, `1080p`, `720p`, `576p`, `480p` —
         verhindert doppelte `1080p`-Einträge bei `2560×1440` + `1920×1080` und
         wahrt die 5-Renditions-Invariante in `selectRenditions` & `ui-nzb.ts`).
       - In `selectRenditions` (`src/lib/rendition-quality.ts`) für
         `item.sourceRef` sowohl `quality` als auch `field` (`url_video_hd` für
         `2160p`/`1080p`, `url_video` für `720p`, sonst `url_video_low`) über
         `resolutionBucket(width, height)` berechnen und analog zum
         Mediathek-Pfad nach `resolutionRank(quality) DESC, width DESC, height DESC`
         sortieren, sodass Cinemascope (`1920×800` → `1080p`, `1280×536` → `720p`)
         und `2560×1440` (→ `1080p`) stets valide `RENDITION_SELECTORS` und
         korrekte `"best"`-Auswahl liefern.
    2. **VP9 & AV1 mit ehrlichem Codec- & Container-Vertrag (`src/lib/youtube-source.ts`, `src/sources/youtube/resolve.ts`, `src/matching/release-title.ts`, `src/protocol/newznab/serializer.ts`, `src/protocol/newznab/item-builder.ts`, `src/transports/youtube.ts`):**
       - `youtubeSelectionSchema` um optionales `vcodec: z.enum(["h264", "vp9", "av1"]).optional()`
         und optionales `acodec: z.enum(["aac", "opus"]).optional()` erweitern
         (`youtubeRenditionIdentity` und `verifyYoutubeAudio` bleiben unverändert,
         da `format_id` den Codec eindeutig bindet; historische `job_spec_v1`-
         Zeilen ohne `vcodec`/`acodec` bleiben 100 % lesbar und gelten als
         `"h264"`/`"aac"`).
       - `resolveYoutubeMedia` akzeptiert neben `avc1`/`h264` auch `vp09`/`vp9`
         und `av01`/`av1` sowie `mp4a`/`aac` und `opus` (bei identischem
         Auflösungs-Bucket bleibt `h264` + `aac` bevorzugt; für `2160p`/4K oder
         fehlendes `h264` greifen `vp9`/`av1`; bei gesetztem `expected` wird
         der eingefrorene `vcodec` streng gegengeprüft).
       - `renditionSuffix(quality, codec)` in `src/matching/release-title.ts`
         (samt Aufrufern in `generateTitle`, `generateMovieTitle`,
         `item-builder.ts` und `ui-nzb.ts`) emittiert faktenbasiert `.h264-`,
         `.VP9-` bzw. `.AV1-`; `buildCommonAttributes` in
         `src/protocol/newznab/serializer.ts` emittiert für YouTube-Items
         faktenbasiertes `<newznab:attr name="video" value="h264|vp9|av1">` und
         `<newznab:attr name="audio" value="aac|opus">` (niemals falsches
         `h264` auf einen VP9/AV1-Stream!).
       - **Container-Sicherheit (`src/transports/youtube.ts`):** Wählt ein
         YouTube-Job `vp9`, `av1` oder `opus`, erzwingt `youtubeDownloadAdapter`
         verlustfreies `.mkv`-Muxing (auch wenn `download.convertToMkv === false`),
         da VP9/AV1+Opus nicht standardkonform per `-c copy` in `.mp4` passen.
  - **Abnahme:** Kausale Unit- und Dual-Backend-Integrationstests (SQLite +
    PostgreSQL 18) mit synthetischen `yt-dlp`-JSON-Fixtures belegen: (a)
    Cinemascope `1920×800` wird als `1080p` akzeptiert und `2560×1440` +
    `1920×1080` werden sauber zu einem einzigen `1080p`-Bucket dedupliziert;
    (b) 4K-VP9/AV1-Streams werden aufgelöst, ehrlich mit `VP9`/`AV1` im
    Release-Titel und `<newznab:attr name="video">` getaggt und bei
    `convertToMkv: false` verlustfrei als `.mkv` gemuxt; (c) historische
    `job_spec_v1`-Jobs ohne `vcodec`/`acodec` bleiben unverändert ladbar und
    verifizierbar. Gates: `./scripts/pf check`,
    `./scripts/pf test --tier fast --tier contract --strict`,
    `./scripts/pf test --suite database.postgresql --strict`, `./scripts/pf build`.

- [x] **F4.3 — YouTube Sprach- & Untertitel-Parität: `LanguagePolicy`-Integration & redaktionelle VTT-Untertitel.** _(Umgesetzt: Alle harten `"de"`-Annahmen in `resolve.ts`, `youtube/index.ts`, `facts-hydration.ts`, `rendition-quality.ts`, `job-spec.ts`, `availability.ts` sowie `youtube-report.ts`/`report.ts` durch die echte verifizierte ISO-639-1-Sprache ersetzt; `resolveYoutubeMedia` bevorzugt Deutsch, löst bei fehlendem Deutsch verifizierte Originaltonspuren ehrlich mit `originalVersion: true` auf und extrahiert ausschließlich redaktionelle `raw.subtitles`-VTT-Spuren — niemals `automatic_captions`, max. 6 HTTPS-Spuren, DE & Tonsprache zuerst — in `SourceEnrichment`; `mergeVideoAudio` (`ffmpeg-args.ts`, `ffmpeg.ts`) und `youtubeDownloadAdapter` taggen beliebige verifizierte ISO-639-2/T-Sprachen (`eng`, `fra`, `deu`). Verifiziert über `resolve.test.ts`, duale SQLite/PostgreSQL-18-Tests mit echtem `ffmpeg`/`ffprobe`, `pf check`, `fast`/`contract`, `database.postgresql` und `pf build`.)_

  - **Voraussetzung:** `F4.2` (baut direkt auf dem aktualisierten `resolveYoutubeMedia` auf).
  - **Owner:** `src/sources/youtube/resolve.ts`, `src/sources/youtube/index.ts`,
    `src/sources/facts-hydration.ts`, `src/lib/rendition-quality.ts`,
    `src/lib/job-spec.ts`, `src/orchestration/availability.ts`,
    `src/server/ffmpeg.ts`, `src/transports/youtube.ts`,
    `src/sources/sources.test.ts`,
    `tests/integration/youtube-catalogue-runtime.test.ts`,
    `tests/integration/youtube-mapping-runtime.test.ts`,
    `tests/integration/source-workers-runtime.test.ts`, `docs/providers.md`,
    `docs/architecture.md`.
  - **Umsetzung:**
    1. **Alle 6 harten `"de"`-Annahmen durch verifizierte Sprache ersetzen (`resolve.ts`, `youtube/index.ts`, `facts-hydration.ts`, `rendition-quality.ts`, `job-spec.ts`, `availability.ts`):**
       - In `resolveYoutubeMedia` weiterhin verifizierte deutsche Audiospuren
         bevorzugen (`isGermanLanguageCode(row.language)`, niemals AD/DRC).
         Fehlt Deutsch, wird bei Vorhandensein einer verifizierten
         fremdsprachigen Audiospur (gültiger ISO-639-1-Code, strikt nicht
         `und`/`mul`/`zxx`, niemals AD/DRC) die beste Originalton-Spur mit ihrem
         echten Sprachcode und `originalVersion: true` aufgelöst (`--extractor-args youtube:lang=de`
         in `src/sources/youtube/metadata.ts` bleibt für deutsche
         Titel-Lokalisierung bewusst erhalten, da es fremdsprachige Audio-/
         Untertitelspuren nicht ausblendet).
       - Die zentrale `LanguagePolicy`-Filterung in `selectLanguageVariants`
         (`src/lib/language-editions.ts`) entscheidet live anhand der
         gespeicherten Fakten (`includeOriginalAudio` /
         `includeGermanSubtitleOnly`), sodass Standard-Installationen
         fremdsprachige YouTube-Videos weiterhin strikt abweisen und ein
         nachträgliches Aktivieren von `includeOriginalAudio` sofort aus dem
         warmen `SourceEnrichment`-Cache wirkt (ohne Cache-Vergiftung als
         `"unavailable"`!).
       - Alle bisherigen harten `"de"`-Fallbacks in `youtube/index.ts`,
         `facts-hydration.ts`, `rendition-quality.ts` (`itemForRendition`),
         `job-spec.ts` (`buildReleaseJobSpec` nutzt `sourceRef.selection.language`)
         und `availability.ts` durch die echte verifizierte Sprache ersetzen;
         bei eingefrorenem `expected` im Download-Pfad bleibt die zugesagte
         Sprache/Audio-Track-ID streng unveränderlich.
       - `mergeVideoAudio` (`src/server/ffmpeg.ts`) von `selectedAudioLanguage?: "de"`
         auf `selectedAudioLanguage?: string` (normalisiert via
         `normalizeLanguageIso639_2`) öffnen und in `src/transports/youtube.ts`
         übergeben, sodass auch englische/französische YouTube-Downloads den
         ehrlichen Container-Audio-Tag (`eng`, `fra`, `deu`) erhalten.
    2. **Redaktionelle YouTube-Untertitel (`src/sources/youtube/resolve.ts`, `src/sources/youtube/index.ts`):**
       - Ausschließlich redaktionelle `raw.subtitles` (strikt **keine**
         `automatic_captions`!) mit validierter `https:`-VTT-URL (ohne
         Userinfo/Hash, max. 6 Spuren, Deutsch und gewählte Ton-Sprache zuerst)
         extrahieren und als `SourceSubtitleTrack[]` + `subtitleLanguages` in
         `SourceEnrichment` speichern.
       - `stageSubtitlesForDownload` (`src/server/subtitles.ts`) liest sie
         automatisch aus `SourceEnrichment` (per `download.url === youtubeWatchUrl`)
         und muxt sie als SRT in die fertige MKV; abgelaufene Timedtext-URLs
         werden bestehend fehlertolerant als Warnung übersprungen ohne den
         Video-Download zu gefährden.
  - **Abnahme:** Kausale Unit- und Dual-Backend-Integrationstests (SQLite +
    PostgreSQL 18) mit synthetischen `yt-dlp`-JSON-Fixtures belegen: (a)
    englischer Originalton wird bei Standard-`LanguagePolicy` von
    `selectLanguageVariants` abgewiesen, bei `includeOriginalAudio: true`
    ehrlich mit `en`/`OV` (niemals `"de"`) ausgeliefert und im MKV mit
    `language=eng` getaggt; (b) englischer Originalton mit deutschen manuellen
    VTT-Untertiteln wird bei `includeGermanSubtitleOnly: true` zugelassen; (c)
    ausschließlich `raw.subtitles` (niemals `automatic_captions`) landen in
    `SourceEnrichment` und werden im Download-Worker in die MKV gemuxt. Gates:
    `./scripts/pf check`, `./scripts/pf test --tier fast --tier contract --strict`,
    `./scripts/pf test --suite database.postgresql --strict`, `./scripts/pf build`.

- [x] **F4.4 — ARD-Dual-Audio (Deutsch + Originalton via kleinste OV-MP4-Rendition).** _(Umgesetzt: `extractArdOriginalAudioTrack` in `src/sources/ard/media.ts` wählt deterministisch die kleinste Standard-OV-MP4 — strikt ohne AD/Klare Sprache/DGS — und persistiert sie über `SourceAudioTrack` in `SourceEnrichment.extraJson.audioTracks`; `src/server/secondary-audio.ts` (`stageSecondaryMp4Audio` + `convertMp4ToMkvWithOptionalDualAudio`, hält `job-runner.ts` unter 450 LOC) lädt die kleine OV-MP4 gedrosselt ins Staging, muxt über `convertMp4ToMkv` in einem verlustfreien Durchgang Video `0:v:0` + `deu` default + OV non-default + Untertitel ab Input `2` + MKV-Metadaten, fällt bei OV-404/Mux-Fehler sauber auf einspuriges DE-MKV zurück und räumt Temp-Dateien im `finally` zuverlässig auf; Toggle-Beschreibung in `GeneralSettingsCards` um ARD erweitert. Verifiziert über `ard-cdn-evidence.test.ts`, duale SQLite/PostgreSQL-18-Tests mit echtem `ffmpeg`/`ffprobe`, `pf check`, `fast`/`contract`, `database.postgresql`, `pf build` sowie Desktop-Visual-QA auf `/settings` mit 0 Konsolen-/Netzwerkfehlern.)_

  - **Voraussetzung:** `F1.1`, `F3.3`, `F4.1`.
  - **Owner:** `src/sources/ard/media.ts`, `src/sources/ard/index.ts`,
    `src/server/secondary-audio.ts` (neu, hält `job-runner.ts` < 450 LOC),
    `src/server/ffmpeg-args.ts`, `src/server/ffmpeg.ts`,
    `src/server/worker/job-runner.ts`,
    `src/app/settings/general-settings-cards.tsx`,
    `src/sources/ard/ard-cdn-evidence.test.ts`,
    `tests/integration/source-workers-runtime.test.ts`, `docs/providers.md`,
    `docs/architecture.md`, `README.md`, `README.de.md`.
  - **Umsetzung:**
    1. **Token-freie OV-Spur-Auflösung in `ardSource` über bestehenden `SourceAudioTrack`-Vertrag (`src/sources/ard/media.ts`, `src/sources/ard/index.ts`):**
       - Hat ein ARD-Item im Page-Gateway `ovLanguageCode` ungleich `"de"` und
         mindestens eine progressive `video/mp4`-Rendition mit
         `audios[0].kind === "standard"` und genau dieser Fremdsprache (strikter
         Ausschluss von `audio-description`, `speech-optimized` und DGS!), wählt
         `ardSource` deterministisch die **kleinste** gültige OV-MP4-Rendition
         (geringste Pixelzahl für minimalen Zusatz-Traffic bei identischer
         AAC-Tonspur) und liefert sie über den bereits existierenden
         `SourceAudioTrack`-Vertrag (`{ language: ovLang, kind: "original", url, label }`)
         in `SourceFacts.audioTracks` und `ApiResultItem.sourceAudioTracks` aus
         (wird von `batch-enrichment.ts` und `saveStoredEnrichment` ohne neues
         Schema-Feld in `SourceEnrichment.extraJson.audioTracks` persistiert).
    2. **Modulares Staging & Single-Pass-MKV-Dual-Audio-Muxing (`src/server/secondary-audio.ts`, `src/server/ffmpeg-args.ts`, `src/server/ffmpeg.ts`, `src/server/worker/job-runner.ts`):**
       - Neuer Helfer `stageSecondaryMp4Audio(downloadUrl, stagingDir, filename, signal)`
         in `src/server/secondary-audio.ts`: prüft bei aktivem
         `download.includeOriginalAudio === true` und `convertToMkv === true`
         tokenfrei `SourceEnrichment.extraJson.audioTracks` auf einen Eintrag mit
         `kind === "original"` und sicherer HTTPS-`.mp4`-URL (ungleich Haupt-URL,
         ohne Credentials), lädt die kleine OV-MP4 über das gedrosselte
         `downloadFile` (mit eigenem Timeout + `AbortSignal`) ins Staging und
         garantiert zuverlässiges Entfernen im `finally`.
       - `convertMp4ToMkv` (`src/server/ffmpeg.ts`, `src/server/ffmpeg-args.ts`)
         um optionales `secondaryAudio?: SecondaryAudioInput` erweitern: muxt in
         einem einzigen verlustfreien Durchgang Video (`0:v:0`), Deutsch
         (`0:a:0`, `language=deu`, `title=Deutsch`, `disposition=default`),
         Originalton (`1:a:0`, `language=<iso639_2>`, `disposition=0`),
         Untertitel (Input-Index sauber ab `2` statt `1`!) und Container-Metadaten
         zusammen (`correctAudioLanguage` überspringt 2-Spur-MKVs bereits
         automatisch).
       - **Fehlertoleranz:** Scheitert Download oder Muxing der optionalen
         OV-MP4 (404/Timeout/korrupte Spur), protokolliert der Worker eine
         Warnung und fällt nahtlos auf das einspurige deutsche MKV (mit
         Untertiteln) zurück.
       - Beschreibung des bestehenden Toggles `download.includeOriginalAudio` in
         `GeneralSettingsCards` um ARD ergänzen.
  - **Abnahme:** Tests mit synthetischen ARD-Fixtures und realem lokalem
    `ffmpeg`/`ffprobe` auf disposable SQLite + PostgreSQL 18 belegen: (a)
    `ardSource` wählt deterministisch die kleinste OV-MP4 (niemals AD/KS) und
    persistiert sie in `SourceEnrichment.extraJson.audioTracks`; (b) bei
    `includeOriginalAudio = true` & `convertToMkv = true` enthält die fertige
    MKV exakt 2 Tonspuren (`deu` default + z. B. `fra`/`eng` non-default) plus
    Untertitel & Container-Metadaten bei voller 1080p-Video-Qualität aus der
    Haupt-MP4; (c) bei `includeOriginalAudio = false` erfolgt kein
    Zusatz-Download; (d) HTTP 404 auf der OV-MP4 liefert dennoch erfolgreich das
    deutsche MKV und hinterlässt keine Temp-Dateien; (e) Desktop-only Visual QA
    (`pingufunk-visual-qa`) auf `/settings` (Tab _Allgemein_) für die
    aktualisierte Toggle-Beschreibung, Matched-Screenshots, 0 Konsolen- und
    0 Netzwerkfehler. Gates: `./scripts/pf check`,
    `./scripts/pf test --tier fast --tier contract --strict`,
    `./scripts/pf test --suite database.postgresql --strict`, `./scripts/pf build`.

- [x] **F4.5 — Erweiterte Webhook-Presets (Discord, Telegram & Pushover).** _(Umgesetzt: `NotificationFormat`, `resolveNotificationFormat()` und `notifications.format` um `discord` (farbcodierte `embeds` + `fields`), `telegram` (`sendMessage` mit nicht-geheimem Setting `notifications.telegramChatId`, `kind: "telegram-chat-id"`, `config-backup`-fähig, Pre-Fetch-Fail-Closed ohne gültige `chat_id`) und `pushover` (`messages.json` mit `<app_token>:<user_key>` aus `PINGUFUNK_WEBHOOK_TOKEN_FILE`, Severity-Priority `-1`/`0`/`1`, Pre-Fetch-Fail-Closed bei ungültigem Paar) erweitert; `redactText` in `src/lib/logger.ts` maskiert Telegram-`/bot<id>:<secret>`- und Discord-`/api/webhooks/<id>/<token>`-Pfade; `NotificationsSettingsCard` auf `/settings` bietet alle 6 Presets, kontextabhängige Secret-Hinweise und validiertes Chat-ID-Feld. Verifiziert über `notifications.test.ts`, `config-backup.test.ts`, duale SQLite/PostgreSQL-18-Tests (`settings-runtime.test.ts`), `pf check`, `fast`/`contract`, `database.postgresql`, `pf build` sowie Desktop-Visual-QA auf `/settings` mit 0 Konsolen-/Netzwerkfehlern.)_

  - **Voraussetzung:** `F3.4` (baut auf `notification-formats.ts`,
    `notifications-settings-card.tsx` und allen 4 Event-Typen inkl. `sync.failed` auf).
  - **Owner:** `src/lib/notification-formats.ts`, `src/lib/notifications.ts`,
    `src/lib/notifications.test.ts`, `src/lib/logger.ts`,
    `src/lib/settings-schema.ts`, `src/contexts/settings-context.tsx`,
    `src/app/settings/notifications-settings-card.tsx`,
    `tests/integration/settings-runtime.test.ts`, `docs/architecture.md`,
    `README.md`, `README.de.md`.
  - **Umsetzung:**
    1. **3 neue sichere Webhook-Formate ohne neue Env-Secrets (`src/lib/notification-formats.ts`, `src/lib/notifications.ts`, `src/lib/settings-schema.ts`, `src/lib/logger.ts`):**
       - `NotificationFormat`, `resolveNotificationFormat()` und
         `notifications.format` um `"discord"`, `"telegram"` und `"pushover"`
         erweitern (weiterhin ausschließlich serverseitige Ziel-URL über
         `PINGUFUNK_WEBHOOK_URL_FILE` und optionales Token über
         `PINGUFUNK_WEBHOOK_TOKEN_FILE`, `redirect: "error"`, 5-s-Timeout):
         - **`discord`:** Discord-Webhook-JSON mit farbcodiertem `embeds`-Block
           (`title`, `description`, `color` nach Severity, `timestamp`, `fields`).
         - **`telegram`:** Telegram-Bot-API-`sendMessage`-JSON (`chat_id` aus
           neuem nicht-geheimem Setting `notifications.telegramChatId` mit neuem
           `Definition["kind"]: "telegram-chat-id"`, erlaubt `""` oder
           `/^-?\d{1,20}$|^@[A-Za-z0-9_]{5,64}$/`, sicher im `pingufunk_config_v1`-
           Backup exportierbar; Bot-Token bleibt streng in
           `PINGUFUNK_WEBHOOK_URL_FILE`). Fehlt bei aktivem Format `"telegram"`
           eine gültige `chat_id`, schlägt der Versand vor dem `fetch`-Aufruf
           fail-closed fehl.
         - **`pushover`:** Pushover-`messages.json`-JSON (`token` & `user`
           serverseitig aus `PINGUFUNK_WEBHOOK_TOKEN_FILE` im Format
           `<app_token>:<user_key>`, validiert auf zwei nicht-leere Hälften
           `^[A-Za-z0-9_-]{8,64}:[A-Za-z0-9_-]{8,64}$`, fail-closed vor dem
           `fetch`-Aufruf bei fehlendem/ungültigem Paar; Severity-Mapping auf
           Pushover-Priority `-1`/`0`/`1`).
       - **Logger-Härtung (`src/lib/logger.ts`):** `redactText` zusätzlich um
         URL-Pfad-Redaktion für Telegram-Bot-Tokens (`/bot\d+:[A-Za-z0-9_-]{20,}/`)
         und Discord-Webhook-Tokens (`/api/webhooks/\d+/[A-Za-z0-9_-]+`)
         ergänzen, sodass selbst gekürzte URLs oder Test-Fehlertexte niemals
         Webhook-Secrets ausgeben.
    2. **UI in `/settings` (`src/app/settings/notifications-settings-card.tsx`, `src/contexts/settings-context.tsx`):**
       - Dropdown `Payload-Format` um _Discord_, _Telegram_ und _Pushover_
         ergänzen; bei Auswahl _Telegram_ das validierte Feld _Telegram Chat-ID_
         einblenden sowie kontextabhängige kurze Hinweise zur serverseitigen
         Secret-Datei-Belegung anzeigen (`POST /api/notifications/test` testet
         alle 6 gespeicherten Formate).
  - **Abnahme:** Kausale Unit- und Dual-Backend-Integrationstests (SQLite +
    PostgreSQL 18) gegen lokalen Mock-HTTP-Empfänger belegen: (a) alle 6 Formate
    (`generic`, `ntfy`, `gotify`, `discord`, `telegram`, `pushover`) erzeugen
    spezifikationskonforme Header/Bodies für alle 4 Events (`download.failed`,
    `inventory.expiring`, `sync.failed`, `notification.test`) ohne Secret-Leak
    im Log; (b) `redactText` maskiert Telegram-`/bot<id>:<secret>/`- und
    Discord-`/api/webhooks/<id>/<token>`-Pfade zuverlässig; (c) Telegram ohne
    gültige `chat_id` und Pushover ohne gültiges `<token>:<user>` schlagen
    fail-closed ohne Netzwerkanfrage fehl; (d) 3xx-Redirects bleiben für alle
    Formate blockiert; (e) `config-backup`-Roundtrip mit `notifications.telegramChatId`
    und Desktop-only Visual QA (`pingufunk-visual-qa`) auf `/settings`
    (Formatwechsel, Telegram-Chat-ID-Validierung, Test-Button), Matched-
    Screenshots, 0 Konsolen-/Netzwerkfehler. Gates: `./scripts/pf check`,
    `./scripts/pf test --tier fast --tier contract --strict`,
    `./scripts/pf test --suite database.postgresql --strict`, `./scripts/pf build`.

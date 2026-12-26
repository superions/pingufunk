# Pingufunk: Produktausbau, ZDF-/Medien-Upgrade & Architektur-Vollendung (Phasen-TODOs)

> **Status: ABGESCHLOSSEN**

Gültig gegen den jeweils aktuellen Stand von `origin/main` (bewusst ohne
festgeschriebene Commit-SHAs).

Dieses Dokument bildet den codeverankerten Folgeplan **nach** dem
Architektur-Umbau (`A0.1`–`A5.8`), der Plattform-Modernisierung (`M1.1`–`M5.1`)
und dem Release-Hardening (`R1.1`–`R3.2`). Die noch offenen Hygiene- und
Betriebs-Gates (`R4.1` / `A0.4` sowie `R5.1` / `A6.1`) verbleiben unverändert in
[`todo/release-hardening.md`](release-hardening.md) und
[`todo/architecture-overhaul.md`](architecture-overhaul.md) und werden hier
nicht dupliziert.

---

## Gemeinsame Leitlinien, Nutzerentscheidungen und Qualitätsstandards

- **Priorität (Nutzerentscheidung 2026-12-05):** Ein **extrem hochwertiges,
  robustes ZDF-/3sat-Sendermodul** (`Phase 1`) hat oberste Priorität.
- **Explizite Ausschlüsse (Nutzerentscheidung 2026-12-05):**
  - **Kein** `/api/metrics`- oder Prometheus-Endpunkt.
  - **Kein** Multi-Arch-Docker-Build (`linux/arm64` bleibt ausgeschlossen;
    Container-Builds verbleiben bei `linux/amd64`).
- **Null Architektur-Leichen (verbindlich über alle Phasen):**
  - Keine dauerhaften Re-Export-Shims, keine doppelten Parser/Modelle, keine
    unbenutzten Routen/Dateien und keine verbliebene Schatten-Schicht unter
    `src/services/` nach Abschluss von Phase 4.
  - Jeder Umbau bewegt Producer, Consumer, Tests, `test-matrix/`-Pfadregeln und
    Dokumentation im selben kohärenten Cutover.
- **Arbeitsbranch & Push-Regel:** Direkt auf `main` (Nutzerentscheidung
  2026-12-05). Abgeschlossene, verifizierte Checkpoints in kleinen
  Conventional Commits (englischer Code/Kommentare, deutsche Doku) direkt auf
  `origin/main` pushen und auf `dev-01` (`/home/roekvar/dev/pingufunk`)
  nachziehen.
- **Code-Qualität & Inline-Verträge:**
  - Streng typisiertes TypeScript 7 (`tsgo`, kein `any` oder ungesichertes
    Casting), Oxlint + `oxlint-tsgolint` + Prettier 3.10 + **Knip 6**
    (`code.dead-code`-Suite / `knip.json`) fehlerfrei, `test.quality-ratchet`
    ohne Verschlechterung (0 Skips, 0 leere `catch`, 0 Source-String-Assertions).
  - Prägnante englische Inline-Verträge gemäß `pingufunk-inline-doc` für
    nicht-triviale Invarianten (Einheiten, Abbruch/Timeouts, Persistenz,
    Cache-Invalidierung, Sicherheit).
  - Keine Datei über ~450 LOC ohne zwingenden Datentabellen-Grund (z. B.
    ISO-639-Tabelle `src/lib/languages.ts`).
  - Keine konkreten Commit-SHAs als „Basis“ oder „Stand“ in TODOs oder
    Start-Prompts festschreiben; Verträge verankern sich an Dateipfaden,
    Symbolnamen und testbarem Verhalten auf dem jeweils aktuellen `origin/main`.
- **Dual-Backend-Parität (SQLite & PostgreSQL 18 gleichwertig):**
  - Keine neue Prisma-Schema-Migration ohne zwingenden Grund; vorhandene
    Erweiterungspunkte (`SourceEnrichment.extraJson`, `JobSpec` `job_spec_v1`,
    `Config["internal.*"]`) gezielt nutzen.
  - Jede Persistenz-, Protokoll-, API- oder Worker-Änderung kausal auf
    disposable SQLite **und** disposable PostgreSQL 18 testen (inkl.
    Negativfällen; niemals Live-Zugriffe auf ZDF/ARD/ARTE/Sonarr/Radarr in
    Unit- oder Integrationstests — ausschließlich sanitisierte synthetische
    Fixtures).
- **Secret-, SSRF- & Schreibschutz:**
  - Alle Secrets ausschließlich serverseitig über `*_FILE` / Env, niemals im
    Browser eingeben oder im Klartext ausliefern; Fehlkonfigurationen
    (`CredentialConfigurationError`) schlagen immer fail-closed fehl.
  - Externe URLs gegen SSRF absichern (strikte HTTPS-Host-Grenzen für
    Sender-APIs, keine eingebetteten Credentials, begrenzte Byte-Budgets via
    `readBoundedProviderJson`, strikte `AbortSignal`- und Timeout-Bindung,
    keine CDN-Host-Allowlists für Medien-Streams).
  - Alle mutierenden Pfade respektieren `PINGUFUNK_WRITES_ENABLED=0` (`503`).
- **Verbindliche Verifikations- & Doku-Gates pro Paket:**
  - Code-Gates: `./scripts/pf check`,
    `./scripts/pf test --tier fast --tier contract --strict`,
    `./scripts/pf test --suite database.postgresql --strict`,
    `./scripts/pf build`.
  - UI-Änderungen zusätzlich Desktop-only per `pingufunk-visual-qa` gegen das
    tatsächlich ausgelieferte Dev-/Test-Bundle (Maus für Navigation/Klicks,
    Tastatur nur für Texteingaben, 0 Konsolen- und 0 Netzwerkfehler,
    Matched-Screenshots; keine Mobil-/Gerätechecks).
  - Lebende Doku im selben Paket synchron nachführen: die 5 Kerndokumente
    unter `docs/` (`architecture.md`, `providers.md`, `database.md`,
    `ci-release.md`, `agent-workflow.md`) sowie `README.md`, `README.de.md` und
    `AGENTS.md`.
- **Umsetzungsregel:** Beginn beim ersten offenen Punkt der gewählten Phase;
  Abhängigkeiten vor jedem Punkt prüfen. Ein Punkt wird erst `[x]`, wenn alle
  Owner, Tests, `test-matrix/`-Regeln und Doku-Dateien gemeinsam aktualisiert,
  in mindestens 2 Review-Runden bis 0 Findings geprüft und alle Gates grün
  verifiziert sind.

### Phasen-Übersicht und Abhängigkeiten

1. **Phase 1 — Höchste Priorität: ZDF-/3sat-Sendermodul & gemeinsamer HLS-Parser (`E1.1`–`E1.2`):**
   Gemeinsamer pure RFC-8216 HLS-Manifest-Parser (`src/lib/hls-manifest.ts`),
   modulares, fehlertolerantes ZDF-/3sat-Sendermodul (`src/sources/zdf/`) mit
   echten Ablaufdaten (`availableUntil`), Multi-Audio-/Fassungs-Trennung,
   Untertitel-Fakten, generischem `resolveStream`-Dispatch und voller
   Dual-Backend-Verifikation. _Sofort startbar._
2. **Phase 2 — Medien-Qualität & robuste Transfers (`E2.1`–`E2.3`):**
   Untertitel-Download & verlustfreies MKV-Muxing (inkl. Sidecar-`.srt` bei
   deaktiviertem MKV-Remux), optionales Dual-Audio-MKV (Deutsch + Originalton
   bei ARTE & ZDF/3sat), Pre-Download-Diskspace-Guard, begrenzter CDN-Retry
   und validiertes MP4-Range-Resume. _Benötigt Phase 1 (`E1.2`)._
3. **Phase 3 — UX-Komplettierung, Ablauf-Radar & Transparenz (`E3.1`–`E3.4`):**
   Vollständige `/downloads`-Queue-Steuerung über dedizierte UI-API
   (`/api/downloads`, entkoppelt von `PINGUFUNK_API_KEY`) + SSE-Live-Updates
   (`/api/events`), Ablauf-Radar (`availableUntil`) in `/shows` & Dashboard +
   konsolidierte Navigation (`/movies` → `/search?type=movies`), interaktiver
   Match-Debugger, echte Verbindungs-Tests, ehrliches `/setup` sowie
   JSON-Konfigurations-Backup (Export/Import strikt ohne Secrets). _`E3.1`,
   `E3.3`, `E3.4` unabhängig startbar; `E3.2` profitiert direkt von Phase 1
   (`E1.2`)._
4. **Phase 4 — Null Architektur-Leichen & Boundary-Enforcement (`E4.1`–`E4.3`):**
   Vollständige Auflösung der Schatten-Schicht `src/services/` (alle 35 Dateien)
   in die 4 Säulen sowie `src/protocol/`, `src/downloads/` und
   `src/orchestration/`, Bereinigung aller `src/lib/`-Rückwärts-Imports, Abbau
   der verbliebenen Schwergewichte (`series.ts`, `download.ts`,
   `newznab-xml.ts`, `mediathek.ts`, `tmdb.ts`, `download-manager.ts`) und
   automatisierter Architektur-Boundary- & Leichen-Guard in `./scripts/pf check`
   und CI. _Empfohlen nach Phase 1–3, damit alle neuen Module direkt im finalen
   Schnitt geprüft werden._
5. **Phase 5 — LAN-Sicherheit, optionale UI-Auth & Benachrichtigungen (`E5.1`–`E5.2`):**
   Origin/Host-CSRF-Guard für alle mutierenden UI-Routen, optionale
   serverseitige Web-UI-Authentifizierung (`PINGUFUNK_UI_PASSWORD_FILE` +
   `src/proxy.ts` + `/login`) inkl. Forward-Auth-Doku sowie optionale
   SSRF-geschützte Webhooks (Ntfy/Gotify/Generic JSON via Secret-File) für
   fehlgeschlagene Downloads & Ablauf-Warnungen. _Explizit ohne `/api/metrics`
   und ohne Multi-Arch. Benötigt `E3.1` (für `E5.1`) sowie `E2.3`, `E3.2` und
   `E5.1` (für `E5.2`)._

---

## Phase 1 — Höchste Priorität: Extrem hochwertiges ZDF-/3sat-Sendermodul

Ziel: ZDF, ZDFneo, ZDFinfo, ZDFtivi und 3sat auf dasselbe Qualitätsniveau wie
ARD und ARTE heben — mit echten Ablaufdaten (`availableUntil`), präziser
Sprach-/Fassungs-Trennung (`Standard`, `Klare Sprache`, `AD`, `DGS`, `OV`/`OmU`),
strukturierten Untertitel-Fakten, nativer HLS-Auflösung und robuster
Degradation bei Upstream-Layout-Änderungen (ohne fest einkodierte API-Secrets
und ohne CDN-Host-Allowlists).

- [x] **E1.1 — Gemeinsamer pure RFC-8216 HLS-Manifest-Parser (`src/lib/hls-manifest.ts`) & modulares ZDF-/3sat-Kernmodul (`src/sources/zdf/`).**

  - **Voraussetzung:** keine (sofort startbar).
  - **Owner:** `src/lib/hls-manifest.ts` (neu), `src/lib/hls-manifest.test.ts`
    (neu), `src/sources/arte/index.ts` (Umstellung auf gemeinsamen Parser),
    `src/sources/zdf/types.ts` (neu), `src/sources/zdf/urls.ts` (neu),
    `src/sources/zdf/document.ts` (neu), `src/sources/zdf/hls.ts` (neu),
    `src/sources/zdf/index.ts` (neu), `src/sources/zdf/zdf.test.ts` (neu).
  - **Umsetzung:**
    1. **Gemeinsamer RFC-8216 HLS-Master-Parser (`src/lib/hls-manifest.ts`):**
       - Extrahiert das allgemeine Parsing von `#EXT-X-MEDIA:` (`TYPE=AUDIO` und
         `TYPE=SUBTITLES`, Attribute `GROUP-ID`, `LANGUAGE`, `NAME`, `URI`,
         `DEFAULT`, `AUTOSELECT`, `FORCED`, `CHARACTERISTICS`) sowie
         `#EXT-X-STREAM-INF:` (`BANDWIDTH`, `AVERAGE-BANDWIDTH`, `RESOLUTION`,
         `AUDIO`, `SUBTITLES`, `CODECS`) inklusive relativer URL-Auflösung gegen
         die Manifest-URL und Byte-/Zeilen-Begrenzung in ein reines,
         seiteneffektfreies Modul.
       - `src/sources/arte/index.ts` (`#EXT-X-MEDIA:`- & `#EXT-X-STREAM-INF:`-
         Parsing) unmittelbar im selben Cutover auf `src/lib/hls-manifest.ts`
         umstellen, sodass kein doppelter M3U8-Parser entsteht (alle bestehenden
         `arte-consumer.test.ts` und `sources.test.ts` inkl. Per-Slot-Player-v2-
         `enrichRenditions` bleiben unverändert grün).
    2. **Strikte ZDF-/3sat-URL-Normalisierung (`src/sources/zdf/urls.ts`):**
       - Erkennt und normalisiert alle realen ZDF- und 3sat-Website-Formate:
         moderne ZDF-Pfade (`https://www.zdf.de/video/...`,
         `https://www.zdf.de/play/...`), historische ZDF-Dokument-URLs
         (`https://www.zdf.de/...-100.html`) sowie 3sat-URLs
         (`https://www.3sat.de/...`).
       - Strikte SSRF-Grenze für Metadaten-Abrufe: ausschließlich `https:`,
         ohne Port/Credentials/Fragment, ausschließlich Hosts `www.zdf.de`,
         `www.3sat.de`, `api.zdf.de` und `api.3sat.de`.
       - **Keine** CDN-Host-Allowlists für Medien- oder Untertitel-URLs
         (ausschließlich sichere `https:`-Syntaxprüfung analog
         `isArdProgressiveMp4` in `src/sources/ard/index.ts`).
    3. **Mehrstufiger, fehlertoleranter ZDF-/3sat-Dokument- & PTMD-Resolver (`src/sources/zdf/types.ts`, `src/sources/zdf/document.ts`):**
       - Streng begrenzte HTTP-Abrufe über `fetchWithRetry`, `HttpRequestBudget`,
         `AbortSignal` und Byte-Limit (`readBoundedProviderJson` für JSON,
         harter Byte-Cap für HTML-Seiten); **niemals** statisch einkodierte
         ZDF-App-Tokens oder Secrets im Quellcode!
       - **Stufe 1 (Strukturierte Seiten-/API-Metadaten):** Liest aus der
         öffentlichen ZDF-/3sat-Seite strukturiertes JSON (Next.js
         RSC/`__NEXT_DATA__`-Payload, JSON-LD `VideoObject` für `expires`/
         `uploadDate`/`duration`, bzw. den öffentlich eingebetteten API-/PTMD-
         Kontext der Seite) und löst bei Vorliegen einer PTMD-Referenz
         (`tmd/2/ngplayer_2_5` o. ä.) die strukturierte Player-Antwort tolerant
         per Zod auf:
         - Verfügbarkeitsfenster (`attributes.endDate` / `VideoObject.expires` →
           `availableUntil: Date | null`) und Sperrflags (`geoblocked`, `fsk`,
           `drm`, `expired` → `SourceAvailability` analog ARD).
         - Medien-Prioritätslisten (`priorityList`: MP4 & HLS-Streams inkl.
           Auflösung, Sprach-/`class`-Marker `main` / `ad` / `dgs` / `ks` /
           `ov`).
         - Strukturierte `captions` (`uri`, `language`, `format` [`vtt`/`ttml`/
           `xml`], `class` [`main` vs `hoh`/Hörgeschädigte]).
       - **Stufe 2 (HLS-Master-Manifest-Inspektion `src/sources/zdf/hls.ts`):**
         Wertet ZDF-/3sat-`.m3u8`-Master-Playlists über `src/lib/hls-manifest.ts`
         aus: erkennt `CHARACTERISTICS="public.accessibility.describes-video"`
         sowie deutsch-/fremdsprachige Audio-Namen (`Originalton`, `Klare Sprache`,
         `Audiodeskription`, `DGS`), extrahiert präzise Auflösungen/Bandbreiten,
         mehrsprachige Tonspuren und eingebettete Untertitelspuren.
       - **Stufe 3 (Graceful Degradation ohne Such-Ausfall):** Schlägt Stufe 1
         wegen eines Upstream-Layout-/Schema-Wechsels bei ZDF fehl, stürzt das
         Modul niemals ab: Es protokolliert ein strukturiertes Diagnose-Ereignis
         (`logger.warn` + `recordDecision`), nutzt Filmlisten-`url_subtitle`
         sowie begrenztes MP4-Header-Probing (`probeMp4MediaFacts` für
         Audiosprache & echte Videodimensionen) und respektiert die gemeinsame
         Fehler-Firewall + Negative-Cooldown.
    4. **Sauberes `SourceModule` (`src/sources/zdf/index.ts`):**
       - `matches(item)`: greift deterministisch für Kanäle `ZDF`, `ZDFneo`,
         `ZDFinfo`, `ZDFtivi`, `3sat` sowie `www.zdf.de`/`www.3sat.de`-URLs.
       - `enrich` & `enrichRenditions`: trennt sauber zwischen `Standard`
         (`deu`), `Klare Sprache`, `Audiodeskription` (`ad`), `Gebärdensprache`
         (`dgs`), `Originalton` (`ov`) und `OmU` strikt nach `LanguagePolicy`;
         niemals AD/DGS/OV als Standard-Deutsch umetikettieren!
       - `resolveStream`: wählt für ZDF-/3sat-HLS-Streams die verifizierte
         Video-Rendition (`maxHeight`), die beste passende Primär-Tonspur
         (Standard-Deutsch > Klare Sprache, niemals AD), optional eine
         verifizierte Originalton-Zweitspur (Vorbereitung für `E2.2`) sowie
         strukturierte Untertitel-Referenzen (Vorbereitung für `E2.1`).
  - **Abnahme:** Kausale Unit-Tests (`src/lib/hls-manifest.test.ts`,
    `src/sources/zdf/zdf.test.ts`, bestehende `arte-consumer.test.ts` &
    `sources.test.ts`) ohne Live-Netzwerk belegen mit realistischen
    sanitisierten Fixtures: (a) gemeinsamer HLS-Parser zerlegt Audio-,
    Untertitel- und Video-Varianten inkl. relativer URIs und
    Accessibility-Flags korrekt für ARTE und ZDF; (b) ZDF modern `/video/...`,
    ZDF historisch `-100.html` und 3sat extrahieren `availableUntil`,
    `geoblocked`/`fsk`/`expired`, Multi-Audio (`deu`, `Originalton_englisch`,
    `ad`, `dgs`, `klare-sprache`) und Captions (`vtt`/`ttml`, `main` vs `hoh`);
    (c) AD/DGS/OV werden strikt von Standard-Deutsch getrennt und bei
    Standard-`LanguagePolicy` herausgefiltert; (d) bei defektem/geändertem
    ZDF-HTML fällt das Modul sauber auf MP4-Header-Probing zurück, ohne zu
    werfen; (e) SSRF-Negativfälle (fremde Hosts, Credentials in URL,
    überlange Payloads) werden fail-closed abgewiesen. Gates:
    `./scripts/pf check` und `./scripts/pf test --suite sources.unit --strict`
    grün.

- [x] **E1.2 — ZDF-/3sat-Integration in Registry, `SourceEnrichment`, generischen HLS-Stream-Dispatch & Doku.**

  - **Voraussetzung:** `E1.1`.
  - **Owner:** `src/sources/types.ts`, `src/sources/registry.ts`,
    `src/sources/enrichment-store.ts`, `src/sources/generic/index.ts`,
    `src/transports/hls.ts`, `src/app/api/providers/route.ts`,
    `tests/integration/sources-enrichment-runtime.test.ts`,
    `test-matrix/domains/catalogue-sources.json`, `docs/providers.md`,
    `docs/architecture.md`, `README.md`, `README.de.md`.
  - **Umsetzung:**
    1. **Typen & Registry (`src/sources/types.ts`, `src/sources/registry.ts`, `src/sources/enrichment-store.ts`):**
       - `SourceModuleId` um `"zdf"` erweitern (`"ard" | "zdf" | "arte" | "srf" | "youtube" | "generic"` — 6 isolierte Sendermodule); `SourceAudioEvidence` um `"zdf_media"` ergänzen.
       - `SourceFacts` und `SourceEnrichment.extraJson` (keine Schema-Migration
         nötig!) um optionale strukturierte `subtitleTracks` (`url`, `language`,
         `format`, `hearingImpaired`, `forced`) und `audioTracks` (`language`,
         `kind`, `label`) erweitern, die sowohl im Einzel-`enrich`-Pfad als auch
         im `enrichRenditions`-Loop von `enrichSourceAudio`
         (`src/sources/registry.ts`, inkl. `subtitleLanguage`, `subtitleLanguages`
         und `extraJson`) sauber persistiert und beim Readback
         (`applyStoredFacts`) wieder auf `ApiResultItem` hydriert werden. Dabei
         die bestehende **Multi-Slot-Cache-Trennung** (`distinctSlotUrls.size > 1`
         in `src/sources/registry.ts`) zwingend erhalten, damit mehrsprachige
         Slot-Zeilen bei warmem DB-Cache niemals kollabieren oder fremdsprachige
         Slots als Deutsch umetikettieren.
       - `zdfSource` in `sourceModules` vor `genericSource` registrieren (wird
         über `getProvidersOverview()` automatisch von `src/app/api/providers/route.ts`
         ausgeliefert); `genericSource`-Beschreibung ehrlich auf verbleibende
         generische Sender (KiKA, Phoenix, ORF usw.) anpassen.
    2. **Generischer `resolveStream`-Dispatch im HLS-Transport (`src/transports/hls.ts`):**
       - Den harten `isArteHls`-Sonderfall in `hlsDownloadAdapter.transfer`
         (`src/transports/hls.ts`) durch einen sauberen generischen Dispatch
         über das passende `SourceModule` mit `resolveStream` (`arteSource`,
         `zdfSource`) ersetzen, sodass `src/transports/hls.ts` keine
         sender-spezifischen Sonderzweige mehr hart einkodiert.
    3. **Test-Matrix & Dokumentation:**
       - `src/lib/hls-manifest.test.ts` und `src/sources/zdf/zdf.test.ts` in
         `test-matrix/domains/catalogue-sources.json` (`sources.unit`) und
         `src/lib/hls-manifest.ts` in `catalogue-sources.paths` aufnehmen.
       - `docs/providers.md`, `docs/architecture.md`, `README.md` und
         `README.de.md` auf die 6 Sendermodule (`ard`, `zdf`, `arte`, `srf`,
         `youtube`, `generic`) inkl. ZDF/3sat-Vertrag aktualisieren.
  - **Abnahme:** `tests/integration/sources-enrichment-runtime.test.ts` auf
    disposable SQLite **und** disposable PostgreSQL 18 belegt: (a) ZDF- und
    3sat-Einträge werden deterministisch über `zdfSource` (nicht `generic`)
    angereichert, persistieren `availableUntil`, `audioLanguage`,
    `subtitleLanguages` und strukturierte `subtitleTracks`/`audioTracks` in
    `SourceEnrichment`, clampen `expiresAt` auf `availableUntil` und liefern
    bei wiederholter Suche sofort Cache-Hits; (b) `hlsDownloadAdapter` löst
    sowohl ARTE- als auch ZDF-HLS-Streams über den generischen
    `resolveStream`-Dispatch auf; (c) `/api/providers` meldet das neue
    `zdf`-Modul sauber. Gates: `./scripts/pf check`,
    `./scripts/pf test --tier fast --tier contract --strict`,
    `./scripts/pf test --suite database.postgresql --strict` und
    `./scripts/pf build` grün.

---

## Phase 2 — Medien-Qualitäts-Upgrade & robuste Transfers

Ziel: Die bereits im Katalog (`CatalogueItem.urlSubtitle`) und in den
Sendermodulen (`ard`, `zdf`, `arte`) vorhandenen Medien-Fakten für spürbar
hochwertigere, verlässlichere Downloads nutzen.

- [x] **E2.1 — Untertitel-Download, TTML/VTT→SRT-Konvertierung & verlustfreies MKV-Muxing (inkl. Sidecar-Modus).**

  - **Voraussetzung:** `E1.2`.
  - **Owner:** `src/lib/subtitle-convert.ts` (neu),
    `src/lib/subtitle-convert.test.ts` (neu), `src/lib/settings-schema.ts`,
    `src/contexts/settings-context.tsx`,
    `src/app/settings/general-settings-cards.tsx`, `src/server/ffmpeg.ts`,
    `src/server/download-manager.ts`, `src/sources/enrichment-store.ts`,
    `src/catalogue/store.ts`,
    `tests/integration/source-workers-runtime.test.ts`,
    `tests/integration/settings-runtime.test.ts`, `docs/architecture.md`,
    `README.md`, `README.de.md`.
  - **Umsetzung:**
    1. **Pure Untertitel-Konvertierung (`src/lib/subtitle-convert.ts`):**
       - Konvertiert öffentliche Mediathek-Untertitel (`TTML`/`EBU-TT-D` XML
         wie von ARD/ZDF/3sat über Pingufunks vorhandenes `fast-xml-parser`
         analog `src/lib/xml.ts` mit `processEntities: false` — keine neue
         XML-Dependency — sowie `WebVTT`) seiteneffektfrei, strikt
         byte-begrenzt (`<= 10 MiB`) und XXE-sicher in sauberes UTF-8-SRT
         (inkl. korrekter Zeitstempel, Zeilenumbrüche und Tag-Bereinigung).
         Kein unzuverlässiger FFmpeg-TTML-Decoder nötig.
    2. **Setting & token-freie Untertitel-Auflösung (`src/lib/settings-schema.ts`, `src/server/download-manager.ts`):**
       - Neues Setting `download.includeSubtitles` (`boolean`, Default `true`)
         samt Toggle in `GeneralSettingsCards` (_„Untertitel herunterladen und
         einbetten“_).
       - **Kein Aufblähen von `JobSpec` / Release-Tokens (`MAX_RELEASE_TOKEN_LENGTH = 2048`):**
         Statt bis zu 6 lange Untertitel-URLs in `<enclosure>`-Tokens zu
         codieren, löst der Download-Worker die Untertitel-Kandidaten zur
         Laufzeit direkt über die kanonische `Download.url` aus dem lokalen
         `SourceEnrichment` (`urlIdentityHash`, strukturierte `subtitleTracks`)
         mit Fallback auf `CatalogueStore` (`urlSubtitle`, Sprache `deu` falls
         belegt) auf — null Token-Bloat, funktioniert auch für bereits
         eingereihte/wiederholte Jobs, max. 6 verifizierte `https:`-Spuren.
    3. **Fehlertolerantes Einmuxen / Sidecar (`src/server/ffmpeg.ts`, `src/server/download-manager.ts`):**
       - Bei aktivem `download.includeSubtitles` lädt der Worker die
         Untertitel unter eigenem begrenztem Timeout + `AbortSignal` ins
         Job-Staging-Verzeichnis und konvertiert sie zu `.srt`.
       - **Container-Vertrag:**
         - Bei `download.convertToMkv = true` (MKV): verlustfreies Stream-Copy-
           Muxing (`-c:v copy -c:a copy -c:s srt`) mit exaktem
           `-metadata:s:s:N language=<iso639_2>` und `-disposition:s:N`
           (`hearing_impaired` bei HoH/SDH, `forced` bei OmU).
         - Bei `download.convertToMkv = false` (MP4 unverändert für Tdarr etc.):
           saubere Sidecar-Dateien im Job-Ordner neben der Videodatei
           (`<basename>.<lang>.srt` bzw. `<basename>.<lang>.sdh.srt`), damit
           Sonarr/Radarr sie beim Import automatisch mitnehmen.
       - **Fehlertoleranz:** Scheitert der Download/Parse einer optionalen
         Untertitelspur (404/Timeout/korruptes XML), wird dies als strukturierte
         Warnung protokolliert — der Video-Download selbst bleibt erfolgreich!
  - **Abnahme:** Unit-Tests (`subtitle-convert.test.ts` für EBU-TT-D TTML,
    WebVTT, Zeit-Offsets, kaputtes XML, >10-MiB-Ablehnung) und Dual-Backend-
    Integrationstests (SQLite + PostgreSQL 18 mit realem lokalem `ffmpeg` +
    synthetischem Video & TTML/VTT-Mock) belegen: (a) MKV enthält echte
    SRT-Spur mit korrektem `language`-Tag & `hearing_impaired`/`forced`-Flag
    (verifiziert per `ffprobe`/`ffmpeg`); (b) bei `convertToMkv = false` liegt
    die Sidecar-`.srt` atomar neben der MP4; (c) HTTP 404 auf der Untertitel-URL
    bricht den Video-Download nicht ab; (d) bereits eingereihte Jobs ohne
    `SourceEnrichment`-/`CatalogueStore`-Untertitel laufen unverändert durch;
    (e) Desktop-only Visual QA auf `/settings` für den neuen
    Toggle (Mausklicks, Reload-Readback, 0 Konsolenfehler). Gates:
    `./scripts/pf check`, `./scripts/pf test --tier fast --tier contract --strict`,
    `./scripts/pf test --suite database.postgresql --strict`, `./scripts/pf build`.

- [x] **E2.2 — Optionales Dual-Audio-MKV (Deutsch + Originalton bei ARTE & ZDF/3sat).**

  - **Voraussetzung:** `E1.2`, `E2.1`.
  - **Owner:** `src/lib/settings-schema.ts`, `src/contexts/settings-context.tsx`,
    `src/app/settings/general-settings-cards.tsx`, `src/sources/types.ts`,
    `src/sources/arte/index.ts`, `src/sources/zdf/index.ts`,
    `src/transports/hls.ts`, `src/transports/hls-downloader.ts`,
    `src/server/ffmpeg.ts`, `tests/integration/hls-progress-runtime.test.ts`,
    `docs/providers.md`, `docs/architecture.md`.
  - **Umsetzung:**
    1. Neues Setting `download.includeOriginalAudio` (`boolean`, Default `false`
       für strikte Rückwärtskompatibilität) mit klarem deutschem Toggle in
       `GeneralSettingsCards` (_„Originalton als zweite Tonspur beibehalten
       (ARTE & ZDF/3sat, nur bei mehrspurigen Streams)“_).
    2. `ResolvedStream` (`src/sources/types.ts`) um optionales
       `secondaryAudio?: { url: string; language: string; title?: string }`
       erweitern; `arteSource.resolveStream` und `zdfSource.resolveStream`
       befüllen es ausschließlich dann, wenn im selben Master-Manifest neben
       der verifizierten deutschen Hauptspur eine zweite, eindeutig
       fremdsprachige Originaltonspur (`eng`, `fra`, … — **niemals**
       Audiodeskription!) existiert.
    3. `src/transports/hls.ts` & `src/server/ffmpeg.ts`: Bei aktivem
       `download.includeOriginalAudio` beide Tonspuren verlustfrei muxen
       (`0:a:0` = `deu` mit `disposition:default`, `0:a:1` = Original-ISO-639-2
       ohne `default`, eindeutiger Track-Titel). Fehlt die Zweitspur oder
       schlägt ihr Abruf fehl, sauberer dokumentierter Fallback auf die
       deutsche Hauptspur ohne Datenverlust.
  - **Abnahme:** Tests mit synthetischen Multi-Audio-HLS-Fixtures + lokalem
    `ffmpeg` belegen: (a) bei `download.includeOriginalAudio = false` bleibt
    exakt 1 deutsche Tonspur; (b) bei `true` enthält die erzeugte MKV exakt 2
    Tonspuren (`deu` default + `eng`/`fra` non-default, verifiziert via
    `ffprobe`/Stream-Inspektion); (c) eine AD-Spur wird niemals als
    Originalton-Zweitspur ausgewählt; (d) Desktop-only Visual QA auf `/settings`.
    Gates: `./scripts/pf check`,
    `./scripts/pf test --tier fast --tier contract --strict`,
    `./scripts/pf test --suite database.postgresql --strict`, `./scripts/pf build`.

- [x] **E2.3 — Pre-Download-Diskspace-Guard, begrenzter CDN-Retry & validiertes MP4-Range-Resume.**

  - **Voraussetzung:** keine (empfohlen direkt nach `E2.2`).
  - **Owner:** `src/server/download-transfer.ts`,
    `src/server/download-failure.ts`, `src/server/download-manager.ts`,
    `src/transports/mp4.ts`,
    `tests/integration/source-workers-runtime.test.ts`, `docs/architecture.md`.
  - **Umsetzung:**
    1. **Pre-Download-Diskspace-Guard (`src/server/download-manager.ts`):**
       Vor Transferstart `fs.statfs` auf Temp- und Zielverzeichnis prüfen; ist
       `totalSize > 0` bekannt und `freeBytes < Math.ceil(totalSize * 1.2) + 512 MiB`
       (bzw. `freeBytes < 512 MiB` bei unbekannter Größe), bricht der Job sofort
       fail-closed mit klarer Diagnose (`Insufficient disk space`) ab, statt
       GB-weise Daten bis `ENOSPC` herunterzuladen.
    2. **Begrenzter CDN-Retry mit Backoff (`src/server/download-transfer.ts`):**
       Transiente CDN-Störungen (`HTTP 429`, `502`, `503`, `504`, `ECONNRESET`,
       `ETIMEDOUT`, `inactivity_timeout`) innerhalb eines Chunk-/Transfer-Laufs
       maximal 3× mit begrenztem exponentiellem Backoff (z. B. 1 s, 3 s, 7 s,
       streng unter `AbortSignal`) wiederholen; permanente Fehler (`400`, `403`,
       `404`, `410`, `ENOSPC`) sofort ohne Retry abbrechen.
    3. **Validiertes MP4-Range-Resume (`src/server/download-transfer.ts`):**
       Schreibt in eine explizite Staging-Datei mit kleinem Sidecar-Validator
       (`etag` / `lastModified` / `totalLength`) im job-eigenen Temp-Ordner;
       setzt nach transientem Chunk-Abbruch nur dann per `Range: bytes=<offset>-`
       und `If-Range` fort, wenn der Server `206 Partial Content` mit exakt
       passender `Content-Range`-Gesamtlänge liefert — bei `200 OK` oder
       abweichendem Validator sauberer Neustart ab Byte 0 (niemals korrupte
       Mischdateien!).
  - **Abnahme:** Kausale Tests gegen lokalen synthetischen HTTP-Testserver auf
    disposable SQLite + PostgreSQL 18 belegen: (a) zu geringer freier Speicher
    (injizierter `statfs`-Mock) verhindert den HTTP-Transfer vollständig und
    markiert den Job sauber als fehlgeschlagen; (b) 2× `HTTP 503` + anschließender
    `206` werden per Backoff erfolgreich ohne Neustart bei Byte 0 fertiggestellt
    (Byte-for-Byte-SHA-256-Gleichheit zur Quelldatei); (c) wechselndes `ETag`
    zwischen Abbruch und Retry erzwingt sauberen Neustart ab Byte 0; (d) `HTTP 404`
    löst exakt 0 Retries aus; (e) `AbortSignal` bricht während des Backoffs
    sofort ab. Gates: `./scripts/pf check`,
    `./scripts/pf test --tier fast --tier contract --strict`,
    `./scripts/pf test --suite database.postgresql --strict`.

---

## Phase 3 — UX-Komplettierung, Ablauf-Radar & Diagnose-Transparenz

Ziel: Alle im Backend vorhandenen Fähigkeiten ehrlich und intuitiv in der
Desktop-Web-UI nutzbar machen, Rätselraten beim Matching beseitigen und
Konfigurations-Backups schmerzfrei ermöglichen.

- [x] **E3.1 — Dedizierte UI-Download-API (`/api/downloads`), vollständige Queue-Steuerung in `/downloads` & SSE-Live-Updates (`/api/events`).**

  - **Voraussetzung:** keine (baut direkt auf dem abgeschlossenen `A5.7`/`R1.2`-Backend auf).
  - **Owner:** `src/app/api/downloads/route.ts` (neu),
    `src/lib/live-events.ts` (neu), `src/app/api/events/route.ts` (neu),
    `src/server/activity-log.ts`, `src/server/download-manager.ts`,
    `src/app/downloads/page.tsx`, `src/app/page.tsx`, `src/app/search/page.tsx`,
    `src/app/logs/page.tsx`,
    `tests/integration/download-read-runtime.test.ts`,
    `tests/integration/protocol-sab-newznab-runtime.test.ts`,
    `docs/architecture.md`.
  - **Aktueller Befund:** `src/app/downloads/page.tsx` und
    `src/app/page.tsx` rufen direkt `/api/download` (den externen SAB-Adapter)
    ohne API-Key auf — sobald `PINGUFUNK_API_KEY` für Sonarr/Radarr gesetzt ist,
    scheitern Dashboard und Downloads-UI mit HTTP 401! Gleichzeitig bietet die
    UI nur `Retry`/`Delete` statt der fertigen Queue-Steuerung.
  - **Umsetzung:**
    1. **Dedizierte interne UI-Download-API (`src/app/api/downloads/route.ts`):**
       - Trennt Web-UI-Aufrufe sauber vom externen SAB-Protokolladapter
         (`/api`, `/api/download`): `GET /api/downloads` liefert Queue, History
         und verfügbare Kategorien; `POST /api/downloads` führt UI-Aktionen
         (`pause`, `resume`, `priority`, `change_cat`, `delete`, `retry`,
         `enqueue`) direkt gegen `src/services/download.ts` unter
         `writesEnabled()` aus — funktioniert zuverlässig auch bei aktivem
         `PINGUFUNK_API_KEY` (der niemals in den Browser gehört!) und lässt sich
         in `E5.1` sauber unter CSRF-Guard + optionale Web-UI-Auth stellen.
       - `/downloads`, `/` (Dashboard) und manuelle UI-Enqueues in `/search`
         komplett auf `/api/downloads` umstellen.
    2. **Queue-Steuerung in `/downloads` (`src/app/downloads/page.tsx`):**
       - Kopfzeile mit echtem Status-/Diskspace-Balken (`diskspace1`/
         `diskspacetotal1`, aktive Gesamtgeschwindigkeit, verbleibende MB)
         sowie globalem **Queue pausieren / fortsetzen**-Schalter inkl.
         deutlichem Pause-Banner.
       - Pro aktivem Queue-Eintrag: **Pause/Resume** (für `queued`/`paused`),
         **Prioritäts-Auswahl** (`Low`/`Normal`/`High`/`Force`),
         **Kategorie-Wechsel** (gegen dynamische Kategorienliste) und
         **Live-Abbruch / Entfernen** (mit `AlertDialog`-Bestätigung).
       - Bei `PINGUFUNK_WRITES_ENABLED=0` ehrliche Wartungs-Meldung statt
         stiller Fehler.
    3. **Leichtgewichtiges SSE (`src/lib/live-events.ts`, `src/app/api/events/route.ts`):**
       - Reiner In-Process Event-Emitter unter `src/lib/` (kompatibel mit dem
         Schichtenmodell aus `E4.3`, auch nach Umzug von `activity-log.ts` nach
         `src/lib/`) für `queue.updated` (gedrosselt max. 1×/s) und
         `activity.recorded`, gestreamt über `GET /api/events` (`text/event-stream`,
         `Cache-Control: no-store`, 20-s-Heartbeat, maximales Client-Cap z. B.
         32 Verbindungen, sauberes `AbortSignal`-Cleanup beim Schließen — 0
         zusätzliche DB-Abfragen bei Leerlauf).
       - `/`, `/downloads` und `/logs` nutzen `EventSource("/api/events")` mit
         automatischem Fallback auf gedrosseltes Polling bei Verbindungsabbruch.
  - **Abnahme:** Integrationstests auf disposable SQLite + PostgreSQL 18 belegen:
    (a) `/api/downloads` (`GET` & `POST`) funktioniert auch bei gesetztem
    `PINGUFUNK_API_KEY` fehlerfrei, während `/api/download` weiterhin strikt
    `401` ohne Key verlangt; (b) SSE-Event-Auslieferung, Heartbeat,
    Verbindungs-Cap und sauberes Cleanup bei Client-Disconnect (keine offenen
    Listener/Timer). Desktop-only Visual QA (`pingufunk-visual-qa`) auf
    `/downloads`, `/` und `/logs`: Mausklicks für globales Pause/Resume,
    Prioritätsänderung, Kategorie-Wechsel, Live-Abbruch-Dialog, 0 Konsolen- und
    0 Netzwerkfehler, Matched-Screenshots. Gates: `./scripts/pf check`,
    `./scripts/pf test --tier fast --tier contract --strict`,
    `./scripts/pf test --suite database.postgresql --strict`, `./scripts/pf build`.

- [x] **E3.2 — „Läuft bald ab“-Radar (`availableUntil`) in `/shows` & Dashboard + konsolidierte Navigation.**

  - **Voraussetzung:** `E1.2` (damit neben ARD & ARTE auch ZDF/3sat echte Ablaufdaten liefern).
  - **Owner:** `src/inventory/availability.ts`, `src/app/api/inventory/route.ts`,
    `src/app/shows/page.tsx`, `src/app/page.tsx`, `src/app/search/page.tsx`,
    `src/app/movies/page.tsx` (auf schlanken Next.js-Redirect reduzieren),
    `src/app/logs/page.tsx`, `src/components/layout/sidebar.tsx`,
    `tests/integration/metadata-inventory-runtime.test.ts`, `docs/architecture.md`.
  - **Umsetzung:**
    1. **Ablaufdaten im Bestand (`src/inventory/availability.ts`, `src/app/api/inventory/route.ts`):**
       - `SourceAvailabilityBadge` um `availableUntil: string | null`,
         `WantedSeriesAvailability` & `WantedMovieAvailability` um
         `earliestAvailableUntil: string | null` und `summary` um
         `expiringSoonCount: number` (Kandidaten mit `availableUntil` innerhalb
         der nächsten 7 Tage) erweitern.
       - Optionalen Query-Parameter `expiringWithinDays` (Ganzzahl `1..90`) in
         `GET /api/inventory` unterstützen.
    2. **Ablauf-Radar in `/shows` & Dashboard (`src/app/shows/page.tsx`, `src/app/page.tsx`):**
       - In `/shows`: klarer Filter **„Bald ablaufend (≤ 7 Tage)“**, Sortierung
         nach frühestem Ablaufdatum und gut sichtbare Ablauf-Badges (_„Läuft in
         3 Tagen ab“_ / _„Läuft heute ab“_) je Serie/Film.
       - Auf `/` (Dashboard): kompakte Karte **„Läuft bald ab“** mit Top-5-
         dringenden fehlenden Sonarr-/Radarr-Titeln und Direktlink in `/shows`.
    3. **Konsolidierte Navigation ohne UI-Leichen (`sidebar.tsx`, `/search`, `/movies`):**
       - `/shows` klar als **Bestand (Sonarr & Radarr)** (Serien + Filme +
         Ablauf-Radar) ausrichten.
       - `/search` um sauberen Medientyp-Filter (_Alle / Serien / Filme_, inkl.
         Query-Param `?type=movies`) ergänzen.
       - Redundante 300-LOC-Doppelseite `src/app/movies/page.tsx` durch einen
         schlanken serverseitigen `redirect("/search?type=movies")` ersetzen
         (Bookmarks bleiben gültig, 0 doppelter Suchcode!); `/movies`-Eintrag
         in `src/components/layout/sidebar.tsx` entfernen und den `/movies`-Link
         in `src/app/logs/page.tsx` auf `/search?type=movies` umstellen.
  - **Abnahme:** Tests auf disposable SQLite + PostgreSQL 18 belegen korrekte
    Berechnung und Filterung von `earliestAvailableUntil` und
    `expiringSoonCount` (inkl. Ausschluss bereits abgelaufener oder fehlender
    `availableUntil`-Werte). Desktop-only Visual QA (`pingufunk-visual-qa`) auf
    `/`, `/shows`, `/search?type=movies` und Redirect `/movies` →
    `/search?type=movies` (Mausklicks, Filter, 0 Konsolen-/Netzwerkfehler,
    Matched-Screenshots). Gates: `./scripts/pf check`,
    `./scripts/pf test --tier fast --tier contract --strict`,
    `./scripts/pf test --suite database.postgresql --strict`, `./scripts/pf build`.

- [x] **E3.3 — Interaktiver Match-Debugger (Dry-Run), Verbindungs-Tests & ehrliches `/setup`.**

  - **Voraussetzung:** keine (unabhängig startbar).
  - **Owner:** `src/matching/explain.ts` (neu),
    `src/app/api/diagnostics/match-explain/route.ts` (neu),
    `src/app/api/settings/test-connection/route.ts` (neu),
    `src/app/logs/page.tsx`, `src/app/settings/api-keys-card.tsx`,
    `src/app/settings/matching-settings-cards.tsx`,
    `src/app/setup/page.tsx`, `src/app/setup/arr-setup-tabs.tsx`,
    `tests/integration/settings-runtime.test.ts`,
    `tests/integration/protocol-sab-newznab-runtime.test.ts`,
    `docs/architecture.md`.
  - **Umsetzung:**
    1. **Dry-Run Match-Explainer (`src/matching/explain.ts`, `POST /api/diagnostics/match-explain`, `/logs`):**
       - Streng schreibfreier Dry-Run (`0` DB-Writes, `0` Grabs, funktioniert
         auch unter `PINGUFUNK_WRITES_ENABLED=0`!): Nimmt `tvdbId` (+ optional
         `season`/`episode`) oder `tmdbId` entgegen und protokolliert
         strukturiert jede Stufe der linearen Pipeline: (1) lokale Katalog-
         Kandidaten, (2) gespeichertes `SourceEnrichment`, (3) Episoden-/Titel-/
         Jahr-/Laufzeit-Prüfung, (4) `LanguagePolicy`-Bewertung, (5) finaler
         Newznab-Release-Titel oder konkreter Ablehnungsgrund.
       - Neuer Tab **„Match-Diagnose“** auf `/logs` mit Auswahl aus vorhandenem
         `ArrInventory` oder manueller ID-Eingabe.
    2. **Echte Verbindungs-Tests (`POST /api/settings/test-connection`, `/settings`):**
       - Testet auf Knopfdruck `sonarr`, `radarr`, `tvdb`, `tmdb` oder `srgssr`
         mit engem Timeout (5 s) gegen die serverseitig konfigurierten
         Zugangsdaten und liefert ausschließlich `{ ok, target, latencyMs, detail }`
         (streng redaktiert, niemals Secrets/URLs mit Credentials!).
       - „Verbindung testen“-Buttons direkt in `ApiKeysCards` (TVDB, TMDB,
         SRG-SSR), `SonarrMetadataCard` und `RadarrMetadataCard`.
    3. **Ehrliches `/setup` (`src/app/setup/page.tsx`, `src/app/setup/arr-setup-tabs.tsx`):**
       - Verwendet `pingufunkApiKeyStatus` aus `useSettings()` und ggf.
         konfigurierte `PINGUFUNK_PUBLIC_URL` (aus `/api/system`, ohne
         Credentials): Bei gesetztem `PINGUFUNK_API_KEY` zeigt `ArrSetupTabs`
         (`src/app/setup/arr-setup-tabs.tsx`) nicht mehr hart `pingufunk`,
         sondern den klaren Hinweis _„Dein serverseitig konfigurierter
         `PINGUFUNK_API_KEY`“_ (im offenen Betrieb weiterhin `pingufunk`).
  - **Abnahme:** Kausale Tests auf disposable SQLite + PostgreSQL 18 belegen:
    (a) `match-explain` erklärt sowohl einen positiven Match als auch einen
    Laufzeit-/Jahr-/Sprach-Ablehnungsgrund ohne DB-Writes oder Grabs;
    (b) `test-connection` meldet Erreichbarkeit, Authentifizierungsfehler und
    `CredentialConfigurationError` fail-closed ohne Secret-Leak; (c) Desktop-only
    Visual QA (`pingufunk-visual-qa`) auf `/logs` (Tab Match-Diagnose),
    `/settings` (Verbindungstests) und `/setup` (API-Key-Hinweis) mit
    Mausklicks, 0 Konsolen-/Netzwerkfehlern und Matched-Screenshots. Gates:
    `./scripts/pf check`, `./scripts/pf test --tier fast --tier contract --strict`,
    `./scripts/pf test --suite database.postgresql --strict`, `./scripts/pf build`.

- [x] **E3.4 — Konfigurations-Backup: JSON Export & atomarer Import (strikt ohne Secrets).**

  - **Voraussetzung:** keine (unabhängig startbar).
  - **Owner:** `src/lib/config-backup.ts` (neu),
    `src/lib/config-backup.test.ts` (neu),
    `src/app/api/settings/export/route.ts` (neu),
    `src/app/api/settings/import/route.ts` (neu),
    `src/app/settings/system-info-card.tsx`,
    `tests/integration/settings-runtime.test.ts`, `docs/architecture.md`,
    `README.md`, `README.de.md`.
  - **Umsetzung:**
    1. **Versioniertes Export-Schema (`pingufunk_config_v1` in `src/lib/config-backup.ts`):**
       - Exportiert ausschließlich nicht-geheime schreibbare Settings
         (`WritableSettingKey`, explizit ohne `CREDENTIAL_ENV`, ohne
         `internal.*`, ohne `DATABASE_URL*`), benutzerdefinierte Rulesets und
         YouTube-Quellen-/Mapping-Konfigurationen.
       - Strikte Zod-Validierung beim Import (Payload-Limit `<= 2 MiB`,
         Ablehnung unbekannter/geheimer/interner Keys, vollständige
         `normalizeSetting`-Prüfung jedes Wertes).
    2. **Dry-Run-Vorschau & atomarer Import (`GET /api/settings/export`, `POST /api/settings/import`):**
       - `POST /api/settings/import?dryRun=1` liefert eine Diff-Vorschau
         (geänderte Settings, hinzukommende/aktualisierte Rulesets und
         YouTube-Einträge) ohne DB-Write.
       - Regulärer `POST /api/settings/import` prüft `writesEnabled()`, wendet
         alle Änderungen atomar in einer Prisma-Transaktion an und lehnt
         teilweise ungültige Payloads komplett ab.
    3. **UI in `/settings` (Tab _System_):** Export-Download-Button und
       JSON-Import mit Dateiauswahl, Dry-Run-Vorschau und expliziter
       Bestätigung.
  - **Abnahme:** Tests auf disposable SQLite + PostgreSQL 18 belegen:
    (a) Export enthält garantiert 0 Secrets (`PINGUFUNK_API_KEY`, TVDB, TMDB,
    Sonarr, Radarr, SRG-SSR, Proxy, DB-URL) und 0 `internal.*`-Keys; (b)
    Round-Trip Export → Reset → Dry-Run → Import stellt Settings, Rulesets und
    YouTube-Mappings bitgenau wieder her; (c) ein einziger ungültiger Wert im
    Import-JSON rollt die gesamte Transaktion sauber zurück; (d) `503` unter
    `PINGUFUNK_WRITES_ENABLED=0`; (e) Desktop-only Visual QA auf `/settings`
    (Tab _System_). Gates: `./scripts/pf check`,
    `./scripts/pf test --tier fast --tier contract --strict`,
    `./scripts/pf test --suite database.postgresql --strict`, `./scripts/pf build`.

---

## Phase 4 — Null Architektur-Leichen: Säulen-Vollendung, Monolith-Abbau & Boundary-Guard

Ziel: Jede historische RundfunkArr-Reststruktur restlos beseitigen — die
Schatten-Schicht `src/services/` vollständig auflösen, alle verbliebenen
Schwergewichte modular schneiden und die sauberen 4-Säulen-Grenzen maschinell
in `./scripts/pf check` und CI erzwingen.

- [x] **E4.1 — Schatten-Schicht `src/services/` vollständig auflösen & Quer-Imports zwischen den 4 Säulen beseitigen.**

  - **Voraussetzung:** Phase 1 + Phase 2 + Phase 3 abgeschlossen (alternativ
    bei vorgezogener Ausführung neue Module aus Phase 1–3 sofort direkt in die
    Zielordner legen).
  - **Owner:** gesamtes Verzeichnis `src/services/` (restlos auflösen und
    entfernen!), `src/metadata/**`, `src/inventory/**`, `src/catalogue/**`,
    `src/sources/**`, `src/matching/**`, `src/protocol/**` (neu),
    `src/downloads/**` (neu), `src/orchestration/**` (neu), `src/lib/**`,
    `src/app/**`, `tests/**`, `test-matrix/domains/*.json`,
    `scripts/test/verify-matrix-self-check.mjs`.
  - **Verbindlicher Ziel-Schnitt (alle 35 `src/services/*`-Dateien + `src/lib/`-Entflechtung; 0 Re-Export-Shims, 0 Leichen):**
    1. **Re-Export- & Legacy-Leichen restlos löschen:**
       `src/services/category.ts`, `src/services/movie-search-terms.ts`,
       `src/services/shows.ts` entfernen (Consumer direkt auf `@/metadata` bzw.
       `@/lib/title-search-terms` umstellen); Test-Fixtures unter
       `src/lib/__fixtures__/*` sauber nach `tests/fixtures/` umziehen; toten
       `download.enableHLS`-Cache-Key-Eintrag in `searchCacheContext`
       (`src/services/content-search.ts`) entfernen (historische DB-Keys bleiben
       über `settings-schema.ts` lesetolerant).
    2. **`src/lib/`-Rückwärts-Imports sauber auflösen:**
       - `src/lib/download-page.ts` → `src/downloads/download-page.ts`.
       - Reine In-Memory-Observability-Infrastruktur
         `src/server/decision-diagnostics.ts` und `src/server/activity-log.ts`
         → `src/lib/` (analog `src/lib/logger.ts`), sodass `lib`, `inventory`
         und `sources` nicht mehr nach `server` für reine Diagnosen/Logs greifen.
       - `src/lib/cache.ts -> @/sources/enrichment-store` entkoppeln (Cache-Clear-
         Orchestrierung in `src/orchestration/cache.ts` / `/api/cache/route.ts`).
       - `src/lib/mp4-audio-language.ts -> @/sources/arte` per schmalem
         Prädikat/Callback invertieren; `src/lib/system-information.ts -> @/server/tool-capabilities`
         durch explizite Übergabe aus `/api/system/route.ts` entkoppeln.
       - `src/services/ruleset-identity.ts` → `src/lib/ruleset-identity.ts`,
         damit `src/sources/arte` niemals `src/matching/` importiert.
    3. **Säule 1 (`src/metadata/`):** Übernimmt `tvdb.ts`, `tmdb.ts` (modular
       aufgeteilt in `src/metadata/tmdb/{client,cache,parser}.ts`) und
       `sonarr-metadata.ts`. Der Rückwärts-Import `src/metadata/* -> @/inventory/store`
       wird über schmale Read-Interfaces invertiert, sodass Säule 1 **niemals**
       Säule 2 importiert.
    4. **Säule 2 (`src/inventory/`):** Übernimmt `sonarr-provider.ts`,
       `radarr-provider.ts` und `arr-import-diagnostics.ts`. Die
       säulenübergreifende Bestands-Verfügbarkeit (`src/inventory/availability.ts`)
       zieht nach `src/orchestration/availability.ts`, sodass `src/inventory/`
       ein reiner Read-Only-Arr-Snapshot-Layer ohne `catalogue`- oder
       `sources`-Imports wird.
    5. **Säule 3a (`src/catalogue/`):** Löst die Quer-Imports
       `src/catalogue/search.ts -> @/sources/{srf,arte}` auf — `src/catalogue/`
       besitzt ausschließlich den lokalen Filmlisten-Parser, Sync und SQLite/PG-
       FTS-Store; die quellenübergreifende Suche (`src/services/content-search.ts`,
       `catalogue`, `srf`, `arte` und `youtube`) liegt in
       `src/orchestration/content-search.ts`.
    6. **Säule 3b (`src/sources/`):** Übernimmt `srgssr-api.ts` →
       `src/sources/srf/client.ts` sowie `youtube-bindings.ts`,
       `youtube-catalogue.ts`, `youtube-identities.ts` und `youtube-report.ts`
       → `src/sources/youtube/`; reine Domain-Wertelogik (`language-editions.ts`,
       `rendition-quality.ts`) wandert nach `src/lib/`.
    7. **Säule 4a (`src/matching/`):** Übernimmt `rulesets.ts`,
       `ruleset-generator.ts`, `release-title.ts`, `mediathek-release.ts`,
       `movie-search-context.ts`, `tv-search-terms.ts`,
       `tv-search-candidates.ts`, `sonarr-rss.ts` und `mediathek.ts`.
    8. **Säule 4b (`src/protocol/` & `src/downloads/`):**
       - `src/protocol/`: `newznab-xml.ts`, `nzb-release.ts`, `sab-api.ts`,
         `ui-nzb.ts`.
       - `src/downloads/`: `download.ts`, `download-page.ts`,
         `enqueue-intent.ts`, `job-diagnostics.ts`, `source-enqueue.ts`.
    9. **Test-Matrix im selben Cutover aktualisieren:** Alle
       `test-matrix/domains/*.json`-Pfadregeln und Suite-Kommandos auf die
       neuen Pfade umstellen (keine toten `src/services/*`-Globs zurücklassen!).
  - **Abnahme:** `src/services/` existiert nicht mehr (`0` Dateien); keine
    rückwärtsgerichteten Imports mehr zwischen Säule 1, 2, 3a und 3b; alle
    bestehenden und neuen Tests (SQLite + PostgreSQL 18) laufen ohne
    Verhaltensänderung grün. Gates: `./scripts/pf check`,
    `./scripts/pf test --tier fast --tier contract --strict`,
    `./scripts/pf test --suite database.postgresql --strict`,
    `./scripts/pf build` grün.

- [x] **E4.2 — Verbliebene Monolithen modular schneiden (saubere Einzelverantwortung).**

  - **Voraussetzung:** `E4.1`.
  - **Owner:** `src/matching/series.ts` (~1.087 LOC),
    `src/downloads/download.ts` (~992 LOC), `src/protocol/newznab-xml.ts`
    (~803 LOC), `src/matching/mediathek.ts` (~798 LOC),
    `src/sources/arte/index.ts` (~734 LOC), `src/server/download-manager.ts`
    (~702 LOC), `src/sources/registry.ts` (~515 LOC), zugehörige Unit- &
    Integrationstests, `test-matrix/domains/*.json`.
  - **Umsetzung:**
    1. `src/matching/series.ts` → `series-candidates.ts`,
       `series-episode-match.ts`, `series-programme.ts`, schlanke Fassade
       `series.ts`.
    2. `src/downloads/download.ts` → `queue-read.ts`, `queue-mutations.ts`,
       `history.ts`, `categories.ts`, `sab-status.ts`, `index.ts`.
    3. `src/protocol/newznab-xml.ts` → `src/protocol/newznab/{serializer,item-builder,details,validation,index}.ts`.
    4. `src/matching/mediathek.ts` → `rss-sync.ts`, `search-orchestrator.ts`.
    5. `src/sources/arte/index.ts` (sofern nach `E1.1` noch >450 LOC) →
       `src/sources/arte/{player,hls,index}.ts`; `src/sources/registry.ts` →
       `registry.ts` + `batch-enrichment.ts`.
    6. `src/server/download-manager.ts` → `src/server/worker/{supervisor,job-runner,recovery,index}.ts`.
    7. Keine Verhaltens- oder Vertragsänderung; jeder neue Teil-Owner hat klare
       englische Inline-Verträge und überschreitet ~450 LOC nicht.
  - **Abnahme:** Keine der aufgeteilten Produktdateien überschreitet 450 LOC;
    alle Exports und bestehenden Verträge (Newznab, SAB, Worker-Lease,
    Matching, ARTE-Multi-Slot-Cache) bleiben vollständig erhalten; alle Gates
    (`./scripts/pf check`, `--tier fast --tier contract --strict`,
    `database.postgresql`, `build`) grün.

- [x] **E4.3 — Automatisierter Architektur-Boundary-Guard, Knip-Schärfung & Doku-Abschluss.**

  - **Voraussetzung:** `E4.1`, `E4.2`.
  - **Owner:** `scripts/tooling/verify-architecture-boundaries.mjs` (neu),
    `knip.json`, `scripts/pf.mjs`, `test-matrix/domains/quality.json`,
    `test-matrix/runtime-budgets.json`,
    `scripts/test/verify-matrix-self-check.mjs`, `docs/architecture.md`,
    `docs/providers.md`, `docs/agent-workflow.md`, `AGENTS.md`, `README.md`,
    `README.de.md`.
  - **Umsetzung:**
    1. **Boundary-Guard (`scripts/tooling/verify-architecture-boundaries.mjs`):**
       - Verbietet die Wiedereinführung von `src/services/`.
       - Erzwingt maschinell die gerichteten Schicht-/Säulengrenzen über
         Import-Analyse aller `src/**/*.{ts,tsx}`-Dateien:
         - `lib` → importiert nur `lib`, `types` (keine Säulen, kein `server`,
           kein `orchestration`, kein `app`).
         - `metadata` → importiert nur `lib`, `types` (kein `inventory`,
           `catalogue`, `sources`, `matching`, `protocol`, `downloads`,
           `orchestration`, `app`).
         - `inventory` → importiert nur `lib`, `types`, `metadata` (kein
           `catalogue`, `sources`, `matching`, `protocol`, `downloads`,
           `orchestration`, `server`, `app`).
         - `catalogue` → importiert nur `lib`, `types`, `server/owned-process`
           (kein `sources`, `matching`, `protocol`, `downloads`,
           `orchestration`, `app`).
         - `sources` → importiert nur `lib`, `types`, `metadata`,
           `server/owned-process`, `server/ytdlp-binary` (kein `inventory`,
           `catalogue`, `matching`, `protocol`, `downloads`, `orchestration`,
           `app`).
         - `transports` → importiert nur `lib`, `types`, `sources`, `server`
           (kein `matching`, `protocol`, `downloads`, `orchestration`, `app`).
         - `matching`, `protocol`, `downloads`, `orchestration`, `server` →
           dürfen Säulen und `lib`/`types` nutzen, aber **niemals** `app`
           (und bleiben untereinander zyklenfrei; nur `app` sitzt ganz oben).
    2. **Knip 6 (`code.dead-code`) statt doppeltem Dead-File-Skript schärfen (`knip.json`):**
       - Kein zweiter handgeschriebener Dead-File-Scanner neben dem bereits
         vorhandenen Knip-Gate (`code.dead-code` in
         `test-matrix/domains/quality.json`)!
       - Stattdessen nach `E4.1`+`E4.2` `knip.json` schärfen: obsolete Einträge
         entfernen, unbenutzte Exports/Typen bereinigen, prüfen ob `exports` /
         `types` aus `exclude` entfernt werden können, und sicherstellen, dass
         Next-16-Einstiegspunkte (inkl. `src/proxy.ts`) von Knip sauber erkannt
         werden.
    3. **Integration in `./scripts/pf check` & `test-matrix/`:**
       - `verify-architecture-boundaries.mjs` und den bestehenden Knip-Check
         (`knip.json`) in `scripts/pf.mjs` (`check`) sowie `architecture.guard`
         als `light-parallel`-Suite in `test-matrix/domains/quality.json`
         (+ Selbsttest in `verify-matrix-self-check.mjs`) verankern.
    4. **Vollständige Doku-Synchronisation:**
       - Projektstruktur-Baum und Säulen-Eigentümer in `docs/architecture.md`,
         `docs/providers.md`, `AGENTS.md`, `README.md` und `README.de.md`
         exakt auf den bereinigten Stand aktualisieren.
  - **Abnahme:** (a) `node scripts/tooling/verify-architecture-boundaries.mjs`
    läuft in <1 s mit 0 Verstößen und verbietet `src/services/`; (b) dedizierter
    Negativ-Selbsttest in `verify-matrix-self-check.mjs` beweist, dass ein
    synthetischer illegaler Import (`metadata -> inventory`) sowie eine
    synthetische Datei unter `src/services/` hart abgelehnt werden; (c) Knip
    (`code.dead-code`) besteht mit 0 verwaisten Dateien/Dependencies; (d) alle
    Dokumentations-Links in `AGENTS.md`, `README.md`, `README.de.md`, `docs/`
    und `todo/` sind gültig; (e) `./scripts/pf check`,
    `./scripts/pf test --tier fast --tier contract --strict`,
    `./scripts/pf test --suite database.postgresql --strict` und
    `./scripts/pf build` grün.

---

## Phase 5 — Sicherheit & Benachrichtigungen (ohne `/api/metrics`, ohne Multi-Arch)

Ziel: LAN-/Browser-Sicherheit der Web-UI sauber abrunden und optionale,
SSRF-geschützte Benachrichtigungen ergänzen — strikt KISS und unter Wahrung
der expliziten Nutzer-Ausschlüsse (kein Prometheus/Metrics, kein ARM64-Build).

- [x] **E5.1 — Origin/Host-CSRF-Guard für mutierende UI-APIs & optionale Web-UI-Authentifizierung.**

  - **Voraussetzung:** `E3.1` (damit `/api/downloads` sauber von `/api/download`
    getrennt ist; nach `E3.3`/`E3.4` alle neuen mutierenden Routen direkt mit
    abgedeckt).
  - **Owner:** `src/lib/csrf-guard.ts` (neu), `src/lib/csrf-guard.test.ts`
    (neu), `src/lib/ui-auth.ts` (neu), `src/lib/ui-auth.test.ts` (neu),
    `src/proxy.ts` (neu, Next-16-Node.js-Request-Proxy mit `export function proxy`),
    `src/app/login/page.tsx` (neu),
    `src/app/api/auth/{login,logout,session}/route.ts` (neu), alle mutierenden
    UI-API-Routen (`auth/logout`, `cache`, `catalogue/sync`, `downloads`,
    `inventory/sync`, `proxy-test`, `rulesets`, `settings`, `settings/import`,
    `settings/test-connection`, `youtube/catalogue`, `diagnostics/match-explain`),
    `src/lib/settings-redaction.ts`, `src/app/api/settings/route.ts`,
    `src/contexts/settings-context.tsx`, `src/app/settings/page.tsx`,
    `src/app/settings/api-keys-card.tsx`,
    `tests/integration/settings-runtime.test.ts`, `docs/architecture.md`,
    `README.md`, `README.de.md`.
  - **Umsetzung:**
    1. **Standardmäßig aktiver CSRF-Guard (`src/lib/csrf-guard.ts`):**
       - Prüft auf allen mutierenden UI-API-Routen (`POST`, `PUT`, `PATCH`,
         `DELETE`): Ist `Origin`, `Referer` oder `Sec-Fetch-Site` gesetzt, muss
         der Origin exakt zum eigenen Request-Host oder zu `PINGUFUNK_PUBLIC_URL`
         passen (`Sec-Fetch-Site: cross-site` → `403 Forbidden`). Direkte
         Server-/CLI-Aufrufe ohne Browser-Origin bleiben funktionsfähig.
    2. **Optionale serverseitige Web-UI-Auth (`PINGUFUNK_UI_PASSWORD_FILE` / `PINGUFUNK_UI_PASSWORD`):**
       - Standardmäßig deaktiviert (volle Rückwärtskompatibilität für interne
         Homelab-/Forward-Auth-Setups).
       - Bei gesetztem Secret (inkl. Fail-Closed bei
         `CredentialConfigurationError` analog `PINGUFUNK_API_KEY`):
         - Signiertes `HttpOnly`, `SameSite=Lax` (`Secure` bei HTTPS)
           Session-Cookie (HMAC-SHA256 aus Server-Secret + Ablaufzeit, keine
           DB-Session-Tabelle nötig!), konstante Passwort-Prüfung
           (`timingSafeEqual`) und einfaches In-Memory-Rate-Limit auf
           `POST /api/auth/login`.
         - Next-16-`src/proxy.ts` (Node.js-Runtime, nativer Zugriff auf `fs`
           für `PINGUFUNK_UI_PASSWORD_FILE` und `node:crypto`) leitet
           unauthentifizierte Web-UI-Aufrufe auf `/login` um und lehnt
           unauthentifizierte UI-API-Aufrufe (inkl. `/api/downloads` und
           `/api/events`) mit `401` ab.
         - **Strikt ausgenommen (eigene Arr-/Ops-Verträge):** `/api/newznab*`
           und `/api` bzw. `/api/download` (externer SAB-Adapter, geschützt
           über `PINGUFUNK_API_KEY`), `/api/health` (Readiness-Probe) sowie
           `/login` und `/api/auth/*`. In der Doku klar empfehlen, außerhalb
           eines vertrauenswürdigen LANs stets **beide** Secrets
           (`PINGUFUNK_API_KEY_FILE` und `PINGUFUNK_UI_PASSWORD_FILE`) zu
           setzen.
         - Schreibgeschützte Statuskarte in `ApiKeysCards` (_„Web-UI-Schutz
           (optional)“_) und klare Doku für Reverse-Proxy-Forward-Auth
           (Authelia/Authentik/Traefik) in `docs/architecture.md` und beiden
           READMEs.
  - **Abnahme:** Kausale Unit- & Integrationstests (SQLite + PostgreSQL 18)
    belegen: (a) Cross-Site-`POST` mit fremdem `Origin` auf `/api/settings`
    oder `/api/cache` liefert `403`, Same-Origin liefert `200`; (b) ohne
    `PINGUFUNK_UI_PASSWORD` bleibt die UI frei erreichbar; (c) mit gesetztem
    `PINGUFUNK_UI_PASSWORD_FILE` leitet `/` auf `/login`, `/api/settings`
    liefert `401`, nach Login via `/api/auth/login` funktionieren UI & APIs
    mit gültigem Cookie, falsches Passwort liefert `401`, Fehlkonfiguration
    schlägt fail-closed (`503`) fehl; (d) `/api/newznab?t=caps`, `/api/health`
    und `PINGUFUNK_API_KEY`-geschützte Arr-Aufrufe bleiben von der UI-Auth
    unbeeinträchtigt; (e) Desktop-only Visual QA für `/login` + Login-Flow +
    Logout-Button + Statuskarte unter `/settings` (Mausklicks, Tastatur nur
    für Passworteingabe, 0 Konsolenfehler). Gates: `./scripts/pf check`,
    `./scripts/pf test --tier fast --tier contract --strict`,
    `./scripts/pf test --suite database.postgresql --strict`, `./scripts/pf build`.

- [x] **E5.2 — Optionale, SSRF-geschützte Benachrichtigungs-Webhooks (Ntfy / Gotify / Generic JSON).**

  - **Voraussetzung:** `E2.3`, `E3.2`, `E5.1`.
  - **Owner:** `src/lib/notifications.ts` (neu), `src/lib/notifications.test.ts`
    (neu), `src/lib/settings-redaction.ts`, `src/lib/settings-schema.ts`,
    `src/app/api/settings/route.ts`, `src/contexts/settings-context.tsx`,
    `src/app/settings/page.tsx`,
    `src/app/api/notifications/test/route.ts` (neu),
    `src/app/settings/api-keys-card.tsx`,
    `src/app/settings/general-settings-cards.tsx`,
    `src/server/worker/job-runner.ts` (bzw. `src/server/download-manager.ts`
    vor `E4.2`), `src/server/enrichment-worker.ts`,
    `tests/integration/settings-runtime.test.ts`, `docs/architecture.md`,
    `README.md`, `README.de.md`.
  - **Umsetzung:**
    1. **Serverseitige Secret-Konfiguration & SSRF-Schutz (`src/lib/notifications.ts`, `src/lib/settings-redaction.ts`):**
       - Webhook-Ziel ausschließlich serverseitig via
         `PINGUFUNK_WEBHOOK_URL_FILE` (oder `PINGUFUNK_WEBHOOK_URL`) +
         optionalem `PINGUFUNK_WEBHOOK_TOKEN_FILE` konfigurierbar (niemals
         Klartext im Browser, automatische Logger-Redaktion, keine offenen
         Redirects `redirect: "error"`, striktes 5-s-Timeout, Fail-Closed-Status
         in `ApiKeysCards`).
       - Nicht-geheime Steuerung in `settings-schema.ts`:
         `notifications.format` (`"generic" | "ntfy" | "gotify"`, Default
         `"generic"`), `notifications.onDownloadFailed` (`boolean`, Default
         `false`), `notifications.onExpiringSoon` (`boolean`, Default `false`),
         `notifications.expiringDays` (`integer` `1..14`, Default `3`).
    2. **Zwei präzise, rauschfreie Ereignisse (ohne Schema-Migration):**
       - **Dauerhaft fehlgeschlagener Download:** Feuert nach Ausschöpfung der
         CDN-Retries (`E2.3`) einmalig mit Titel, Kategorie und redaktierter
         Fehlerursache.
       - **Ablauf-Warnung:** Feuert beim täglichen Enrichment-/Inventory-Lauf
         einmalig pro überwachtem fehlendem Titel mit `availableUntil` innerhalb
         `notifications.expiringDays` (dedupliziert über
         `Config["internal.notifications.sent"]`, automatisch vor
         `/api/settings` und Konfigurations-Export verborgen).
       - Test-Endpunkt `POST /api/notifications/test` (mit CSRF-Guard aus
         `E5.1`) + „Test-Benachrichtigung senden“-Button in `/settings`.
  - **Abnahme:** Kausale Tests gegen lokalen Mock-HTTP-Empfänger auf disposable
    SQLite + PostgreSQL 18 belegen: (a) alle 3 Payload-Formate (`generic`,
    `ntfy`, `gotify`) senden korrekte Header/Bodies ohne Secret-Leak im Log;
    (b) Redirect-Antwort (`302`) wird fail-closed abgelehnt; (c) Ablauf-Warnung
    wird sauber dedupliziert (kein Spam bei erneutem Lauf); (d) fehlgeschlagener
    Webhook-Versand beeinträchtigt niemals den Download-Worker oder die
    Queue-Persistenz; (e) Desktop-only Visual QA auf `/settings`. Gates:
    `./scripts/pf check`,
    `./scripts/pf test --tier fast --tier contract --strict`,
    `./scripts/pf test --suite database.postgresql --strict`, `./scripts/pf build`.

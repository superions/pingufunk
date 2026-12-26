# Quellen, Sendermodule & Arr-Integration

Pingufunk trennt **Metadaten-/Bestandsquellen** (TVDB, TMDB, Sonarr, Radarr,
`data/shows.json`) strikt von **Download-/Katalogquellen** (lokaler
Mediathek-Katalog + 7 isolierte Sendermodule).

## 7 isolierte Sendermodule (`src/sources/`)

Alle Sendermodule implementieren dasselbe minimale Interface (`id`, `matches`,
`enrich`, optional `resolveStream`) hinter einer gemeinsamen Fehler-Firewall
(`src/sources/registry.ts`, begrenzte Parallelität und Einzel-Timeout). Fehler
eines einzelnen Moduls oder Eintrags protokollieren strukturiert über
`src/lib/logger.ts`, setzen einen kurzen Negativ-Cooldown und lassen andere
Treffer unberührt weiterlaufen.

1. **`src/sources/ard/`:** ARD Page-Gateway-API für den gesamten ARD-Verbund
   (Das Erste, BR, NDR, WDR, SWR, MDR, HR, RBB, SR, ONE …). Unterstützt alle
   kanonischen Base64url-Item-IDs der ARD Mediathek (`crid://`, `brid://`,
   RFC-4122-UUIDs inkl. Einzel-Fassungssuffix wie `/audiodeskription`,
   `/gebaerdensprache` oder `/originalversion` sowie `rbb_<uuid>`-IDs) bei
   strikter Roundtrip- und URL-Validierung. Tolerantes Parsing
   (`availableTo: null`, `mediaCollection: null`, Block-Flags ohne Crash), keine
   CDN-Host-Allowlists, `stableUrlIdentity`-basiertes URL-Matching
   (`matchArdMediaEntries`: erst exakter URL-Treffer, bei Miss Abgleich über
   `stableUrlIdentity` gegen rotierte Query-Tokens bei weiterhin strikter
   Trennung unbekannter Selektoren wie `&audio=other` und Fail-Closed bei
   widersprüchlichen Editionen/Maßen), **kanonischer Live-Rendition-Auflösung**
   (`src/sources/ard/live-fallback.ts`) bei veralteten/re-kodierten Filmlisten-URLs
   (wenn kein exakter/`stableUrlIdentity`-Treffer und kein Konflikt vorliegt,
   wählt der Evaluator streng fail-closed bei identischem `(origin, mediaClass)`
   und strikter Fassungsisolation `standard`/`audio_description`/`clear_speech`/
   `original_version` — niemals `sign_language` — die kanonischen Live-Renditions
   des ARD-Players nach `resolutionBucket(width, height)` inkl. Cinemascope
   `1920×800` → HD aus), **expliziter `unavailable`-Negativ-Cache-Semantik**
   (`fetchArdSourceResult` meldet HTTP `404`/`410`, geoblockte oder
   FSK-/Login-gesperrte Player direkt als `unavailable` ohne unnötigen
   `generic`-Fallback), klarer
   Trennung von Standard, Audiodeskription und Klarer Sprache (`origLang=de` wird
   nicht als `OV` markiert), gezielter MP4-Header-Fallback (`probeMp4MediaFacts`) ausschließlich
   für gematchte progressive MP4s mit fehlender Page-Gateway-Audiodeklaration
   (`audios: []` oder `und`/`unknown`) auf allowlist-geprüften
   `isProbeableMp4`-Hosts (z. B. `ctv-videos.daserste.de`, ohne Lockerung der
   Host-Allowlist; gemischte Tonspuren, `mul`/`zxx`, `sign-language` und
   blockierte Streams bleiben strikt fail-closed und `ard_media`-`sourceAudioEvidence`
   bleibt ausschließlich an eindeutige Page-Gateway-Deklarationen gekoppelt),
   strukturierte Page-Gateway-Untertitel (`webvtt`/`ebutt`, HoH/SDH-Kennzeichnung,
   dedupliziert mit `url_subtitle`-Fallback), deterministische Auswahl der
   kleinsten Standard-OV-MP4-Rendition (`SourceAudioTrack`, niemals AD/KS/DGS)
   für verlustfreies Single-Pass-Dual-Audio-MKV (`download.includeOriginalAudio`)
   sowie schlanker HLS-Fallback über den gemeinsamen
   RFC-8216-Parser (`src/lib/hls-manifest.ts`) inkl. `supportsStreaming`,
   `resolveStream` und `verifySourceAudio`-Unterstützung für verifizierte ARD-HLS-URLs.
2. **`src/sources/zdf/`:** ZDF-Familie (`ZDF`, `ZDFneo`, `ZDFinfo`, `ZDFtivi`)
   und `3sat`. Dreistufige, fehlertolerante Auflösung ohne fest einkodierte
   API-Secrets und ohne CDN-Host-Allowlists: (1) strikt SSRF-geschützte
   Seiten-/JSON-LD-/Next.js-/PTMD-v2-Auflösung für echte Ablaufdaten
   (`availableUntil`), Sperrflags (`geoblocked`, `fsk`, `drm`, `expired`),
   Fassungstrennung (`Standard`, `Klare Sprache`, `AD`, `DGS`, `OV`),
   strukturierte Untertitel (`vtt`/`ttml`/`xml`, `main` vs. `hoh`) sowie
   deterministische Auswahl der kleinsten progressiven Standard-OV-MP4
   (`extractZdfOriginalAudioTrack`, nach `bandwidthBps`, Bitrate-Token
   `_(\d+)k_` und Auflösung, niemals AD/KS/DGS, ausschließlich an
   verifizierten deutschen Standard-Slots) für verlustfreies
   Single-Pass-Dual-Audio-MKV (`download.includeOriginalAudio`); (2)
   gemeinsamer RFC-8216-HLS-Master-Parser (`src/lib/hls-manifest.ts`) für
   mehrspurige HLS-Streams inkl. generischem `resolveStream`-Dispatch und
   optionalem Dual-Audio-MKV (`download.includeOriginalAudio`); (3)
   Graceful Degradation auf begrenztes MP4-Header-Probing und
   Filmlisten-Untertitel bei Upstream-Layout-Wechseln.
3. **`src/sources/arte/`:** Konsolidiert Player-v2-API und den gemeinsamen
   RFC-8216-HLS-Manifest-Parser (`src/lib/hls-manifest.ts`). Explizites
   `LANGUAGE="de"` hat Vorrang vor Versionscodes; Fallback über
   Versionscode-Mapping (`VA-STA`) für `und`-MP4s ohne falsches `SUBBED`;
   mehrspur-tolerant (Standard > Klare Sprache, AD ausgeschlossen; bei
   aktivem `download.includeOriginalAudio` optionale fremdsprachige
   Originalton-Zweitspur für Dual-Audio-MKV, niemals AD), keine
   Akamai-Host-Allowlist und keine `avc1.`-Verengung. Liefert ohne Zusatz-Request
   `bandwidthBps`, `subtitleLanguages` (inkl. HoH-Metadaten) sowie direkte
   Filmlisten-Untertitel (`url_subtitle`, ohne `.m3u8`-Weiterleitung an den
   SRT-Konverter). Der alte HbbTV-OPA-v3-Pfad und `findArteCatalogueEditions`
   (`mediathekviewweb.de`) sind vollständig entfernt.
4. **`src/sources/srf/`:** Öffentliches `SourceEnrichment` (`validTo`,
   `blockReason`, direkte `VTT`/`TTML`-Untertitel aus `subtitleList` inkl.
   HLS-HoH-Abgleich, `1920×1080`-HLS-Auflösung und `bandwidthBps`) sowie
   HLS-Stream-Auflösung über `https://il.srgssr.ch/integrationlayer/2.0/srf/mediaComposition/video/<id>.json?onlyChapters=true`
   **ohne OAuth-Credentials** (inkl. `?urn=urn:srf:video:<id>` aus Filmlisten-`url_website`).
   Die optionale Live-Suche (`searchSrfItems`) bleibt über `isSrfEnabled()` strikt
   an konfigurierte SRG-SSR-OAuth-Credentials gekoppelt.
5. **`src/sources/orf/`:** Natives, salt-freies ORF-ON-Sendermodul (aktiv bei
   `provider.orf.enabled === "true"`). Dreistufig ohne fest einkodierte
   API-Secrets: (1) strikt SSRF-gesichertes öffentliches `on.orf.at`-JSON-LD
   (`VideoObject.expires` → `availableUntil`, fail-closed bei
   `"is_drm_protected":true`), (2) HLS-Manifest-Inspektion über
   `src/lib/hls-manifest.ts` (`width`/`height`, `bandwidthBps`, Untertitel-Sprachen
   inkl. HoH-Flag, HTTP-`403`-Geoblock → `unavailable`), (3) Graceful Degradation
   auf HLS + direkte Filmlisten-Untertitel sowie Unicode-sichere `(ÖGS)`-Erkennung.
6. **`src/sources/youtube/`:** YouTube-Katalog, Kanal-/Playlist-Zuordnung und
   Format-/Audio-Fakten; nutzt ausschließlich `src/metadata/` (Säule 1) für
   Serien-/Film-Zuordnung und `SourceEnrichment` für persistente Fakten.
   Auflösungen werden über `resolutionBucket(width, height)` (inkl. Cinemascope
   `1920×800` → `1080p`, `1280×536` → `720p` und sauberer Bucket-Deduplizierung
   von `2560×1440` + `1920×1080` auf max. 5 eindeutige Buckets) klassifiziert.
   Neben `h264`/`aac` werden `vp9`/`av1` und `opus` (insb. `2160p`/4K) mit
   ehrlichem Release-Tag (`.h264-`/`.VP9-`/`.AV1-`), faktischen Newznab-`video`/
   `audio`-Attributen und erzwungenem verlustfreiem `.mkv`-Muxing unterstützt
   (bei identischem Bucket bleibt `h264` + `aac` bevorzugt; historische
   `job_spec_v1`-Jobs ohne Codec-Felder gelten als `h264`/`aac`). Sprachpolitik
   & Untertitel: `resolveYoutubeMedia` bevorzugt deutsche Tonspuren, löst aber
   ohne Deutsch auch verifizierte fremdsprachige Originaltonspuren (ISO 639-1,
   niemals `und`/`mul`/`zxx`/AD/DRC) ehrlich mit `originalVersion: true` auf und
   extrahiert ausschließlich redaktionelle `raw.subtitles`-VTT-Spuren (niemals
   `automatic_captions`, max. 6 HTTPS-Spuren) in `SourceEnrichment`, sodass
   `selectLanguageVariants` (`includeOriginalAudio` / `includeGermanSubtitleOnly`)
   live aus dem Cache wirkt und `youtubeDownloadAdapter` + Worker den echten
   Container-Sprachtag (`deu`/`eng`/`fra`) samt SRT-Untertiteln ins MKV muxen.
   Vordergrund- & Hintergrund-Entkopplung: `youtubeSearchAdapter` trennt
   gebundene Treffer zuerst gegen den warmen `SourceEnrichment`-DB-Cache
   (0 `yt-dlp`-Spawns bei Cache-Hits), reichert im Vordergrund ausschließlich bei
   gezielten Suchen (`queries.length > 0` oder expliziter Serie) höchstens `8`
   uncached Videos (mit isoliertem Teilbudget bei Mischsuchen neben MediathekView)
   synchron an und übergibt ungefilterte RSS-/Bestands-Scans sowie Überhänge
   nicht-blockierend via `triggerDemandEnrichment` an den Hintergrund-Worker
   (ehrliches `coverage.candidateWindowLimited: true`, ungelöste Kandidaten bleiben
   strikt fail-closed ausgeschlossen); `warmWantedInventoryEnrichment` wärmt
   fehlende überwachte YouTube-Serien/-Filme zusätzlich mit bis zu `12` uncached
   Videos je Lauf im getrennten 2er-Sub-Chunk vor.
7. **`src/sources/generic/`:** Fallback für verbleibende generische Sender
   (KiKA, Phoenix usw.) über Katalog-Metadaten und optionales begrenztes
   MP4-Header-Probing.

## Persistenter Enrichment-Speicher & Sprachpolitik

- Gewonnene Fakten (Sprache, Auflösung, AD/OV/DGS/Klare Sprache, Ablaufdatum,
  validierte `sourceAudioEvidence` sowie optionale `resolvedUrl`-Alias-Zeilen
  bei ARD-Live-Rendition-Rewrites) werden in `SourceEnrichment` (PK `urlHash`
  ohne kurzlebige Query-Tokens) gespeichert und bei wiederholten Suchen direkt
  wiederverwendet (`src/sources/enrichment-renditions.ts` dedupliziert warme
  Multi-Slot-Treffer über `stableUrlIdentity` mit Qualitäts-Slot-Präferenz,
  sodass keine doppelten oder driftenden Newznab-GUIDs entstehen;
  `src/sources/facts-hydration.ts` heilt Alt-Zeilen mit `sourceModule: "generic"`
  und `audioLanguage: null` auf kanonischen ARD-Items einmalig über `ardSource`,
  während legitime Generic-Fallbacks via `fallbackFrom: "ard"` ohne Schleife
  settled bleiben).
- Produkt-Default der Sprachpolitik (`src/lib/language-policy.ts`):
  Audiodeskription (`includeAudioDescription: false`), Gebärdensprache
  (`includeSignLanguage: false`), Originalton (`includeOriginalAudio: false`)
  und reine Untertitelfassungen (`includeGermanSubtitleOnly: false`) sind
  standardmäßig ausgeschlossen und nur bei expliziter Aktivierung in der GUI
  enthalten.
- Auflösungen werden über Standard-Breiten-/Höhen-Buckets klassifiziert
  (`2160p`, `1080p`, `720p`, `576p`, `480p`), sodass Cinemascope (`1920×800`,
  `1280×536`) und 4:3-HD (`1440×1080`) zuverlässig erkannt werden.

## Sonarr- & Radarr-Integration (API v3, Read-Only)

- **Keine Produkt-Versions-Gates:** Pingufunk validiert ausschließlich die
  benötigten API-v3-Payloads und blockiert weder Sonarr v5+ noch Radarr v7+.
- **Per-Row-Isolation:** Einzelne unerwartete Einträge (z. B. TBD-Filme mit
  `year: 0`, leeres `originalTitle`, Specials `S00E00`, leerer Episodentitel)
  oder defekte Zeilen werden isoliert akzeptiert bzw. übersprungen, statt das
  gesamte Inventar mit `HTTP 503` abzubrechen.
- **Persistenter Read-Only-Snapshot (`src/inventory/`):** Synchronisiert
  periodisch überwachte Serien, Episoden (`monitored`, `hasFile`) und Filme als
  reine Lesekopie. Sonarr/Radarr bleiben alleinige _Source of Truth_.
- **Regelsätze (`data/rulesets.json` & `GeneratedRuleset`):** Bundled Rulesets
  sind mit dem Image gepinnt; optionale externe Updates erfordern Opt-in.

### Manueller Sender-Contract-Canary (`./scripts/pf canary-sources`)

- **Zweck & Isolation:** Prüft bei Bedarf manuell, ob die echten Sendermodule
  (`ard`, `zdf`, `3sat`, `arte`, `srf`, `orf`) weiterhin Sprache (`audioLanguage`)
  und verifizierte Videomaße (`width × height`) aus öffentlichen Stichproben
  extrahieren. Der reine Evaluator `src/sources/canary.ts` akzeptiert
  Stichproben strikt per Dependency Injection (0 `@/lib/mediathek-client`-Importe
  unter `src/sources/**`, 0 DB-Writes via `PINGUFUNK_WRITES_ENABLED=0`,
  secret-freie Ausgabe ohne URLs/Tokens/Header).
- **Aufruf:**
  `./scripts/pf canary-sources [--source ard|zdf|3sat|arte|srf|orf] [--fixture <pfad.json>] [--strict] [--json]`
  Ohne `--fixture` ermittelt ausschließlich der CLI-Wrapper
  `scripts/tooling/canary-sources.mjs` je einen aktuellen öffentlichen Eintrag
  (`>= 30 Min`) pro gewähltem Sender; mit `--fixture` läuft die Prüfung 100 %
  offline gegen lokale JSON-Fixtures. Exit-Code `0` bei `pass` (ohne `--strict`
  auch `degraded`), `1` bei `fail` (mit `--strict` auch bei `degraded`).
- **Kein CI-Blocker:** Läuft niemals in `./scripts/pf check`, `--tier fast`,
  `--tier contract` oder `ci.yml`, sondern nur lokal manuell oder per
  `workflow_dispatch` (`suite=canary`) in `.forgejo/workflows/integration.yml`.

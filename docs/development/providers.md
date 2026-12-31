# Sendermodule, `SourceEnrichment` & Arr-Vertrag

Pingufunk trennt **Metadaten-/Bestandsquellen** (TVDB, TMDB, Sonarr, Radarr,
`data/shows.json`) strikt von **Katalog- und Downloadquellen** (lokaler
Mediathek-Katalog + 9 isolierte Sendermodule).

---

## 1. Deklaratives `SourceModule`-Modell & Fehler-Firewall

Alle 9 Sendermodule liegen isoliert unter `src/sources/<modul>/` und werden
zentral in `src/sources/modules.ts` registriert. Außerhalb von `src/sources/**`
ist ausschließlich die Fassade `src/sources/registry.ts` (samt
`enrichment-store.ts`, `enrichment-renditions.ts`, `facts-hydration.ts`,
`batch-enrichment.ts`, `canary.ts`, `types.ts`) erlaubt.

Jedes `SourceModule` deklariert sein Verhalten vollständig über Metadaten:

| Feld                   | Zweck                                                                                  |
| ---------------------- | -------------------------------------------------------------------------------------- |
| `id` / `displayName`   | Kanonische Modul-ID und client-sicherer Anzeigename (`SOURCE_MODULE_DISPLAY_NAMES`)    |
| `name` / `description` | Vollständiger Modulname und Beschreibung für Status- und Provider-Übersichten          |
| `enrichmentProfile`    | Concurrency-Limit, Timeout, Generic-Fallback und Warmup-Lane (`http` \| `subprocess`)  |
| `enabledSettingKey`    | Optionaler DB-Schalter (z. B. `provider.orf.enabled`, `provider.youtube.enabled`)      |
| `providerCard`         | Deklarative Darstellung (`id`, `name`, `country`, `order?`, `capabilities`) für API/UI |
| `canaryChannels`       | Zielsender für den manuellen Contract-Canary (`./scripts/pf canary-sources`)           |
| `matches` / `enrich`   | Erkennung & Faktenextraktion → liefert `SourceFacts` (inkl. `verifiedProviderItemId`)  |
| `resolveStream`        | Optionale HLS-/Streaming-Auflösung (inkl. mehrspuriger Audio-/Untertitel-Tracks)       |

**Fehler-Firewall (`src/sources/registry.ts`):** Jeder Modul-Aufruf läuft mit
begrenzter Parallelität und Einzel-Timeout. Stürzt ein Modul ab oder überschreitet
ein Eintrag sein Timeout, protokolliert `logger` strukturiert, setzt einen
begrenzten Negativ-Cooldown und lässt alle übrigen Treffer unberührt weiterlaufen.

---

## 2. Die 9 isolierten Sendermodule

| Modul         | Sender / Scope                                             | Besonderheiten & Verträge                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| ------------- | ---------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **`ard`**     | Das Erste, BR, NDR, WDR, SWR, MDR, HR, RBB, SR, ONE        | Page-Gateway-API; Base64url-IDs (`crid://`, `brid://`, UUIDs, `rbb_<uuid>`) & kanonische Regional-URLs; `stableUrlIdentity`-Matching; **kanonischer Live-Fallback** (`live-fallback.ts`) bei re-kodierten Filmlisten-URLs (inkl. explizit belegter DGS-Fassungen bei Policy-Freigabe); `fsk_time_gated` vs. dauerhaftes `unavailable`; gezielter MP4-Header-Fallback auf allowlist-geprüften Hosts; kleinste Standard-OV-MP4 für Dual-Audio-MKV; strukturierte TTML/VTT-Untertitel; HLS-Fallback über `hls-manifest.ts`. |
| **`zdf`**     | ZDF, ZDFneo, ZDFinfo, ZDFtivi, 3sat                        | Dreistufig ohne fest einkodierte Secrets: (1) SSRF-geschützte Seiten-/JSON-LD-/Next.js-/PTMD-v2-Auflösung (`availableUntil`, FSK-Zeitfenster `fsk_time_gated`, Sperrflags, Fassungen, Untertitel, kleinste Standard-OV-MP4 für Dual-Audio-MKV), (2) gemeinsamer RFC-8216-HLS-Parser inkl. Dual-Audio-HLS, (3) Graceful Degradation auf paralleles MP4-Header-Probing & Filmlisten-Untertitel.                                                                                                                            |
| **`arte`**    | ARTE                                                       | Dynamische Player-v2-API (`/de/`, `/fr/`, `/en/`, `/es/`, `/it/`, `/pl/`) + gemeinsamer RFC-8216-HLS-Parser (`src/lib/hls-manifest.ts`). Progressive MP4s prüfen Rechte/Geoblock/Untertitel; HLS-`.m3u8`-Untertitel bleiben erhalten; `resolveStream()` unterstützt `VOF`/`VO`/`OmU`/AD/DGS gemäß Sprachpolitik; optional fremdsprachige OV-Zweitspur für Dual-Audio-MKV.                                                                                                                                                |
| **`srf`**     | SRG-SSR: SRF (DE), RTS (FR), RSI (IT), RTR (RM)            | Öffentliches `SourceEnrichment` (`validTo`, `blockReason`, `subtitleList`, reine DRM-Quellen → `unavailable`, 1080p-HLS, DSGS-Erkennung) und HLS-Stream-Auflösung (`maxHeight`, `audioUrl`, `secondaryAudio`, `subtitleTracks`) über den öffentlichen SRG-SSR Integration Layer **ohne OAuth-Secrets** inkl. Pro-Sender-Proxy (`PINGUFUNK_PROXY_SRF_URL`). Optionale paginierte Live-Suche erfordert konfigurierte SRG-SSR-OAuth-Credentials.                                                                            |
| **`orf`**     | ORF ON (Österreich, Opt-in `provider.orf.enabled`)         | Dreistufig ohne fest einkodierte Secrets inkl. Pro-Sender-Proxy (`PINGUFUNK_PROXY_ORF_URL`): (1) SSRF-geschütztes `on.orf.at`-JSON-LD (`expires`, zielvideo-begrenzte `is_drm_protected`-Prüfung), (2) HLS-Manifest-Inspektion (`DEFAULT`/`AUTOSELECT`/`audioGroupId`, `403`-Geoblock → `unavailable`, `secondaryAudio`, `subtitleTracks`), (3) progressive ORF-MP4-Probing & Unicode-sichere `(ÖGS)`-Erkennung.                                                                                                         |
| **`kika`**    | KiKA                                                       | Öffentliche, secret-freie KiKA-Video-JSON-API (`_next-api/proxy/v1/videos/<id>` + `/assets`): `availableUntil`, 404/Ablauf → `unavailable`, direkte WebVTT/TTML-Untertitel + Filmliste-`url_subtitle`, HD-Auflösung sowie AD/DGS-Erkennung mit allowlist-geprüftem MP4-/HLS-Probing-Fallback.                                                                                                                                                                                                                            |
| **`phoenix`** | Phoenix                                                    | Öffentliche, secret-freie Phoenix-CMS-JSON-API (`/response/id/<id>`) plus nachgelagerte ZDF-PTMD-Auflösung (`vod/ptmd/phoenix/<basemedia>`): `availableUntil`, 404/Ablauf → `unavailable`, Untertitel, HD-Auflösung und AD/DGS/KS-Klassifikation mit allowlist-geprüftem MP4-/HLS-Probing-Fallback.                                                                                                                                                                                                                      |
| **`youtube`** | Kuratierte Kanäle & Playlists (`provider.youtube.enabled`) | Multi-Codec (`h264`/`vp9`/`av1`, `aac`/`opus`, bis 4K `2160p`; VP9/AV1/Opus erzwingen MKV-Muxing); Cinemascope-Buckets; Dual-Audio-OV & redaktionelle VTT/TTML/SRT-Untertitel (niemals `automatic_captions`); Request-Pacing + 429-Backoff; >10 private Videos isoliert übersprungen; Opt-in Cookies (`O_NOFOLLOW`), PO-Token, Age-Gate & SponsorBlock (`off` \| `chapters` \| `remove`); 0 `yt-dlp`-Spawns bei Cache-Hits, max. 8 uncached synchron.                                                                    |
| **`generic`** | Funk, DW und sonstige Filmlisten-Sender                    | Katalog-Metadaten (`url_subtitle`), titelbasierte AD/DGS/KS/OV-Klassifikation und begrenztes Multi-Slot-MP4-/HLS-Probing auf kuratierten ÖR-CDNs (Funk & DW nutzen mangels stabiler secret-freier Public-JSON-API bewusst keinen fragilen HTML-Scraper).                                                                                                                                                                                                                                                                 |

### Bewusst ausgeschlossene externe Plattformen (Gate G3 / `R5.3b`)

- **Play Suisse:** Erfordert persönlichen SRG-SSR-Benutzeraccount (`sso.srgssr.ch`) sowie überwiegend Widevine-/FairPlay-DRM-geschützte Streams; kein unauthentifizierter öffentlicher Wiedergabevertrag. Freie SRG-SSR-Mediathekinhalte (`SRF`, `RTS`, `RSI`, `RTR`) werden stattdessen vollständig über `src/sources/srf/` (`il.srgssr.ch`) abgedeckt.
- **ServusTV On:** Hohe DRM-Quote bei Lizenzinhalten, strenge Geo-Restriktionen und fehlende stabile, secret-freie öffentliche JSON-API außerhalb der MediathekView-Filmliste.
- **Joyn / RTL+:** Dauerhaft wegen Account-Zwang und Widevine-DRM ausgeschlossen (kein DRM-Bypass, keine fest einkodierten Client-Secrets).

---

## 3. Persistentes `SourceEnrichment` & Sprachpolitik

- **Cache-Schlüssel:** `SourceEnrichment` speichert Fakten unter `urlHash`
  (abgeleitet über `stableUrlIdentity` ohne kurzlebige CDN-Query-Tokens).
- **Alias-Hydration & Multi-Slot-Deduplizierung:**
  - Bei ARD-Live-Rendition-Rewrites werden zusätzliche `resolvedUrl`-Alias-Zeilen
    gespeichert, sodass Folge-Lookups sofort treffen.
  - `src/sources/enrichment-renditions.ts` dedupliziert warme Multi-Slot-Treffer
    über `stableUrlIdentity` mit deterministischer Qualitäts-Slot-Präferenz,
    sodass Newznab-GUIDs stabil bleiben.
  - `src/sources/facts-hydration.ts` heilt alte `generic`-Zeilen ohne
    Audiosprache auf kanonischen ARD-Items einmalig über `ardSource`, während
    legitime Generic-Fallbacks (`fallbackFrom: "ard"`) ohne Schleife stabil
    bleiben.
- **Negativ-Cache & selektiver Reset:** `unavailable`-Einträge behalten eine
  Mindest-TTL (`>= 60 s`, Standard `900 s`) und klemmen `expiresAt` niemals in
  die Vergangenheit. Über `GET`/`DELETE /api/cache?scope=enrichment` (und
  `/settings` → _Cache_) lässt sich der Cache je Sendermodul gezielt einsehen
  und leeren.
- **Auflösungs-Buckets:** Standard-Breiten-/Höhen-Buckets (`2160p`, `1080p`,
  `720p`, `576p`, `480p`) erkennen Cinemascope (`1920×800` → `1080p`,
  `1280×536` → `720p`) und 4:3-HD (`1440×1080` → `1080p`) zuverlässig.
- **Sprachpolitik (`src/lib/language-policy.ts`):** Audiodeskription (`AD`),
  Gebärdensprache (`DGS`), Originalton ohne Deutsch (`OV`) und reine
  Untertitelfassungen (`OmU`) sind standardmäßig ausgeschlossen (`false`) und
  nur nach ausdrücklicher Aktivierung in `/settings` sichtbar; `Klare Sprache`
  (`includeClearSpeech`) und `Altbestand` (`includeUnverifiedLegacy`) sind
  standardmäßig aktiv (`true`).

---

## 4. Sonarr- & Radarr-Integration (API v3, Read-Only)

- **Keine Versions-Gates:** Pingufunk validiert ausschließlich die benötigten
  API-v3-Felder und unterstützt Sonarr v3–v5+ sowie Radarr v3–v7+ ohne
  künstliche Versionssperren.
- **Per-Row-Fehlerisolation:** Einzelne unerwartete Einträge (z. B. Filme mit
  `year: 0`, leeres `originalTitle`, Specials `S00E00`) werden isoliert
  normalisiert oder übersprungen, ohne das gesamte Inventar mit `HTTP 503`
  abzubrechen.
- **Read-Only-Snapshot (`src/inventory/`):** Synchronisiert periodisch
  überwachte Serien, Episoden (`monitored`, `hasFile`) und Filme. Pingufunk
  schreibt niemals in die Sonarr- oder Radarr-API.

---

## 5. Manueller Sender-Contract-Canary (`./scripts/pf canary-sources`)

Der Canary prüft bei Bedarf manuell, ob die Sendermodule (`ard`, `zdf`, `3sat`,
`arte`, `srf`, `rts`, `orf`, `kika`, `phoenix`) weiterhin Sprache (`audioLanguage`) und verifizierte
Videomaße (`width × height`) aus realen öffentlichen Stichproben extrahieren:

```bash
# Offline gegen lokale JSON-Fixtures (deterministisch, ohne Netzwerk)
./scripts/pf canary-sources --fixture <pfad.json> --strict

# Manueller Live-Check einzelner oder aller Sender (read-only, 0 DB-Writes)
./scripts/pf canary-sources --source ard --source zdf --json
```

- Der reine Evaluator `src/sources/canary.ts` akzeptiert Stichproben strikt per
  Dependency Injection (`PINGUFUNK_WRITES_ENABLED=0`, secret-freie Ausgabe ohne
  URLs/Tokens/Header).
- **Kein automatischer CI-Blocker:** Läuft niemals in `./scripts/pf check` oder
  `ci.yml`, sondern nur lokal manuell oder per `workflow_dispatch`
  (`suite=canary`) in `.forgejo/workflows/integration.yml`.

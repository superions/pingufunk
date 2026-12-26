# Pingufunk: Systematische Anreicherung, Laufzeit- & Lokalisierungs-Matching (Phasen-TODOs)

> **Status: ABGESCHLOSSEN**

Gültig gegen den jeweils aktuellen Stand von `origin/main` (bewusst ohne
festgeschriebene Commit-SHAs).

Dieses Dokument ist der **aktive ausführbare Phasenvertrag** für Pingufunk nach
dem vollständigen Abschluss von Architektur-Umbau
(`todo/architecture-overhaul.md`), Release-Hardening
(`todo/release-hardening.md`), erstem Produktausbau
(`todo/product-evolution.md`), Funktionsausbau (`todo/feature-expansion.md`)
und Betriebsreife (`todo/operational-excellence.md`, alle 13 Pakete
`O1.1`–`O4.4` abgeschlossen).

---

## Gemeinsame Leitlinien, Nutzerentscheidungen und Abnahmepolitik

- **Bestätigte Zielsetzung (2026-12-26):**
  - **Systematische Lösungen statt Einzelfallpflege:** Keine handgepflegten
    Einzeltitel-Workarounds in `data/shows.json` oder hartkodierte Ausnahmen
    für einzelne Filme/Serien (wie _Maria Wern_ oder _Die leisen und die großen
    Töne_). Jede Maßnahme löst die zugrundeliegende Produkt- bzw.
    Architekturklasse für alle Serien und Filme.
  - **Fail-Closed & 4-Säulen-Disziplin erhalten:**
    - `scripts/tooling/verify-architecture-boundaries.mjs` (`architecture.guard`)
      und Knip 6 (`code.dead-code`) melden bei jedem Paket 0 Verstöße;
      `src/services/` bleibt dauerhaft aufgelöst.
    - **Strikte Modulgrößen-Disziplin (≤ 450 LOC):** Keine geänderte oder neue
      Produktionsdatei überschreitet ~450 LOC. Dafür werden gezielt modulare
      Helper geschnitten:
      - `S1.1`: `src/sources/ard/live-fallback.ts` (hält `ard/index.ts` und
        `ard/media.ts` ≤ 450 LOC).
      - `S1.2`: Persistenz-/Hydrations-Helper in `src/sources/facts-hydration.ts`
        (hält `batch-enrichment.ts` und `enrichment-store.ts` ≤ 450 LOC).
      - `S3.1`: `src/matching/explain-series.ts` analog `explain-movie.ts`
        (hält `explain.ts` ≤ 450 LOC; `ruleset-editor-dialog.tsx` ≤ 450 LOC).
      - `S3.2`: Serien-Match-Status- und Badge-Logik in
        `src/orchestration/episode-availability.ts` und Darstellung in
        `src/app/shows/wanted-series-table.tsx` (hält `availability.ts` ≤ 450 LOC;
        `src/app/shows/page.tsx` bleibt unverändert, kein Wachstum über 473 LOC).
    - Kein blindes Topic-Prefix-Matching (Schutz vor Spin-off-Kollisionen wie
      `CSI` vs. `CSI: Miami` oder `Der Kommissar` vs. `Der Kommissar und das
Meer`).
    - Kein staffelübergreifendes Laufzeit-Mitteln (Schutz vor 45- vs.
      90-Minuten-Formatbrüchen zwischen Staffeln derselben Serie).
    - Kein Erraten von Sprache, Fassung oder Auflösung aus Dateinamen,
      Sendernamen oder Domainnamen; bestehende ARD-Host-/Selector-Sicherheitstests
      (`ard-cdn-evidence.test.ts`) sowie `P19.1`-Konfliktsperren bleiben
      vollständig erhalten.
  - **Null Prisma-Schema-Migrationen:** Alle Phasen nutzen ausschließlich das
    bestehende Schema (`SourceEnrichment` inkl. `extraJson`, `GeneratedRuleset`,
    `ArrSeries`/`ArrEpisode`, `TvdbSeries` inkl. der bislang ungenutzten Spalte
    `TvdbSeries.slug`, `TvdbEpisode`) auf SQLite und PostgreSQL 18 gleichwertig.
  - **Inline-Verträge & Dokumentation:** Jede nicht-triviale Änderung pflegt
    knappe englische Inline-Verträge gemäß `pingufunk-inline-doc`; betroffene
    Kerndokumente (`docs/providers.md`, `docs/architecture.md`, `AGENTS.md`)
    werden in `S4.1` aktualisiert.
  - **Prüf-, UI-, Push- & Deployment-Politik:**
    - Kausale Regressionstests (müssen vor Fix scheitern, nach Fix bestehen)
      über `./scripts/pf test --tier fast --tier contract --strict`,
      `./scripts/pf check`, `./scripts/pf build` (neue Spec-Dateien werden in
      `test-matrix/domains/*.json` registriert); keine Live-Sender- oder
      Live-Arr-Aufrufe in Standardtests.
    - UI-Änderungen (`/shows`, `/logs?tab=match`, `/rulesets`) werden
      desktop-only am ausgelieferten lokalen Dev-/Test-Bundle geprüft
      (`pingufunk-visual-qa`); alle temporären Prüfartefakte und `output/`-Verzeichnisse
      werden vor Abschluss entfernt.
    - **Expliziter Deployment- & Veröffentlichungsauftrag (2026-12-26):**
      Verifizierte Checkpoints werden direkt auf `origin/main` gepusht, über
      Forgejo CI gebaut/auf GitHub + GHCR veröffentlicht (`S4.1`) und erst nach
      grüner CI/GHCR gezielt im Homelab (`swarm-gitops.py --targeted` für Stack
      `media`) ausgerollt, rein lesend live verifiziert (0 Live-Grabs/Downloads)
      und in Myoxus OKF-validiert dokumentiert (`S4.2`).

---

## Phase 1 (`S1`): Kanonische ARD-Live-Rendition-Auflösung & Cache-Integrität

Primärer Owner: Säule 3a (`src/sources/ard/`, `src/sources/batch-enrichment.ts`,
`src/sources/facts-hydration.ts`, `src/sources/enrichment-store.ts`,
`src/app/api/search/route.ts`).

- [x] **S1.1 — Kanonische ARD-Live-Rendition-Auflösung bei veralteten Filmliste-URLs & explizite Sperr-/404-Semantik (`src/sources/ard/live-fallback.ts`, `src/sources/ard/page-gateway.ts`, `src/sources/ard/index.ts`, `src/sources/types.ts`, `src/sources/facts-hydration.ts`).**
  - **Ausgangslage / Problem:** Nach ARD-Re-Encodings/-Re-Publishes enthält die
    Filmliste ältere CDN-Build-URLs (z. B. `2026/08/26/..._25515_sendeton`),
    während die ARD Page-Gateway-API für dieselbe kanonische `ardVideoId`
    bereits neuere Live-URLs (`2026/11/25/..._33025_sendeton`) mit offizieller
    Sprachdeklaration (`deu`/`fra`, `standard`/`audio-description`,
    `availableTo`) ausliefert. `ardSource.enrichRenditions` in
    `src/sources/ard/index.ts` liefert bei 0 exakten `matchArdMediaEntries`-Treffern
    `null`, fällt auf `genericSource` zurück, verliert mangels `mdhd`-Tag
    (`language: "und"`) das `.GERMAN.`-Token → Radarr ordnet dem Film seine
    Originalsprache zu (z. B. Französisch bei _Die leisen und die großen Töne_).
    Gleichzeitig liefert `getArdSource` bei 404/410 und gesperrten Playern
    (`blockedByLoginOnly`, `blockedByFsk`, `geoblocked`) bisher ebenfalls `null`
    statt explizit `unavailable`, was fälschlich in `genericSource` fällt.
  - **Zielowner & Umsetzung:**
    - `src/sources/ard/page-gateway.ts`:
      - Führt den neuen typisierten Helper `fetchArdSourceResult(id, budget, signal): Promise<ArdSourceResult>`
        (`{ status: "ok"; data: ArdSourceData } | { status: "unavailable" } | { status: "invalid" }`)
        ein (`status: "unavailable"` bei HTTP 404/410, `blockedByLoginOnly`,
        `blockedByFsk`, `geoblocked`; `status: "invalid"` bei Schema-/ID-Mismatch).
      - `getArdSource(id, budget, signal): Promise<ArdSourceData | null>` behält
        seine bestehende Signatur und delegiert an `fetchArdSourceResult`
        (`res.status === "ok" ? res.data : null`), sodass `getArdMedia` und
        `src/sources/sources.test.ts` unverändert bleiben.
      - `ardSource.enrichRenditions` nutzt `fetchArdSourceResult` und liefert
        bei `status: "unavailable"` `[]`; `ardSource.enrich` liefert
        `{ status: "unavailable", ... }` (analog `zdfSource`), sodass der
        15-Minuten-Negativcache greift statt eines `genericSource`-Fallbacks.
    - Neues Modul `src/sources/ard/live-fallback.ts` (reine Logik, ≤ 220 LOC):
      - `classifyCatalogueArdEdition(item)`: klassifiziert die Ziel-Fassung der
        Katalogzeile (`standard | audio_description | clear_speech | sign_language | original_version`)
        aus Titel-Markern und kanonischen ARD-Fassungssuffixen (`/audiodeskription`,
        `/gebaerdensprache`, `/originalversion`).
      - **Strikter Fail-Closed-Zulässigkeits-Guard (`isEligibleForArdLiveFallback`):**
        Greift ausschließlich dann, wenn (1) `fetchArdSourceResult(id)` `status: "ok"`
        mit nicht-leerer `source.media` liefert, (2) 0 Filmliste-Slots über
        `matchArdMediaEntries` gematcht haben und 0 `conflictFallbacks` vorliegen,
        (3) kein aktiver Filmliste-Slot ein unbekannter Query-Selector auf
        demselben `origin + pathname` wie ein Live-Eintrag ist (z. B. `&audio=other`
        bleibt strikt fail-closed!), (4) mindestens ein aktiver sicherer
        HTTPS-Filmliste-Slot (`isSafeArdHttpsUrl`) exakt denselben `origin`
        (Hostname + `https:`) **und** dieselbe Medienklasse (`.mp4` ↔
        progressives MP4, `.m3u8` ↔ HLS) wie ein deklarierter Live-Eintrag in
        `source.media` teilt (so bleiben `evil.invalid`, `other.ard-mcdn.de`,
        `.m3u8`-vs.-`.mp4`-Mismatches, HTTP, Ports und Credentials zu 100 %
        abgelehnt!).
      - `selectLiveArdRenditions(media, item)`: wählt ausschließlich eindeutig
        deklarierte (`classifyArdAudio(...).status === "declared"`) Live-Einträge
        der passenden Medienklasse und Katalog-Fassung aus:
        - `standard`: bevorzugt eindeutige `audioLanguage === "de"` ohne
          AD/DGS/KS; nur falls keine deutsche Standard-Fassung existiert und
          alle Standard-Einträge exakt eine eindeutige Sprache tragen, wird
          diese mit ihrer echten `audioLanguage` geliefert (nie umdeklariert);
          mehrsprachige unklare Lagen bleiben fail-closed (`[]`).
        - `audio_description` / `clear_speech`: nur deklarierte AD- bzw.
          Klare-Sprache-Einträge.
        - `original_version`: nur deklarierte OV-Einträge (`originalVersion === true`
          oder `kind === "standard"` mit `audioLanguage !== "de"`, konsistent
          mit `originalVersion: true` markiert; nie deutsche Synchronspur).
        - `sign_language`: fail-closed (`[]`).
      - Qualitäts-Bucketing erfolgt über `resolutionBucket(width, height)` aus
        `@/lib/rendition-quality` (`2160p`/`1080p` → `url_video_hd`, `720p` →
        `url_video`, `576p`/`480p` → `url_video_low`), sodass CinemaScope-1080p-Filme
        (`1920×800`) korrekt in `url_video_hd` landen; Deduplizierung per
        `stableUrlIdentity`.
    - `src/sources/ard/index.ts` (`enrichRenditions` & `enrich`):
      - Führt ausgewählte Live-URLs einheitlich durch `resolveArdSlotFacts`
        (inkl. HLS-Inspektion bei HLS-Kandidaten, Untertitel, Dual-Audio-OV-Spur
        und `sourceAudioEvidence: { provider: "ard_media", videoId: id, language: "de", mediaIdentity: mediaSourceIdentity(liveUrl) }`).
      - Setzt `resolvedFromUrl` auf umgeschriebenen Renditions (`enrichRenditions`)
        bzw. `resolvedUrl` auf `SourceFacts` (`enrich`).
    - `src/sources/types.ts` & `src/sources/facts-hydration.ts`:
      - Ergänzt `resolvedUrl?: string` und `fallbackFrom?: SourceModuleId` auf
        `SourceFacts` und wendet Slot-Umschreibung in `applyLiveFacts`
        konsistent an (damit `ardSource.enrich()` und `enrichRenditions()`
        deckungsgleich sind).
  - **Erhaltener Vertrag:** Alle bestehenden Tests in
    `src/sources/ard/ard-cdn-evidence.test.ts` (insb. Z. 166–205 und Z. 731–760)
    bleiben unverändert grün; `ard/index.ts` und `ard/media.ts` bleiben ≤ 450 LOC.
  - **Binäre Abnahme:** Neue kausale Tests in
    `src/sources/ard/ard-cdn-evidence.test.ts`: veraltete `2026/08/26`-Filmliste-URL
    vs. `2026/11/25`-Live-API auf demselben ARD-Origin für Standard-DE (inkl.
    CinemaScope `1920×800`), AD-DE, OV-FR ohne `ovLanguageCode`, reine
    Fremdsprachen-Sendung, gesperrter/404-Player (`status: "unavailable"` / `[]`),
    fremder Host (`other.ard-mcdn.de`) & `&audio=other` fail-closed;
    `.GERMAN.1080p`-Release und `verifySourceAudio` auf der Live-URL bestehen.

- [x] **S1.2 — Cache-Abbildung umgeschriebener Live-URLs, Warm-Hydration von `sourceAudioEvidence`, Selbstheilung alter ARD-`generic`-Zeilen & `/api/search`-Parität (`src/types/index.ts`, `src/sources/facts-hydration.ts`, `src/sources/batch-enrichment.ts`, `src/sources/enrichment-store.ts`, `src/app/api/search/route.ts`).**
  - **Abhängigkeit:** `S1.1`.
  - **Ausgangslage / Problem:**
    1. Ohne Alias-Persistierung unter `urlHash(staleFilmlisteUrl)` verfehlt
       jeder Folge-Lookup den Cache. Werden 3 veraltete Slots auf < 3
       Live-URLs abgebildet, darf der warme Multi-Slot-Pfad in
       `batch-enrichment.ts` keine doppelten Items mit derselben Live-URL
       emittieren (sonst erzeugt `buildReleaseGuid` verschiedene GUIDs für
       `"720p"` vs. `"480p"` → doppelte Newznab-Releases!).
    2. `applyStoredFacts` stellt `sourceAudioEvidence` bisher nur für YouTube
       wieder her, nicht für warme ARD-/ZDF-/ARTE-Treffer.
    3. Bereits gecachte `sourceModule: "generic"`-Zeilen mit `audioLanguage: null`
       auf kanonischen ARD-Items (wie _Die leisen und die großen Töne_) müssen
       sich genau einmal selbst heilen — **ohne** eine Endlosschleife bei
       legitimen Generic-Fallbacks (z. B. DGS oder unklare MP4) zu erzeugen.
    4. `src/app/api/search/route.ts` ruft `applyStoredFacts` auf ungeteilten
       3-Slot-Items auf und schlägt `findStoredRow(item)` nach Slot-Mutation
       erneut nach (verliert `availableUntil` bei umgeschriebenen Live-URLs).
  - **Zielowner & Umsetzung:**
    - `src/types/index.ts`: optionales internes Feld `resolvedFromUrl?: string`
      auf `ApiResultItem`.
    - `src/sources/enrichment-store.ts` (≤ 450 LOC): `saveStoredEnrichment`
      bewahrt optionales `resolvedUrl`, `sourceAudioEvidence` und
      `fallbackFrom` verlustfrei in `extraJson` unter `writesEnabled()`.
    - `src/sources/facts-hydration.ts` (neue Helper bleiben hier, damit
      `batch-enrichment.ts` ≤ 450 LOC bleibt):
      - `isSafeResolvedHttpsUrl(url)` + `parseStoredSourceAudioEvidence(raw, effectiveUrl)`:
        strikte Laufzeitvalidierung (`provider ∈ {ard_media, zdf_media, arte_hbbtv}`,
        nicht-leere Strings, `mediaIdentity === mediaSourceIdentity(effectiveUrl)` —
        fail-closed bei Abweichung).
      - `applyStoredFacts`: schreibt bei validierter `extra.resolvedUrl` den
        aktiven Slot (bzw. alle als Ziel übergebenen Slots) um, bindet
        `sourceVideoDimensions` an die effektive URL und stellt validiertes
        `sourceAudioEvidence` wieder her.
      - `dedupeHydratedRenditions(items)`: dedupliziert warme Multi-Slot-Treffer
        anhand `stableUrlIdentity(primaryItemUrl(item))` (behält den zur
        aufgelösten Qualitätsstufe passenden / höchsten Slot) → 0 doppelte
        Newznab-GUIDs.
      - `isStoredEnrichmentSettled(item, row, url)`: markiert kanonische
        ARD-Items (`ardVideoId(item.url_website) !== null`) mit
        `row.sourceModule === "generic"` und `row.audioLanguage === null` nur
        dann als **unsettled**, wenn `extraJson.fallbackFrom !== "ard"` ist
        (streng ≤ 1 Selbstheilungsversuch für Alt-Zeilen vor `S1.2`; kein
        Endlos-Loop bei legitimen Fallbacks wie DGS!).
    - `src/sources/batch-enrichment.ts` (≤ 450 LOC):
      - `persistExpandedRenditions(moduleId, url, expanded, originalItem)`
        speichert `sourceAudioEvidence` in der primären `SourceEnrichment`-Zeile
        unter `primaryItemUrl(row)` **und** schreibt bei `resolvedFromUrl`
        (sowie für jeden aktiven veralteten Eingabe-Slot aus `originalItem`,
        deterministisch gepaart mit der passenden/nächsten Live-Rendition) eine
        Alias-Zeile unter `urlHash(staleSlotUrl)` mit `extraJson.resolvedUrl`.
      - Wenn `runModuleEnrichment` von `ard` auf `genericSource` zurückfällt,
        wird `fallbackFrom: "ard"` auf `SourceFacts` / `extraJson` vermerkt.
      - Sowohl der Multi-Slot- als auch der Single-Slot-Warmpfad prüfen
        `isStoredEnrichmentSettled` und deduplizieren über
        `dedupeHydratedRenditions`.
    - `src/app/api/search/route.ts`:
      - Hydriert aktive Slots konsistent gegen `storedMap` (schreibt
        aliased Slots auf `resolvedUrl` um, löscht nicht-umgeschriebene
        veraltete Geschwister-Slots bei Live-Rewrite und merkt `storedRow`
        vor Mutation in einer `Map`, sodass `availableUntil` erhalten bleibt).
  - **Binäre Abnahme:** Kausale Integrations- & Unit-Tests in
    `tests/integration/sources-enrichment-runtime.test.ts`:
    - Cold-Enrichment mit 3 veralteten ARD-Slots (auf 2 Live-URLs) speichert
      Live-URLs + Alias-Zeilen + `ard_media`-Evidenz;
    - Warm-Enrichment mit denselben 3 veralteten Slots erfolgt mit **0 HTTP-Calls**,
      liefert genau 2 deduplizierte Live-Items (0 doppelte Newznab-GUIDs!),
      `audioLanguage: "de"` + intaktes `sourceAudioEvidence` und besteht
      `verifySourceAudio`;
    - Vorab gespeicherte Alt-`generic`/`audioLanguage: null`-Zeile auf ARD-Item
      heilt sich einmalig auf `ard`/`de`; gesperrter/404-Player speichert
      `status: "unavailable"` (0 Fallback-Loop); DGS-Generic-Fallback mit
      `fallbackFrom: "ard"` bleibt danach settled (0 Endlos-Loop);
    - `PINGUFUNK_WRITES_ENABLED=0` schreibt nichts und wirft nicht.

---

## Phase 2 (`S2`): Intra-Staffel-Laufzeit-Herleitung & Metadaten-Lokalisierung

Primäre Owner: Säule 4 (`src/matching/series-episode-match.ts`) und Säule 1
(`src/metadata/tmdb/series.ts`, `src/metadata/series.ts`,
`src/metadata/sonarr-metadata.ts`).

- [x] **S2.1 — Streng staffelinterne Laufzeit-Herleitung bei `runtime: 0`/`null` (`src/matching/series-episode-match.ts`).**
  - **Ausgangslage / Problem:** Bei laufenden Staffeln liefert Sonarr/TVDB für
    die neuesten Folgen oft `runtime: 0` (`null`), während frühere Episoden
    derselben Staffel bereits verifizierte Laufzeiten besitzen (z. B.
    _Maria Wern_ S10: E01=`87`, E02=`87`, E03=`0`/`null`, E04=`0`/`null`).
    Da `coordinateMatches` in `matchSonarrEpisodes` zwingend `hasValidRuntime`
    verlangt (und `episode.runtime === 0` bisher `0` an `verifiedDurationCheck`
    übergab!), fallen diese Folgen bei fremdsprachigem Episodentitel durch.
  - **Zielowner & Umsetzung:**
    - Exportierter reiner Helper `buildSeasonConsistentRuntimes(episodes, tolerancePercent)`
      in `src/matching/series-episode-match.ts` (wiederverwendet von `S3.1`
      und `S3.2` — einziger Owner!):
      - Arbeitet ausschließlich auf den bereits verifizierten, nicht-gesperrten
        Episoden (`episodes`, nicht rohes `show.episodes`), nur für reguläre
        Staffeln (`seasonNumber > 0`, niemals Specials `S00`).
      - Normalisiert `ownRuntime = ep.runtime !== null && Number.isFinite(ep.runtime) && ep.runtime > 0 ? ep.runtime : null`.
      - Berechnet je Staffel den Median der positiven Laufzeiten; liefert ihn
        **nur** zurück, wenn jede bekannte Laufzeit dieser Staffel über
        `verifiedDurationCheck(rt * 60, median * 60, 0, tolerancePercent).accepted`
        konsistent zum Median liegt (homogene Staffel, keine gemischten
        45-/90-Min-Staffeln!).
      - Niemals staffelübergreifend mitteln und niemals eine positive
        `ownRuntime` überschreiben.
    - In `matchSonarrEpisodes`:
      - Nutzt `ownRuntime` statt rohem `episode.runtime` (behebt auch
        `runtime: 0`-Bug an Z. 330).
      - Episoden mit `ownRuntime === null` in einer homogenen Staffel erhalten
        `inferredSeasonRuntime` für `coordinateMatches` und dessen
        `verifiedDurationCheck`; `recordDecision("runtime", ...)` spiegelt
        `effectiveRuntime` korrekt wider.
      - Reine exakte Titel-Matches (`matchedByTitle`) auf Episoden mit
        `ownRuntime === null` werden durch `inferredSeasonRuntime` **nicht**
        abgelehnt (schützt Überlängen-Staffelfinales mit exaktem Titel).
  - **Erhaltener Vertrag:** Explizite positive Episodenlaufzeiten bleiben
    unverändert maßgeblich (z. B. 44-Min-Episoden in Staffel 7–9 blockieren
    weiterhin 88-Min-Spielfilme); gemischte Staffeln und Staffeln ohne bekannte
    Laufzeit bleiben fail-closed; O(1)-Titelindexierung aus `29f52f1` bleibt
    unverändert.
  - **Binäre Abnahme:** Kausale Unit-Tests in `src/matching/sonarr-matcher.test.ts`
    für (a) homogene Staffel (`87, 87, null, 0`) → E03/E04 matchen 88 Min und
    lehnen 44 Min ab, (b) gemischte Staffel (`44, 88, null`) → keine Herleitung
    (fail-closed), (c) Staffel ohne eigene Laufzeit trotz bekannter Vorstaffel
    → keine staffelübergreifende Herleitung, (d) explizite 44-Min-Episode lehnt
    88-Min-Kandidaten weiter ab, (e) exakter Titel-Match bei `runtime: null`
    bleibt auch bei abweichender Länge erhalten.

- [x] **S2.2 — TMDB `de-DE`-Aliase (`alternative_titles`), direkte `tmdbId`-Nutzung, persistente Sprach-Provenienz & sprachbewusster `mergeSonarrShow`-Abgleich (`src/types/index.ts`, `src/metadata/tmdb/series.ts`, `src/metadata/series.ts`, `src/metadata/sonarr-metadata.ts`, `src/matching/series-episode-match.ts`, `test-matrix/domains/metadata-inventory.json`).**
  - **Ausgangslage / Problem:**
    1. `src/metadata/tmdb/series.ts` fragt `/tv/{tmdbId}` ohne
       `alternative_titles` ab (`aliases: []` fest kodiert) und nutzt eine
       bereits im `ArrSeries`-Snapshot vorhandene `tmdbId` nicht direkt.
    2. `resolveSeries()` in `src/metadata/series.ts` ruft
       `getBaseSeriesMetadata()` _vor_ dem Laden von `ArrSeries` auf, sodass
       `ArrSeries.tmdbId` noch nicht bekannt ist.
    3. `mergeSonarrShow` in `src/metadata/sonarr-metadata.ts` sperrt jede
       Episode über `blocked.add(key)`, wenn TMDB (`language=de-DE`) deutsche
       Episodentitel liefert und Sonarr den englischen TVDB-Titel führt —
       selbst bei exakt identischem `airDate` (`YYYY-MM-DD`).
    4. Da `TvdbEpisode` in Prisma keine Sprachspalte besitzt, ginge ein rein
       transientes `nameLanguage: "de"` beim Nachladen aus `TvdbSeries`
       (`readPersistentTvdbSeries` / `getBaseSeriesForRss`) verloren und würde
       die Episoden ab dem zweiten Aufruf erneut sperren!
  - **Zielowner & Umsetzung:**
    - `src/types/index.ts`: optionale Felder `alternateNames?: string[]` und
      `nameLanguage?: "de" | "default"` auf `TvdbEpisode` sowie optionales
      `episodeNameLanguage?: "de" | "default"` auf `TvdbData`.
    - `src/metadata/tmdb/series.ts`:
      - Erweitert `getShowInfoByTvdbId(tvdbId, budget, knownTmdbId?)`: nutzt bei
        positiver `knownTmdbId` direkt
        `/tv/${knownTmdbId}?append_to_response=translations,alternative_titles,external_ids`
        und verifiziert fail-closed `external_ids.tvdb_id === tvdbId`; bei HTTP
        404 oder abweichender/fehlender `external_ids.tvdb_id` wird sauber auf
        `/find/${tvdbId}?external_source=tvdb_id` zurückgefallen (Budget-Fehler
        werden weiterhin propagiert).
      - Extrahiert `alternative_titles.results` für `DE`, `AT`, `CH` in
        `aliases` (`language: "deu"`, dedupliziert, leer/identisch gefiltert),
        setzt `episodeNameLanguage: "de"` auf `TvdbData` und `nameLanguage: "de"`
        auf den per `?language=de-DE` geladenen Episoden.
    - `src/metadata/series.ts`:
      - Persistiert `episodeNameLanguage === "de"` verlustfrei ohne neue
        Migration in der bestehenden, bislang ungenutzten Spalte
        `TvdbSeries.slug` (`"tmdb:de"`, sonst `null`) und stellt beim Lesen in
        `readPersistentTvdbSeries()` (`slug === "tmdb:de"`) `episodeNameLanguage: "de"`
        sowie `nameLanguage: "de"` je Episode wieder her; exportiert
        `readPersistentTvdbSeries` für `explain-series.ts` (einziger Owner!).
      - In `resolveSeries()`: liest zunächst `supplemental` (bzw. den
        lesenden `ArrSeries`-Snapshot) mit sauber abgefangener `arrError`,
        ermittelt `knownTmdbId = input.tmdbId ?? supplemental?.series.tmdbId ?? null`,
        ruft `getBaseSeriesMetadata(tvdbId, budget, knownTmdbId)` auf und
        erhält bei `arrError` exakt den bisherigen `{ ...base, sonarrUnavailable: true }`-Fallback.
    - `src/metadata/sonarr-metadata.ts` (`mergeSonarrShow`):
      - **Behält `P19.1`-Konfliktsperre:** Bei abweichendem `airedDay` oder
        gleichsprachigem (`nameLanguage !== "de"`) Titelkonflikt wird die
        Koordinate unverändert gesperrt (`blocked.add(key)`).
      - **Sprachbewusste, immutable Zusammenführung:** Nur wenn
        `original.nameLanguage === "de"` (oder `base?.episodeNameLanguage === "de"`)
        und beide Seiten ein konkretes, **exakt identisches** `airedDay`
        (`YYYY-MM-DD`) tragen, wird der Episode-Eintrag **geklont** (niemals
        gecachte `TvdbData`-Objekte in place mutieren!) und um
        `alternateNames` (`episode.title`) sowie fehlende positive `runtime`
        (Sonarr-Laufzeit hat Vorrang) ergänzt, ohne `blocked.add(key)`.
    - `src/matching/series-episode-match.ts`: `buildEpisodeTitleIndexes`
      prüft `isPlaceholderEpisodeTitle` pro einzelnem Kandidatennamen über
      `[episode.name, ...(episode.alternateNames ?? [])]` und indexiert alle
      konkreten Namen in `byTitle`/`byTitleNum`.
    - `test-matrix/domains/metadata-inventory.json`: registriert die neuen
      Unit-Test-Specs (`src/metadata/tmdb/series.test.ts`,
      `src/metadata/sonarr-metadata.test.ts`) unter `metadata.unit`.
  - **Erhaltener Vertrag:** `src/metadata/**` importiert weiterhin niemals
    `src/inventory/**`; Bearer-Token-Grenze (`eyJ...`) in `tmdb/client.ts` und
    `series.ts` bleibt unverändert; `P19.1`-Sperre bleibt 100 % unverändert.
  - **Binäre Abnahme:** Kausale Tests in `src/metadata/tmdb/series.test.ts`,
    `src/metadata/sonarr-metadata.test.ts`, `src/matching/sonarr-matcher.test.ts`
    und `tests/integration/metadata-inventory-runtime.test.ts`:
    - TMDB-Serie (mit synthetischem `eyJ...`-Token) extrahiert `DE`/`AT`/`CH`-`alternative_titles`,
      nutzt direkte `knownTmdbId` mit `external_ids.tvdb_id`-Verifikation und
      fällt bei Mismatch/404 auf `/find` zurück;
    - Persistierter `TvdbSeries`-Roundtrip (`slug: "tmdb:de"`) + Reload +
      `mergeSonarrShow` führt TMDB-`de` (_Blutsbande_, `2026-09-25`) + Sonarr-`en`
      (_Blood-bound_, `2026-09-25`) ohne Mutieren des Cache-Objekts und ohne
      Blockade zusammen (beide Titel matchen in `matchSonarrEpisodes`), sperrt
      aber bei abweichendem `airedDay` oder gleichsprachigem Titelkonflikt
      weiterhin fail-closed.

---

## Phase 3 (`S3`): Ruleset-Laufzeitschutz, Match-Debugger- & Bestands-Parität

Primäre Owner: Säule 4 (`src/matching/rulesets.ts`,
`src/matching/series-rulesets.ts`, `src/matching/series-candidates.ts`,
`src/matching/tv-search-orchestrator.ts`, `src/matching/explain.ts`,
`src/matching/explain-series.ts`, `src/lib/ruleset-draft.ts`,
`src/orchestration/episode-availability.ts`, `src/orchestration/availability.ts`,
`src/app/logs/match-debugger.tsx`, `src/app/rulesets/ruleset-editor-dialog.tsx`,
`src/app/shows/wanted-series-table.tsx`).

- [x] **S3.1 — Prozessweiter Ruleset-Cache, Stage-3-Laufzeitschutz, sichere Draft-Presets & Match-Debugger-Parität (`src/matching/rulesets.ts`, `src/matching/series-rulesets.ts`, `src/matching/series-candidates.ts`, `src/matching/tv-search-orchestrator.ts`, `src/matching/explain.ts`, `src/matching/explain-series.ts`, `src/lib/ruleset-draft.ts`, `src/lib/ruleset-draft.test.ts`, `src/app/logs/match-debugger.tsx`, `src/app/rulesets/ruleset-editor-dialog.tsx`).**
  - **Abhängigkeit:** `S1.2`, `S2.1`, `S2.2`.
  - **Ausgangslage / Problem:**
    1. Der Ruleset-Cache in `src/matching/rulesets.ts` ist modul-lokal (nicht
       auf `globalThis`), sodass `POST`/`DELETE /api/rulesets` andere Next.js-Server-Chunks
       (`/api/newznab`, `/api/inventory`, `/api/diagnostics/match-explain`) bis
       zu 1 Stunde veraltet lässt!
    2. In Stage 3 (`series-rulesets.ts`) prüft `matchItemAgainstRuleset` keine
       Laufzeit: ein manuelles `SeasonAndEpisodeNumber`-Ruleset für
       `"Maria Wern, Kripo Gotland"` würde in Stage 2 abgelehnte 88-Min-Filme
       fälschlich auf 44-Min-Episoden (Staffel 7–9) mappen!
    3. `explainMatch` (`src/matching/explain.ts`) ignoriert `TvdbSeries` +
       `shows.json`, lädt weder `ensureRulesetsLoaded()` noch
       `verifiedRuleTopics(show)`, schneidet `searchTerms` bei `.slice(0, 3)`
       ab, nutzt `minimumSeconds = 0`, überspringt Stage 3, hydriert keine
       `resolvedUrl` und gibt nur eine pauschale Ablehnungsmeldung aus.
    4. `RulesetEditorDialog` öffnet Drafts ohne erkannte S/E-Standardmuster
       (wobei `ruleset-draft.test.ts` rohe `seasonRegex`/`episodeRegex`-URL-Parameter
       aus Sicherheitsgründen explizit verbietet).
  - **Zielowner & Umsetzung:**
    - `src/matching/rulesets.ts`: verlagert den In-Memory-Cache-Zustand auf
      `globalThis[Symbol.for("pingufunk.rulesets-state.v1")]` (analog
      `enrichment-store.ts` und `enrichment-worker.ts`) und bindet ihn an
      `loadedDatabaseUrl = process.env.DATABASE_URL ?? null` (setzt
      `generatedRulesetsByTopic`/`isRulesetsLoaded()` bei Datenbankwechsel in
      disposable Tests automatisch zurück, wird aber **nicht** über
      `clearMetadataCaches()` gelöscht, damit `POST`/`DELETE /api/rulesets`
      sofort in allen Server-Chunks wirksam bleibt).
    - `src/matching/series-rulesets.ts`:
      - Stage 3 prüft bei jedem Ruleset-Treffer auf einer Episode mit
        effektiver positiver Laufzeit (eigene positive `episode.runtime` oder
        bei Koordinaten-Rulesets die `S2.1`-`buildSeasonConsistentRuntimes`-Laufzeit)
        ebenfalls `verifiedDurationCheck(item.duration, effectiveRuntime * 60, minDuration, tolerance)`
        und lehnt Laufzeitkonflikte fail-closed ab (verhindert Umgehung von
        Stage 2!).
    - `src/matching/series-candidates.ts` & `src/matching/tv-search-orchestrator.ts`:
      - `matchesUnknownTvCandidate` akzeptiert optional `ruleTopics: readonly string[] = []`,
        damit explizit verifizierte Regel-Topics konsistent mit Stage 2 wirken.
    - Neues Modul `src/matching/explain-series.ts` (analog `explain-movie.ts`,
      hält `explain.ts` ≤ 450 LOC):
      - Lädt rein lesend (0 externe HTTP-Calls, 0 DB-Writes) `ArrSeries` +
        `readPersistentTvdbSeries` + `readBundledLocalShow` über `mergeSonarrShow`
        (behält bei fehlendem `ArrSeries` und vorhandenem `TvdbSeries`/`shows.json`
        `source: "metadata_cache"` inkl. `sonarrVerifiedCoordinates`), ruft
        `ensureRulesetsLoaded()` auf, priorisiert `verifiedRuleTopics(show)`
        vor Aliases (Limit 6 statt 3), hydriert Katalog-Kandidaten konsistent
        über `applyStoredFacts` (inkl. `resolvedUrl`), nutzt `minDurationSeconds`
        und wertet Stage 1/2 **und** lesende Stage-3-Rulesets (ohne
        Auto-Generierungs-Writes) aus.
      - Liefert präzise Ablehnungsgründe:
        - `Thema „<topic>“ nicht der Serie zugeordnet`
        - `Laufzeit außerhalb Toleranz (<ist> Min vs. <soll> Min)`
        - `Episode ohne Laufzeitangabe in Sonarr/TVDB (kein sicherer Koordinaten-Match)`
        - `Passt zu SxxEyy, nicht zur abgefragten Episode`
    - `src/lib/ruleset-draft.ts`, `src/app/logs/match-debugger.tsx`,
      `src/app/rulesets/ruleset-editor-dialog.tsx` (≤ 450 LOC):
      - Erweitert `RulesetDraft` um einen geschlossenen Allowlist-Preset-Schlüssel
        `sePreset?: "paren_slash" | "compact" | "staffel_folge"` (aus dem
        Katalogtitel abgeleitet), den `parseRulesetDraftParams` auf feste,
        ReDoS-geprüfte Konstanten (`(?<=S)(\d{1,4})(?=/E)` / `(?<=E)(\d{1,4})(?=\))`
        usw.) abbildet; rohe `seasonRegex`/`episodeRegex`-Query-Parameter bleiben
        unverändert verboten und ignoriert (`ruleset-draft.test.ts` angepasst &
        erweitert).
  - **Binäre Abnahme:** Kausale Tests in `src/matching/sonarr-matcher.test.ts`,
    `src/matching/tv-search-orchestrator.test.ts`, `src/lib/ruleset-draft.test.ts`
    und `tests/integration/metadata-inventory-runtime.test.ts`:
    - Manuelles `SeasonAndEpisodeNumber`-Ruleset für `"Maria Wern, Kripo Gotland"`
      matcht S10E01–S10E04 (87–88 Min, inkl. E03/E04 via `S2.1`), lehnt aber
      S08E01 (44 Min vs. 88 Min) sowie 44-Min-Clip auf S10E03 in Stage 2 **und**
      Stage 3 ab;
    - `explainMatch` meldet vor Ruleset-Anlage präzise
      `Thema „Maria Wern, Kripo Gotland“ nicht der Serie zugeordnet` und nach
      Ruleset-Anlage sofort (ohne Neustart) alle 4 gematchten S10-Folgen;
    - `ruleset-draft.test.ts` bestätigt Allowlist-`sePreset`-Auflösung bei
      weiterhin ignorierten rohen Regex-Query-Parametern.

- [x] **S3.2 — Bestandsansicht (`/api/inventory` & `/shows`) mit realem Matching-Status harmonisieren (`src/orchestration/episode-availability.ts`, `src/orchestration/availability.ts`, `src/app/shows/wanted-series-table.tsx`).**
  - **Abhängigkeit:** `S2.1`, `S3.1`.
  - **Ausgangslage / Problem:**
    1. `/api/inventory` und `/shows` zeigen Serien/Episoden grün als `available`
       (z. B. _Maria Wern_ `S10E01–S10E04`), obwohl die echte Newznab-Suche sie
       wegen Topic-Abweichung oder fehlender Laufzeit ablehnt; zudem sucht
       `availability.ts` nur mit `terms.slice(0, 2)` ohne `verifiedRuleTopics`
       und ohne `TvdbSeries`/`shows.json`-Aliase.
    2. `listWantedArrEpisodes()` liefert nur fehlende Episoden (`hasFile: false`),
       sodass `S2.1` Intra-Staffel-Laufzeiten aus bereits heruntergeladenen
       Geschwister-Episoden (`hasFile: true`) in der Bestandsansicht sonst
       fehlen würden.
    3. `summary.expiringSoonCount` und Serien-`earliestAvailableUntil` zählen
       bisher alle Roh-Kandidaten unabhängig davon, ob sie matchbar sind.
  - **Zielowner & Umsetzung:**
    - `src/inventory/store.ts` bleibt unverändert (bereits 476 LOC; erhält
      Mock-Kompatibilität in `src/server/enrichment-worker.test.ts`).
    - `src/orchestration/availability.ts` (bleibt ≤ 450 LOC) +
      `src/orchestration/episode-availability.ts` (enthält gebündelte
      Read-Helper + neue Match- und Status-Logik):
      - Zwei gebündelte, `try/catch`-geschützte Read-Helper in
        `episode-availability.ts` (0 N+1-Queries, fail-safe bei gemocktem
        `prisma` in `enrichment-worker.test.ts`): (a) ein einzelner
        `prisma.arrEpisode.findMany` für die Staffel-Laufzeiten (inkl.
        `hasFile: true`-Geschwisterepisoden) aller gewünschten `tvdbIds`, und
        (b) ein einzelner `prisma.tvdbSeries.findMany` (`select: { id, name, germanName, aliases }`,
        ohne Episoden-Join) plus lokale `shows.json`-Aliase.
      - Lädt `ensureRulesetsLoaded()` einmalig, ergänzt pro Serie priorisiert
        `verifiedRuleTopics` + lokale `shows.json`/`TvdbSeries`-Aliase (Cap 6
        statt 2, 0 externe API-Calls).
      - Übergibt `runtimeMinutes` an `WantedEpisodeInput` und berechnet die
        staffel-konsistenten Laufzeiten über das geteilte `buildSeasonConsistentRuntimes`
        aus `S2.1` (als optionaler 5. Parameter von
        `computeSeriesEpisodeAvailability`, sodass bestehende 4-Arg-Testaufrufe
        abwärtskompatibel bleiben).
      - Bewertet Serien-Kandidaten gegen das reale Topic-Ownership-Gate (exakt
        - `verifiedRuleTopics` + verifizierte ARTE-Shared-Topic-Evidenz) und das
          Laufzeit-Gate:
        * Neuer Status `"match_blocked"` (neben `"available"`, `"ad_or_ov_only"`,
          `"not_found"`) + optionales `blockReason?: "topic_mismatch" | "runtime_mismatch" | "runtime_missing"`.
        * Serien-Status, Serien-`sources` und Serien-`earliestAvailableUntil`
          leiten sich strikt aus **matchbaren** Kandidaten/Episoden ab; bei
          `status === "match_blocked"` bleibt `earliestAvailableUntil: null`.
        * `summary.expiringSoonCount` zählt nur `available | ad_or_ov_only`;
          `availability=available` liefert nur matchbare Einträge (verhindert
          auch falsche Ablauf-Benachrichtigungen im `enrichment-worker.ts`),
          `availability=not_found` nur `not_found`, `availability=all` zeigt
          `match_blocked` transparent an.
    - `src/app/shows/wanted-series-table.tsx` (`src/app/shows/page.tsx` bleibt
      unverändert ≤ 473 LOC):
      - Rendert `match_blocked` auf Serien- und Episodenebene klar unterscheidbar
        als Warn-/Outline-Badge (`Katalog: Thema nicht zugeordnet` /
        `Katalog: Laufzeit abweichend` / `Katalog: Laufzeit fehlt`) statt
        grünem Verfügbar-Badge, mit direktem Klick auf „Match prüfen“.
  - **Desktop-UI-Verifikation (`pingufunk-visual-qa`):**
    - Lokales Dev-/Test-Bundle mit synthetischem Bestand prüfen: `/shows`
      (aufgeklappte Serien-Tabelle mit `available` vs. `match_blocked`),
      `/logs?tab=match` (ursachenspezifische Ablehnung + Mausklick auf
      „Ruleset-Entwurf erstellen“ → `/rulesets` mit vorausgefülltem S/E-Preset),
      Console 0 Fehler, Screenshots visuell geprüft und anschließend alle
      temporären Prüfartefakte entfernt.
  - **Binäre Abnahme:** Kausale Integrationstests in
    `tests/integration/metadata-inventory-runtime.test.ts` (abweichendes Topic
    → `match_blocked` + `topic_mismatch` + `earliestAvailableUntil: null` +
    nicht in `expiringSoonCount`; nach Ruleset-Anlage → `available`; 44-vs.-88-Min
    → `match_blocked` + `runtime_mismatch`; E01/E02 `hasFile: true` mit 87 Min
    - E03 `hasFile: false` mit `runtime: null` → `available`) + desktop-only
      UI-Verifikation ohne Konsolenfehler.

---

## Phase 4 (`S4`): Dokumentation, Abschluss-Gates, Veröffentlichung & Live-Abnahme

Primärer Owner: Gesamtprojekt (`docs/`, `AGENTS.md`, Forgejo CI, GitHub/GHCR,
Homelab `media`-Stack, Myoxus).

- [x] **S4.1 — Kerndokumentation, zyklisches Code-Review bis 0 Findings, vollständige lokale Gates, Push & Forgejo-CI-/GitHub-/GHCR-Verifikation.**
  - **Abhängigkeit:** `S1.1`, `S1.2`, `S2.1`, `S2.2`, `S3.1`, `S3.2`.
  - **Umsetzung & Nachweise:**
    1. Kerndokumentation aktualisieren: `docs/providers.md` (ARD-Live-Rendition-Auflösung,
       explizite `unavailable`-Semantik, Cache-Hydration & Selbstheilung),
       `docs/architecture.md` (Intra-Staffel-Laufzeit-Herleitung,
       sprachbewusstes `mergeSonarrShow` inkl. `TvdbSeries.slug`-Provenienz,
       Stage-3-Laufzeitschutz, prozessweiter Ruleset-Cache,
       Match-Debugger-/Bestands-Parität) und `AGENTS.md` (Verweis auf diesen
       Vertrag). Hinweis: bereits vor `S2.2` gecachte `TvdbSeries`-Zeilen
       erhalten `alternative_titles`/`slug: "tmdb:de"` nach TTL-Ablauf oder
       Metadaten-Cache-Reset.
    2. Zyklisches unabhängiges Code- & Inline-Doc-Review (`pingufunk-inline-doc`,
       Dateigrößen ≤ 450 LOC, `verify-architecture-boundaries.mjs`, Knip 6) bis
       **0 Findings**.
    3. Vollständige lokale Gates: `yarn format`, `./scripts/pf check`,
       `./scripts/pf test --tier fast --tier contract --strict`,
       `./scripts/pf build`; alle temporären `output/`- und UI-QA-Artefakte
       restlos entfernen.
    4. Push auf `origin/main`; Forgejo CI vollständig bis grün prüfen
       (`scope`, `checks`, `postgresql-integration` sofern getriggert,
       `container-build`, `release` inkl. GitHub-Export & GHCR-Publish).
  - **Stop-Gate vor `S4.2`:** Homelab-Rollout startet erst nach grünem
    Forgejo-CI-Run inkl. verifiziertem GHCR-Image-Digest.

- [x] **S4.2 — Gezielter Homelab-Rollout, rein lesender Live-Postflight & OKF-validierte Myoxus-Dokumentation.**
  - **Abhängigkeit:** `S4.1` (grüne CI & veröffentlichter GHCR-Digest;
    expliziter Rollout-Auftrag vom 2026-12-26).
  - **Umsetzung & Nachweise:**
    1. Gezieltes Homelab-GitOps-Deployment (`swarm-gitops.py deploy --stack media --targeted`
       auf `mgmt-ai`), Verifikation `targeted-runtime-verified` & `converged: true`.
    2. **Live-Postflight (rein lesend, 0 Live-Grabs/Downloads):**
       - _Die leisen und die großen Töne_ (`t=movie&tmdbid=1000866`):
         Selbstheilung der alten `generic`-Zeile auf `ard`/`de`, frische
         `2026/11/25`-Live-URL, emittierter Release enthält `.GERMAN.1080p.`
         und `availableUntil: 2027-02-07`; Folgesuche bedient warm aus Cache.
       - _Maria Wern_ (`tvdbId=83172`): `/api/inventory` & `match-explain`
         melden ehrlich `match_blocked` (`topic_mismatch`, `"Maria Wern, Kripo Gotland"`)
         statt falscher Grün-Verfügbarkeit; TV-RSS (`cat=5000`), _Tatort_,
         Sonarr/Radarr/Prowlarr Health (`[]`) ohne Regression.
    3. Myoxus-Dokumentation (`Medien · Sonarr, Radarr und Pingufunk` in place
       aktualisiert + `Tagesjournal · 26.12.2026` angelegt/ergänzt) mit
       `doc_metadata_validate` (`valid: true`) und OKF-Markdown-Readback
       verifiziert.

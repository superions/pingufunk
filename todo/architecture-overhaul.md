# Pingufunk: Architektur-Umbau & KISS-Neuausrichtung (Phasen-TODOs)

Stand: 2026-12-05. Grundlage sind die vollständige Auswertung der bisherigen
Betriebs- und Entwicklungsverläufe, die Codebasis-Prüfung ab `57e583c` sowie die
Nutzerentscheidungen zur radikalen KISS-Vereinfachung, zur **4-Säulen-Trennung**,
zu **5 isolierten Sendermodulen** und zum **lokalen Mediathek-Katalog**.

Diese Datei ist der **neue aktive ausführbare Arbeitsvertrag** für den
Architektur-Umbau von Pingufunk. Das historische Vorgängerdokument
`todo/proxy-retirement.md` wird in **Phase 0B (`A0.6`)**
sauber abgelöst, sodass dauerhaft genau ein aktiver TODO-Vertrag unter `todo/`
existiert.

---

## Zielbild: 4 strikt getrennte Säulen

1. **Säule 1 — Metadaten-Schicht (`src/metadata/`):** Quellenunabhängige
   Fassade über TVDB, TMDB (inkl. persistentem DB-Cache), `shows.json` und
   Arr-Metadaten (kanonische Titel, Aliases, Episoden, Laufzeiten, Jahre).
   Bedient **alle** Downloadquellen identisch — ARD, ARTE, ZDF, SRF **und**
   YouTube greifen auf exakt dieselbe Metadaten-Schicht zu.
2. **Säule 2 — Bestands- / Wanted-Snapshot (`src/inventory/`):** Persistenter
   **Read-Only-Snapshot** des überwachten Bestands aus Sonarr und Radarr
   (`ArrSeries`, `ArrEpisode`, `ArrMovie`, periodischer Sync alle ~10–15 Min).
   **Sonarr und Radarr bleiben alleinige *Source of Truth* für Besitz und
   Überwachung.** Pingufunk führt keinen eigenen Import-/Besitzstatus; die
   Verfügbarkeit pro Quelle (*vorhanden in ARD/ARTE/ZDF/SRF/YouTube / nicht
   gefunden*) wird sauber aus `ArrInventory` × `CatalogueStore` ×
   `SourceEnrichment` abgeleitet.
3. **Säule 3 — Quellen-Katalog, Sendermodule & Enrichment (`src/catalogue/` + `src/sources/*`):**
   - **Lokaler Mediathek-Katalog** (`Filmliste-akt.xz` + stündliches
     `Filmliste-diff.xz` im backend-nativen `CatalogueStore`) für Suche & RSS
     in Millisekunden ohne Live-Abhängigkeit von `mediathekviewweb.de`.
   - **5 isolierte Sendermodule** (`ard/`, `arte/`, `srf/`, `youtube/`,
     `generic/`) hinter gemeinsamer Fehler-Firewall.
   - **Persistentes `SourceEnrichment`** (Sprache, Auflösung, AD/OV/Klare
     Sprache, Ablaufdatum) + **Demand-Driven Enrichment-Worker**, der lokal
     `ArrInventory` × `CatalogueStore` (+ SRF/YouTube) abgleicht und gezielt nur
     relevante Treffer vorwärmt.
4. **Säule 4 — Protokoll, Matching & Transport (`src/matching/`, `newznab`, `sab`, `src/transports/*`):**
   Eine lineare, sender-agnostische Matching-Pipeline, vollständige und
   performante Newznab-/RSS- & SABnzbd-Adapter (inkl. vollständiger
   Newznab-Kategorie- und ISO-639-/Arr-Sprachen-Taxonomie), Live-Diagnose-
   Ringpuffer (`/logs`), ein flaches `JobSpec` statt `MediaExpectations v1–v7`
   und 3 Protokoll-Worker (`mp4`, `hls`, `youtube`).

---

## Gemeinsame Leitlinien, Nutzerentscheidungen und Abnahmepolitik

- **KISS und klare Verantwortlichkeiten (Nutzerentscheidung):** Pingufunk ist
  ausschließlich für **Suche, Metadaten-/Quellen-Anreicherung und Download**
  verantwortlich. Sonarr, Radarr und Prowlarr besitzen die Filter- und
  Import-Hoheit. Keine versteckten Filter im Code: jeder optionale
  Pingufunk-Filter muss sichtbar in der GUI steuerbar sein. Keine
  Post-Download-Medienprüfung (`file_changed` / Laufzeit-/Auflösungs-Gates);
  nur das verlustfreie Umschreiben bestätigter deutscher Audiotags
  (`stream-copy`) bleibt erhalten.
- **Bestätigte Nutzer-Vorentscheidungen (2026-12-05):**
  - `A0.1`: Forgejo `origin/main` und lokales `main` per Fast-Forward auf
    `57e583c` bringen; GitHub bleibt reiner Export ohne Dependabot-Merges.
  - `A0.6`: Historische Oktober-Einzelabnahmen `P06.4` & `P17.6` aus
    `todo/proxy-retirement.md` als erledigt/obsolet schließen (`P18.1` → `A5.4`,
    `P11.9` → `docs/database.md`).
  - `A4.1`: Lokaler Filmlisten-Import filtert Kurz-Clips unter Standard `120 s`
    (konfigurierbar).
  - `A5.2`: Manuelle SHA-256-Laufzeit-Ausnahmefreigabe (`tv-source-review` /
    `v4`) vollständig entfernen.
  - `A5.5`–`A5.8`: Newznab-/RSS- und SABnzbd-/NZB-Adapter vollständig und
    performant nach Spezifikation umsetzen — inkl. vollständiger standardisierter
    Newznab-Kategorieliste, vollständiger ISO-639-/Arr-Sprachenliste,
    vollständiger `<caps>`-/`<newznab:attr>`-Felder und vollständiger
    SAB-Queue-/Status-/Multipart-Steuerung (unabhängig davon, welche Kategorien
    oder Sprachen bereits aktiv durch Downloadquellen befüllt werden).
- **Mut zum sauberen Umbau statt Altlasten-Pflege:** Kein Festhalten an
  historisch gewachsenen Workarounds, 7-fach verschachtelten Schemata,
  parallelen Matching-Pfaden oder einer dritten Provider-Schicht (die veraltete
  `src/providers/`-Registry wird vollständig aufgelöst). Gleichzeitig bleiben
  **öffentliche Außenverträge** stabil: Newznab-Endpunkte/Kategorien/GUIDs,
  SABnzbd-API, Download-Ordnerpfade, laufende/historische DB-Aufträge und
  gespeicherte Nutzer-Einstellungen.
- **Dual-Backend-Vertrag (SQLite & PostgreSQL gleichwertig):** Keine stille
  Umschaltung zwischen Backends. Shared-Modelle erhalten append-only Migrationen
  in beiden Ketten (`prisma/migrations/` für PostgreSQL,
  `prisma/legacy/sqlite/migrations/` für SQLite) und geprüfte DMMF-/Schema-
  Parität. Rekonstruierbare Caches/Snapshots (`TmdbMovie`, `ArrSeries`/
  `ArrEpisode`/`ArrMovie`, `SourceEnrichment`, `CatalogueItem`/
  `CatalogueSyncState` bzw. `catalogue.sqlite`) sind **kein** verpflichtender
  Bestandteil der operativen SQLite→PG-Datenübernahme — sie bauen sich nach
  Wechsel oder Neustart sauber neu auf.
- **Secrets und Fehlerbilder:** API-Keys, Tokens, URLs mit Zugangsdaten und
  `DATABASE_URL` werden weder in Logs, Diagnosen, Fehlermeldungen noch in Git
  ausgegeben. Ein einzelner fehlerhafter Provider-/Katalog-/Arr-Eintrag darf
  niemals eine gesamte Suche oder ein Inventar mit `HTTP 503` sprengen.
- **Test- & Verifikationspolitik:** Wenige, kausale Ende-zu-Ende-Vertragstests
  über reale Schichtgrenzen gegen disposable SQLite und PostgreSQL 18; keine
  gegenseitig weggemockten Übergänge und keine Trivialtest-Matrizen. Gates aus
  `package.json` und `.forgejo/workflows/ci.yml`: `npm run lint`,
  `npm run format:check`, `npm run typecheck`, `npm test`, `npm run test:pg`,
  `npm run build` sowie Desktop-only UI-Prüfung (`pingufunk-visual-qa`). Keine
  lokalen Container auf dem Mac; Container-Gates laufen auf dem Forgejo-Runner.
- **Git-, Betriebs- und Freigabegrenzen:** Primäre Quelle ist Forgejo
  (`origin`, `git@git.blume29.de:daniel/pingufunk.git`); GitHub (`github`,
  `superions/pingufunk`) ist reiner Fast-Forward-Export via Forgejo-CI. Arbeit
  auf fokussierten `codex/<topic>`-Branches. Keine Produktions-Rollouts,
  Live-Grabs, Dienst-Neustarts, Remote-Branch-Löschungen oder DB-Cutover ohne
  eigene ausdrückliche Nutzerfreigabe.
- **Umsetzungsregel:** Beginn beim ersten offenen Punkt der gewählten Phase;
  Abhängigkeiten vor jedem Punkt prüfen. Ein Punkt gilt erst als `[x]`, wenn
  Producer und Consumer gemeinsam umgestellt sind, ein Owner-Review ohne offene
  Findings erfolgt ist und die binäre Abnahme grün ist.

### Phasen-Übersicht und Abhängigkeiten

1. **Phase 0A** (`A0.1`–`A0.3`): Git-Spiegelung entsperren & akute Zeitbomben sofort entschärfen.
2. **Phase 0B** (`A0.4`–`A0.7`): Gründliche Aufräumarbeiten (Git/Worktrees, `MediaValidation`-Reste, Docs/Alt-TODO/`.github`, Test-/Skript-Ordnung). *Benötigt `A0.1`.*
3. **Phase 1** (`A1.1`–`A1.2`): Auto-redaktierendes Logging, Arr-Request-Diagnose in `/logs` und HTTP-200/503-Vertrag. *Benötigt Phase 0A.*
4. **Phase 2 — Säule 1 & 2** (`A2.1`–`A2.2`): Quellenunabhängige Metadaten-Schicht (`src/metadata/`) & persistenter Read-Only-Snapshot des Sonarr-/Radarr-Bestands (`src/inventory/`). *Benötigt Phase 0B + Phase 1.*
5. **Phase 3 — Säule 3a** (`A3.1`–`A3.3`): 5 isolierte Sendermodule (`src/sources/*`) hinter Fehler-Firewall & persistenter `SourceEnrichment`-Speicher (Ablösung von `source-audio.ts`, `source-media-facts.ts` und alter `src/providers/`-Registry). *Benötigt Phase 2.*
6. **Phase 4 — Säule 3b** (`A4.1`–`A4.4`): Lokaler Mediathek-Katalog (`Filmliste-akt.xz` / `Filmliste-diff.xz` im `CatalogueStore`), Such-/RSS-Umstellung, Demand-Driven Enrichment-Worker (`ArrInventory` × `CatalogueStore`) & abgeleitete Bestands-Verfügbarkeitsansicht. *Benötigt Phase 3.*
7. **Phase 5 — Säule 4** (`A5.1`–`A5.3`, `A5.5`–`A5.8`, abschließend `A5.4`): Eine lineare Matching-Pipeline (inkl. Löschung von `tv-search-delivery.ts`), flaches `JobSpec` (inkl. Löschung von `tv-source-review` / `MediaExpectations v1–v7`), Transport-Umzug nach `src/transports/` + Monolithen-Split, kanonische Newznab-Kategorie- & ISO-639-Sprachen-Taxonomie (`A5.5`), vollständiges Newznab-/RSS-Protokoll (`A5.6`), SABnzbd-Queue-Steuerung/Live-Abbruch/Status (`A5.7`), SABnzbd-Ingress/Multipart/NZB-1.1 (`A5.8`) sowie Abschluss-QA & README DE/EN (`A5.4`). *Benötigt Phase 4 (`A5.5`→`A5.6` und `A5.7` sind auf Basis von `A5.1`–`A5.3` parallel startbar; `A5.8` benötigt `A5.6` + `A5.7`; `A5.4` läuft abschließend nach `A5.5`–`A5.8`).*
8. **Phase 6** (`A6.1`): Separater, ausdrücklich freizugebender Homelab-/Betriebs-Abschluss.

---

## Phase 0A — Git-Basis entsperren & akute Zeitbomben sofort entschärfen

Ziel: Die blockierte Forgejo→GitHub-CI-Exportstrecke wieder funktionsfähig machen
und alle akut im Produktivcode liegenden Ausfallrisiken (503-Kaskaden,
`UNKNOWN`-Ablehnungen, Progress-Abbrüche, AD-Default) sofort beheben.

- [ ] **A0.1 — Forgejo↔GitHub-Divergenz (`57e583c`) auflösen und Spiegelungs-Disziplin sichern.**
      Voraussetzung: keine. Owner: Git-Remotes `origin` (`git.blume29.de:daniel/pingufunk`)
      und `github` (`superions/pingufunk`), `.forgejo/workflows/ci.yml`,
      `scripts/ci-public-git-push.sh`, `docs/ci-release.md`.
      **Zwischenstand (2026-12-05):** Fast-Forward von `origin/main` und lokalem
      `main` auf `57e583c` (Dependabot PR #32, `next` `16.4.3 → 16.4.5`) ist
      ausgeführt (`origin/main` = `github/main` = `main`, Abweichung `0 0`).
      Dependabot-Sicherheitsupdates auf GitHub (`superions/pingufunk`) sind
      deaktiviert (`status: disabled`, 0 offene PRs) und `docs/ci-release.md`
      hält fest, dass Dependency-Updates ausschließlich über Forgejo laufen.
      **Offener Blocker auf `main`:** Forgejo-CI-Lauf `#43` (`run_id: 33751`)
      für `57e583c` hat `postgresql-integration` bestanden, aber `checks` und
      `container` sind fehlgeschlagen, weshalb `export-public-source` und
      `publish-ghcr` übersprungen wurden (erst nach `main`-Merge/Fix abhakbar).
      **Restaufgaben bis Abnahme:**
      1. [x] Dependabot-PRs / direktes Mergen auf dem GitHub-Mirror `superions/pingufunk`
         deaktivieren, sodass GitHub ausschließlich schreibgeschützter Export ist.
      2. [ ] Prüfen, dass der Forgejo-CI-Lauf auf `main` inkl. `export-public-source`
         und `publish-ghcr` grün durchläuft.
      3. [x] In `docs/ci-release.md` festhalten, dass Dependency-Updates ausschließlich
         über Forgejo laufen.
      **Abnahme:** `git rev-list --left-right --count origin/main...github/main`
      liefert `0 0`, Dependabot-Merges auf GitHub sind deaktiviert, und der
      Forgejo-CI-Lauf auf `main` schließt `export-public-source` + `publish-ghcr`
      erfolgreich ab.

- [x] **A0.2 — Alle Arr-Produktversionschecks entfernen & Per-Row-Isolation in Sonarr-/Radarr-Parsern herstellen.**
      Voraussetzung: `A0.1` für Merge/Export (Entwicklung auf Topic-Branch
      sofort startbar). Owner: `src/services/arr-import-diagnostics.ts`,
      `src/services/sonarr-metadata.ts`, `src/services/sonarr-provider.ts`,
      `src/services/radarr-provider.ts`, `src/lib/job-diagnostics.ts`,
      `src/components/job-diagnosis.tsx`, `docs/sonarr-metadata-contract.md`
      (bzw. konsolidierte `docs/providers.md` nach `A0.6`).
      **Befunde:** `arr-import-diagnostics.ts` lehnt Radarr v7 bereits heute mit
      `unsupported_version` ab (`^6\.`); `sonarr-metadata.ts` + `sonarr-provider.ts`
      blockieren Sonarr ab v5 (`^[34]\.`). Außerdem sprengt 1 einziger unerwarteter
      Film (`year: 0`, leeres `originalTitle`, >2.000 Filme) das komplette
      Radarr-Inventar und 1 Special (`S00E00`) oder leerer Episodentitel eine
      komplette Sonarr-Serie mit `HTTP 503`.
      **Umsetzung:**
      1. Produkt-Versionsprüfung (`parseSonarrVersion`, `system/status`-Versionsregex
         in `arr-import-diagnostics.ts`) vollständig entfernen; ausschließlich
         benötigte API-v3-Payloads validieren.
      2. In `radarr-provider.ts`: starres `.max(2000)`-Limit entfernen (Größenlimit
         `inventoryMaxMiB` schützt bereits die Antwortgröße), `year` für TBD-Filme
         (`0`/null) sauber als `productionYear: null` akzeptieren, und in
         `getRadarrMonitoredMovies` ungültige Einzelzeilen isoliert überspringen
         statt das gesamte Inventar abzubrechen.
      3. In `sonarr-metadata.ts`: `episodeNumber` ab `0` (Specials `S00E00`) und
         leere/optionale Episodentitel akzeptieren; in `parseSonarrSeries` /
         `parseSonarrEpisodes` defekte Einzeldatensätze überspringen statt die
         gesamte Liste mit `SonarrMetadataError` abzubrechen.
      4. `unsupported_version` aus `job-diagnostics.ts` / `job-diagnosis.tsx`
         bereinigen, sobald kein Producer es mehr erzeugt.
      **Abnahme:** Kausale Tests weisen nach: (a) Radarr v7+ und Sonarr v5+
      inkl. Suffix-Versionen funktionieren in Suche/RSS und Import-Diagnose;
      (b) ein Radarr-Inventar mit TBD-Film (`year: 0`) und defektem Datensatz
      liefert alle übrigen gültigen Filme aus; (c) eine Sonarr-Serie mit `S00E00`
      und leerem Episodentitel liefert valide Episoden normal zurück.
      `npm run typecheck && npm run lint && npm test` grün.

- [x] **A0.3 — Akute Laufzeit-Zeitbomben sofort entschärfen (Auflösung, Defaults, Progress-Grenze, optional Zwischen-Schutzplanke).**
      Voraussetzung: `A0.1` für Merge/Export (parallel zu `A0.2` auf Topic-Branch
      sofort startbar). Owner: `src/services/rendition-quality.ts`,
      `src/lib/language-policy.ts`, `src/services/mediathek.ts`,
      `src/providers/mediathek/search.ts`, `src/lib/cache.ts`,
      `src/app/api/cache/route.ts`, `src/server/download-manager.ts`,
      `src/server/download-transfer.ts`, `src/server/ytdlp.ts`, optional
      `src/services/source-audio.ts`, `src/services/arte-hls.ts`.
      *Hinweis zur Obsoleszenz:* Die tiefe Neuordnung von `source-audio.ts` und
      `arte-hls.ts` folgt in Phase 3 (`A3.1`–`A3.3`). Dauerhafte Fixes (1–3)
      bleiben erhalten; optionale Schutzplanken (4–5) sind nur nötig, falls
      Phase 0A vor Phase 3 produktiv ausgerollt wird.
      **Umsetzung — dauerhafte Fixes:**
      1. **Auflösungs-Buckets (`rendition-quality.ts`):** Exakte Höhen-Whitelist
         `[480, 576, 720, 1080, 2160]` durch Standard-Breiten-/Höhen-Buckets
         ersetzen (`width >= 3800 || height >= 2000 → 2160p`,
         `width >= 1900 || height >= 1000 → 1080p`,
         `width >= 1200 || height >= 680 → 720p`,
         `width >= 900 || height >= 520 → 576p`,
         `width >= 640 || height >= 400 → 480p`), damit Cinemascope-Filme
         (`1920×800`, `1280×536`), 4:3-HD (`1440×1080`) und `960×540` nicht
         länger als `UNKNOWN` abgelehnt werden.
      2. **Sichere Defaults & tote Such-Reste:** In `language-policy.ts`
         `includeAudioDescription: false` und `includeSignLanguage: false` als
         Produkt-Default setzen (bestehende DB-Policies bleiben unberührt); tote
         `progressiveOnly`-SRF-Sperre in `mediathek.ts` /
         `providers/mediathek/search.ts` sowie den toten 0%-Hit-`mediathekCache`
         gemeinsam in `mediathek.ts`, `src/lib/cache.ts` und
         `src/app/api/cache/route.ts` bereinigen.
      3. **Progress-Persistenz härten (`download-manager.ts`, `ytdlp.ts`,
         `download-transfer.ts`):** Fortschrittswerte (`progress`, `downloadedBytes`,
         `totalSize`, `speed`) zentral an der DB-Grenze ganzzahlig clampen/runden;
         transiente DB-Fehler in `onProgress` drosseln und loggen, aber **niemals**
         den laufenden Transfer abbrechen (`ytdlp.ts` ruft bei Progress-Fehler kein
         `owned.terminate()` mehr auf); Stall-Timer in `download-transfer.ts`
         während `onProgress` aussetzen.
      **Umsetzung — optionale Minimal-Schutzplanke (nur bei Zwischen-Rollout vor Phase 3):**
      4. `getArteStreams`, `getArdSource` und `probeMp4MediaFacts` in
         `source-audio.ts` einzeln in `try/catch` kapseln und Budget-Timeout
         (Zeile 484) nicht als HTTP 503 werfen.
      5. `arte-hls.ts`: Akamai-Host-Whitelist lockern, bei mehreren deutschen
         Spuren deterministisch wählen statt `unique.length !== 1` zu werfen,
         Video-Codecs nicht auf `avc1.` verengen.
      **Abnahme:** Kausale Tests belegen: (a) `1920×800 → 1080p`,
      `1280×536 → 720p`, `960×540 → 576p`, `1440×1080 → 1080p`; (b) simulierter
      DB-Fehler in `onProgress` lässt HLS-/MP4-Downloads auf SQLite + PG
      erfolgreich abschließen; (c) frischer Default schließt AD/Gebärdensprache
      aus. Bei ausgeführter Schutzplanke (4–5) zusätzlich: 1 kaputter ARD-Eintrag
      + Budget-Ende liefern HTTP 200 und Mehrspur-ARTE-HLS wählt Deutsch.

---

## Phase 0B — Gründliche Aufräumarbeiten (Altlasten vor dem Umbau beseitigen)

Ziel: Den historischen Ballast aus Proxy-Retirement, entfernter Medienvalidierung,
veralteten Dokumenten, überholten GitHub-Workflows, verstreuten Tests und alten
Branches/Worktrees beseitigen, bevor die 4-Säulen-Architektur aufgebaut wird.

- [ ] **A0.4 — Git-, Branch- und Worktree-Hygiene herstellen.**
      Voraussetzung: `A0.1`. Owner: lokales Repository `/Users/daniel/projects/rundfunkarr`,
      `.codex/worktrees/*`, Remotes `origin` und `github`.
      **Zwischenstand (2026-12-05, Linux-Checkout):** `git worktree prune` ausgeführt;
      dieser Checkout enthält nur das aktive Arbeitsverzeichnis und lokal nur `main`
      sowie `codex/architecture-overhaul`. Verwaiste Mac-Worktrees unter
      `/Users/daniel/projects/rundfunkarr/.codex/worktrees/*` liegen auf einem anderen
      Host. **Freigabegate (nicht gelöscht):** Vollständig in `origin/main` gemergte
      Remote-Branches auf `origin`: `origin/codex/arte-hls-german`,
      `origin/codex/forgejo-ci`, `origin/codex/production-year-matching` (ungemergt und
      zu behalten: `origin/codex/architecture-overhaul`, `origin/codex/arte-audio-language`).
      **Befunde:** 8 verwaiste Worktrees unter `.codex/worktrees/*` (plus
      prunable Eintrag unter `/private/tmp/pingufunk-import-problem-structure`)
      und über 80 gemergte `codex/*`-Branches lokal sowie auf `origin`/`github`.
      **Umsetzung:**
      1. `git worktree prune` ausführen; nach Prüfung auf ungesicherte Änderungen
         alle vollständig in `origin/main` enthaltenen `.codex/worktrees/*` per
         `git worktree remove` abbauen.
      2. Alle vollständig in `origin/main` gemergten lokalen `codex/*`-Branches
         entfernen (niemals ungemergte Arbeit verwerfen).
      3. *Explizites Freigabegate:* Liste aller vollständig gemergten
         Remote-Branches auf `origin` und `github` vorlegen und erst nach
         ausdrücklicher Freigabe löschen.
      **Abnahme:** `git worktree list` zeigt nur das aktive Arbeitsverzeichnis;
      `git branch` enthält nur `main` und ggf. aktive ungemergte Arbeitsbranches;
      kein ungemergter Commit ging verloren.

- [x] **A0.5 — `MediaValidation`-Altlasten aus Code, UI-Diagnose und Dokumentation entfernen.**
      Voraussetzung: `A0.1`. Owner: `src/services/job-diagnostics.ts`,
      `src/lib/job-diagnostics.ts`, `src/lib/decision-diagnostics.ts`,
      `src/components/decision-diagnosis.tsx`, `src/components/job-diagnosis.tsx`,
      `src/app/logs/page.tsx`, `src/app/settings/matching-settings-cards.tsx`,
      `src/server/download-completion.ts`, `docs/media-validation.md`.
      **Umsetzung:**
      1. Aus `job-diagnostics.ts`, `lib/job-diagnostics.ts` und
         `components/job-diagnosis.tsx` die toten Prüf-Felder (`checks.duration`,
         `checks.audio`, `checks.resolution`, `factsSchema`, `mediaValidation`-Parsing)
         entfernen; Job-Diagnose zeigt ehrlich nur noch Auftragsstatus,
         Datei-Vorhandensein/Pfadsicherheit und optionalen Arr-Import-Status.
      2. Veraltete Gründe (`file_changed`, `probe_*`) aus `decision-diagnostics.ts`
         und `decision-diagnosis.tsx` sowie falsche Hinweistexte aus `logs/page.tsx`
         und `matching-settings-cards.tsx` bereinigen.
      3. `docs/media-validation.md` entfernen (relevante Restinfos zu Abschluss,
         atomic move und Audio-Tagging fließen in `docs/architecture.md` in `A0.6`).
      4. *Hinweis DB-Spalte:* `Download.mediaValidation` bleibt vorerst nullable
         ungenutzt im Schema und wird optional erst nach dem `JobSpec`-Cutover
         (`A5.2`) gedroppt.
      **Abnahme:** Keine Referenzen mehr auf `file_changed`, `Local media validation`
      oder `mediaValidation`-Parsing in `src/components/`, `src/app/` und
      `src/services/job-diagnostics.ts`; `npm run typecheck && npm run lint && npm test`
      grün; Desktop-only UI-Prüfung (`pingufunk-visual-qa`) auf `/downloads`
      (Job-Diagnose-Dialog per Maus & Tastatur), `/logs` und `/settings`
      (Toleranz-Karte) ohne Konsolenfehler.

- [x] **A0.6 — Dokumentation, `.github/workflows/`, `AGENTS.md` und Alt-TODO (`todo/proxy-retirement.md`) konsolidieren.**
      Voraussetzung: `A0.5`. Owner: `docs/*`, `.github/workflows/*`,
      `todo/proxy-retirement.md`, `todo/architecture-overhaul.md`, `AGENTS.md`.
      **Umsetzung:**
      1. Die 4 offenen Alt-Checkboxen aus `todo/proxy-retirement.md` gemäß
         Nutzerentscheidung (2026-12-05) abschließend zuordnen:
         - `P18.1` (README DE/EN) → übernommen nach `A5.4`.
         - `P11.9` (optionaler PG→SQLite-Rücktransfer) → als bewusst
           zurückgestellte Option in `docs/database.md` festhalten.
         - `P06.4` & `P17.6` → als historisch erledigt/obsolet schließen.
      2. `todo/proxy-retirement.md` entfernen (vollständig in Git-Historie
         erhalten), sodass `todo/architecture-overhaul.md` der **einzige** aktive
         Vertrag unter `todo/` ist.
      3. `.github/workflows/*` bereinigen: redundante/geerbte Upstream-Workflows
         (`docker-build.yml`, `needs-info-response.yml`, `stale-needs-info.yml`,
         `pr-validation.yml`, `ci.yml`) entfernen, damit GitHub als Mirror keine
         konkurrierenden CI-/Docker-Läufe gegen Forgejo startet.
      4. Die 33 Dateien unter `docs/` auf **5 lebende Kern-Dokumente** eindampfen:
         `docs/architecture.md`, `docs/database.md`, `docs/ci-release.md`,
         `docs/providers.md`, `docs/agent-workflow.md`.
      5. `AGENTS.md` auf den neuen Vertrag (`todo/architecture-overhaul.md`),
         die 4-Säulen-Architektur und die 5 `docs/`-Dateien aktualisieren.
      **Abnahme:** Unter `todo/` existiert genau eine aktive TODO-Datei;
      `.github/workflows/` startet keine konkurrierenden Builds/Publishes;
      alle internen Markdown-Links in `AGENTS.md`, `docs/` und `.agents/skills/`
      zeigen auf existierende Dateien.

- [x] **A0.7 — Tests aus `scripts/` sauber nach `tests/` umziehen & `minimatch-compat` prüfen.**
      *(Hinweis `minimatch-compat`: `eslint-config-next@16.3.8` zieht transitiv weiterhin altes `minimatch@3.x`; der Override auf `tools/minimatch-compat` (`minimatch@11.0.3`) bleibt daher aktiv.)*
      Voraussetzung: `A0.1`. Owner: `scripts/*.test.ts`, `tests/`, `vitest.config.ts`,
      `package.json`, `tools/minimatch-compat/`, `.forgejo/workflows/ci.yml`,
      `.forgejo/workflows/integration.yml`, `scripts/ci-postgresql.sh`.
      **Umsetzung:**
      1. Alle 19 `scripts/*.test.ts` nach `tests/integration/` verschieben,
         Imports anpassen und **alle** Aufrufer gemeinsam umstellen:
         `vitest.config.ts` (`include`), `scripts/ci-postgresql.sh` (Zeilen
         117–151), `.forgejo/workflows/ci.yml` und `.forgejo/workflows/integration.yml`.
      2. Ungenutzte Helper-Skripte in `scripts/` bereinigen (alle in
         `Dockerfile:32,124` und aktiven Migrations-/Smoke-Workflows genutzten
         Skripte behalten).
      3. Prüfen, ob aktuelle `eslint-config-next`/Dev-Dependencies `minimatch`
         inzwischen ohne `tools/minimatch-compat` audit-frei auflösen; falls ja,
         Workaround sauber entfernen (sonst beibehalten und kurz dokumentieren).
      **Abnahme:** `scripts/` enthält keine `*.test.ts`-Dateien mehr;
      `npm run audit:dependencies`, `npm run lint`, `npm run typecheck`, `npm test`
      und `npm run test:pg` (Forgejo-Runner) laufen grün.

---

## Phase 1 — Observability, automatische Secret-Redaktion & Prowlarr-Resilienz

Ziel: Schluss mit blinden `HTTP 503`-Fehlern, stundenlangem Container-Debugging
und API-Key-Leaks. Jeder Arr-/Newznab-Abruf und Worker-Fehler wird redaktiert
nachvollziehbar — in den Logs und direkt in `/logs`.

- [x] **A1.1 — Zentralen, automatisch redaktierenden Logger einführen und alle blinden `catch`-Blöcke öffnen.**
      Voraussetzung: Phase 0A. Owner: neu `src/lib/logger.ts`, Consumer:
      `src/app/api/newznab/route.ts`, `src/services/sonarr-provider.ts`,
      `src/services/radarr-provider.ts`, `src/services/content-search.ts`,
      `src/server/download-manager.ts`, `src/lib/settings-redaction.ts`,
      `src/lib/credential-settings.ts`.
      **Umsetzung:**
      1. `src/lib/logger.ts` erstellen: strukturierte Log-Funktionen (`info`,
         `warn`, `error`) mit automatischer Redaktion aller bekannten Secrets
         (`CREDENTIAL_ENV`, `DATABASE_URL`, `apikey`/`token`/`sig`/`auth`-Query-
         Parameter, `X-Api-Key`/`Authorization`-Header, URL-Userinfo).
      2. In allen kritischen `catch`-Blöcken (Newznab-Route, Sonarr-/Radarr-Clients,
         Content-Search, Download-Manager) konkrete, redaktierte Fehlercodes und
         Kontext (`provider`, `httpStatus`, `zodIssuePath`, `errorName`, `jobId`)
         loggen statt anonymer Pauschaltexte.
      3. Verstreute `console.*`-Aufrufe in `src/app/api/`, `src/services/` und
         `src/server/` über `logger.ts` führen.
      **Abnahme:** Kausaler Test belegt, dass eingestreute API-Keys, `DATABASE_URL`
      und Query-Tokens im Log-Output zuverlässig durch `[REDACTED]` ersetzt werden,
      während Fehlerursachen (Zod-Pfad, HTTP-Status, Timeout) sichtbar bleiben.

- [x] **A1.2 — Arr-/Newznab-/Worker-Diagnose-Ringpuffer in `/logs` und HTTP-200/503-Vertrag bereinigen.**
      Voraussetzung: `A1.1`. Owner: neu `src/server/activity-log.ts`,
      neu `src/app/api/diagnostics/route.ts`, `src/app/logs/page.tsx`,
      `src/app/api/newznab/route.ts`, `src/services/sab-api.ts`,
      `src/services/mediathek.ts`, `docs/architecture.md`.
      **Umsetzung:**
      1. Begrenzten In-Memory-Ringpuffer (`src/server/activity-log.ts`, letzte 100
         Ereignisse, durch `logger.ts` redaktiert) für Newznab-Anfragen
         (`tvsearch`, `movie`, `search`, `rss`), SAB-Queue-Aktionen und
         Download-Ergebnisse einführen: Zeitstempel, Typ, Suchziel, Dauer in ms,
         Trefferzahl, Anreicherungs-Status, Ergebnis/Fehlercode.
      2. `/logs` (`src/app/logs/page.tsx`) umbauen: zeigt diese Live-Ereignisliste
         mit Leer-, Aktiv- und Fehlerzustand, Filter-Buttons (`Alle`, `Suche/RSS`,
         `Downloads`, `Fehler`) und Refresh-Button (Desktop-UI, keine Secrets).
      3. In `src/app/api/newznab/route.ts`: `HTTP 503` ausschließlich bei echtem
         Totalausfall (DB nicht bereit oder alle aktiven Primärquellen ausgefallen).
         Teilausfälle liefern valides Newznab-XML (`HTTP 200`, kein
         Prowlarr-Cooldown) und schreiben den Teilfehler in den Ringpuffer.
      **Abnahme:** Kausale Tests weisen nach: (a) Sonarr-/Radarr-Newznab-Aufrufe
      erscheinen redaktiert im Diagnose-Endpoint; (b) Teilausfälle liefern HTTP 200
      XML statt 503 und protokollieren den Grund; (c) Desktop-only UI-Prüfung auf
      `/logs` (Filter & Refresh per Maus + Tastatur, Leer- und Ereigniszustand)
      ohne Konsolenfehler.

---

## Phase 2 — Säule 1 & 2: Einheitliche Metadaten-Schicht & persistenter Arr-Bestands-Snapshot

Ziel: Metadatenquellen (TVDB, TMDB, `shows.json`, Arr-Metadaten) sauber von
Downloadquellen (Mediathek, SRF, YouTube) entkoppeln — sodass z. B. YouTube und
Mediathek auf exakt dieselben Serien-/Film-Metadaten zugreifen — und den
überwachten Sonarr-/Radarr-Bestand als persistenten Read-Only-Snapshot in der
Datenbank verankern.

- [x] **A2.1 — Quellenunabhängige Metadaten-Schicht (`src/metadata/`) & persistenten TVDB-/TMDB-Cache aufbauen.**
      Voraussetzung: Phase 0B + Phase 1. Owner: neu `src/metadata/` (`index.ts`,
      `types.ts`, `series.ts`, `movies.ts`, `shows-catalogue.ts`, `category.ts`),
      `src/services/tvdb.ts`, `src/services/tmdb.ts`, `src/services/shows.ts`,
      `src/services/category.ts`, `src/services/youtube-identities.ts`,
      `src/app/api/newznab/route.ts`, `prisma/schema.prisma`,
      `prisma/legacy/sqlite/schema.prisma`, `prisma/migrations/`,
      `prisma/legacy/sqlite/migrations/`, `scripts/check-postgresql-schema.mjs`,
      `scripts/sqlite-schema.mjs`, `scripts/ci-postgresql.sh`,
      `src/lib/db-schema.test.ts`, `docs/architecture.md`.
      **Befunde:** `tvdb.ts` schreibt heute gar nicht mehr in die vorhandenen
      Tabellen `TvdbSeries`/`TvdbEpisode` (nur flüchtiger RAM-Cache), TMDB-Filme
      liegen ebenfalls nur im RAM, und `shows.ts` sowie `youtube-identities.ts`
      fragen querbeet TVDB, TMDB, `shows.json`, Sonarr und Radarr direkt ab.
      **Umsetzung:**
      1. Einheitliche, quellenunabhängige Metadaten-Schnittstelle unter
         `src/metadata/` definieren (mit injizierbarer Arr-Metadatenquelle:
         in `A2.1` noch über `sonarr-provider`/`radarr-provider`, ab `A2.2`
         nahtlos über den persistenten `ArrInventory`-Snapshot):
         - `resolveSeries({ tvdbId, title, aliases })` → kanonische Serie +
           Episoden (Rangfolge: kuratierte `data/shows.json`-Bindungen inkl.
           `mediathekProgrammes` (`S2019E01→S08E01`, `E04–E05`) + Arr-Daten +
           `TvdbSeries`/`TvdbEpisode`-DB-Cache + TVDB-/TMDB-API).
         - `resolveMovie({ tmdbId, imdbId, title, year })` → kanonischer Film
           (Arr-Daten + `TmdbMovie`-DB-Cache + TMDB-API).
         - `src/services/category.ts` (`TopicCategory`) als Teil von
           `src/metadata/category.ts` einordnen.
      2. Neues gemeinsames Prisma-Modell `TmdbMovie` (rekonstruierbarer
         Metadaten-Cache ohne Autoincrement-Sequenz: `tmdbId` PK, `imdbId`,
         `title`, `germanTitle`, `aliasesJson`, `productionYear`,
         `runtimeMinutes`, `cachedAt`, `expiresAt`) als append-only Migration in
         beiden DB-Ketten anlegen. **Schema-/CI-Vertrag synchron halten:**
         - `scripts/check-postgresql-schema.mjs`: `Boolean: "boolean"` in
           `types` und `typeof value === "boolean"` bei Default-Prüfung (Zeilen
           85–115) vorbereiten.
         - `scripts/sqlite-schema.mjs`: klare Trennung zwischen operativen
           Migrationsmodellen (`importOrder`, 7 Kernmodelle) und optionalen
           rekonstruierbaren Cache-/Snapshot-Tabellen (`TmdbMovie`, später
           `Arr*`, `SourceEnrichment`), damit historische SQLite-Snapshots ohne
           diese Tabellen im PG-Importer weiterhin valide bleiben.
         - `scripts/ci-postgresql.sh`: `GRANT` auf `"TmdbMovie"` für
           `pingufunk_qa_runtime`; `src/lib/db-schema.test.ts` aktualisieren.
      3. `src/metadata/series.ts` (und `tvdb.ts`) sowie `src/metadata/movies.ts`
         persistieren gelesene TVDB-Serien (`TvdbSeries`/`TvdbEpisode`) und
         TMDB-Filme (`TmdbMovie`) mit TTL in der DB — **strikt unter
         `writesEnabled()`-Guard**, sodass Read-Only-/Wartungsstarts
         (`PINGUFUNK_WRITES_ENABLED=0`) niemals bei einer Suche abbrechen.
      4. `src/services/youtube-identities.ts`, `src/services/mediathek.ts` und
         `src/app/api/newznab/route.ts` auf die eine `src/metadata/`-Fassade
         umstellen; alte Doppel-Logik in `src/services/shows.ts` auflösen.
      **Abnahme:** Kausale Tests auf SQLite + PostgreSQL 18 belegen: (a) Mediathek-
      und YouTube-Auflösung nutzen dieselbe `src/metadata/`-Fassade (YouTube
      greift auf TVDB-/TMDB-/Arr-Metadaten zu); (b) `TmdbMovie` und
      `TvdbSeries`/`TvdbEpisode` überleben Prozess-/Cache-Neustarts ohne erneuten
      API-Call; (c) kuratierte `mediathekProgrammes` aus `data/shows.json`
      bleiben unverändert erhalten; (d) bei `PINGUFUNK_WRITES_ENABLED=0` laufen
      Metadaten-Reads ohne DB-Write-Fehler; `validatePostgresqlStructure`,
      `checkSqliteSchema` und `db-schema.test.ts` sind grün.

- [x] **A2.2 — Persistenten Read-Only-Bestands-Snapshot (`src/inventory/`) aus Sonarr & Radarr implementieren.**
      Voraussetzung: `A2.1`. Owner: neu `src/inventory/` (`sync.ts`, `store.ts`,
      `types.ts`), `src/services/sonarr-provider.ts`, `src/services/radarr-provider.ts`,
      `src/metadata/`, `src/lib/settings-schema.ts`, `src/instrumentation.ts`,
      `src/app/api/system/route.ts`, neu `src/app/api/inventory/sync/route.ts`,
      `src/app/settings/page.tsx`, `prisma/schema.prisma`,
      `prisma/legacy/sqlite/schema.prisma`, `prisma/migrations/`,
      `prisma/legacy/sqlite/migrations/`, `scripts/check-postgresql-schema.mjs`,
      `scripts/sqlite-schema.mjs`, `scripts/ci-postgresql.sh`,
      `src/lib/db-schema.test.ts`, `docs/database.md`.
      **Kernprinzip (kein „Second Source of Truth“-Bug):** Sonarr und Radarr
      bleiben alleinige Owner für Überwachung und Dateibesitz. Pingufunk hält
      ausschließlich einen periodisch (Default `15 Min`, konfigurierbar via
      `inventory.syncIntervalMinutes` in `settings-schema.ts`) synchronisierten
      **Read-Only-Snapshot** des überwachten Bestands — niemals eigenhändig als
      „importiert“ fortgeschrieben.
      **Umsetzung:**
      1. Drei schlanke gemeinsame Prisma-Modelle **ohne Autoincrement-Sequenzen**
         (natürliche IDs vermeiden Sequenz-Drift in `scripts/postgresql-verify.mjs`;
         append-only Migration in SQLite + PostgreSQL; als rekonstruierbare
         Snapshot-Tabellen von der operativen SQLite→PG-Übernahme ausgenommen):
         - `ArrSeries`: `tvdbId` (PK), `sonarrId`, `title`, `aliasesJson`,
           `monitored` (`Boolean`), `syncedAt`.
         - `ArrEpisode`: `sonarrEpisodeId` (PK), `seriesTvdbId` (FK →
           `ArrSeries`, `onDelete: Cascade, onUpdate: Cascade`), `seasonNumber`,
           `episodeNumber`, `title`, `airDate` (Kalendertag), `airDateUtc`,
           `runtimeMinutes`, `monitored` (`Boolean`), `hasFile` (`Boolean`),
           `syncedAt`. Index auf `(seriesTvdbId, monitored, hasFile)`.
         - `ArrMovie`: `tmdbId` (PK), `radarrId`, `imdbId`, `title`,
           `originalTitle`, `aliasesJson`, `year`, `runtimeMinutes`,
           `monitored` (`Boolean`), `hasFile` (`Boolean`), `syncedAt`.
           Index auf `(monitored, hasFile)`.
      2. `scripts/check-postgresql-schema.mjs` (`Boolean`-Typ + Boolean-Defaults),
         `scripts/sqlite-schema.mjs` (Snapshot-Tabellen in `allowed`/`knownShapes`
         ohne Bruch älterer Backup-Formate), `scripts/ci-postgresql.sh` (`GRANT`
         auf `ArrSeries`, `ArrEpisode`, `ArrMovie`) und `src/lib/db-schema.test.ts`
         synchron aktualisieren.
      3. Sync-Job (`src/inventory/sync.ts`, gestartet in `src/instrumentation.ts`
         unter `PINGUFUNK_BOOT_QUEUE === "1" && PINGUFUNK_WRITES_ENABLED === "1"`
         mit `installWorkerShutdownHandlers` und `onInventorySynced`-Hook für
         `A4.4`): liest periodisch über die gehärteten Arr-Clients (`A0.2`) den
         Bestand von Sonarr und Radarr und aktualisiert die Tabellen atomar pro
         App. Wird eine Arr-Integration deaktiviert oder ihre URL gewechselt,
         wird der veraltete Snapshot dieser App sauber geleert (keine
         Instanz-Vermischung).
      4. `src/metadata/` nutzt den persistenten Bestands-Snapshot als erste,
         sofort verfügbare Metadaten-Quelle — selbst wenn Sonarr oder Radarr
         gerade neu starten, laufen Suchen und RSS unterbrechungsfrei auf dem
         letzten Snapshot weiter (inkl. Staleness-Anzeige in `/api/system` &
         `/settings` sowie Button *„Arr-Bestand jetzt synchronisieren“*).
      **Abnahme:** Synthetische Integrationstests (SQLite + PostgreSQL 18)
      belegen: (a) Sync übernimmt überwachte Serien/Episoden (`monitored`,
      `hasFile`) und Filme inkl. Entfernen gelöschter Titel sowie Snapshot-Reset
      bei URL-Wechsel/Deaktivierung; (b) bei simuliertem Sonarr-/Radarr-Ausfall
      nach erstem Sync bedienen `src/metadata/` und Newznab-Suchen weiterhin den
      letzten Snapshot mit HTTP 200; (c) bei `PINGUFUNK_WRITES_ENABLED=0`
      erfolgen keine DB-Writes; (d) Desktop-only UI-Prüfung auf `/settings`
      (Bestands-Sync-Status + Trigger per Maus & Tastatur) ohne Konsolenfehler.

---

## Phase 3 — Säule 3a: 5 isolierte Sendermodule & persistenter Enrichment-Speicher

Ziel: Die monolithische `src/services/source-audio.ts` (565 LOC), die über 4
Dateien verteilte ARTE-Logik und die tote alte `src/providers/`-Registry durch
**5 sauber gekapselte Sendermodule** hinter einer gemeinsamen Fehler-Firewall
ablösen und gewonnene Medienfakten persistent in `SourceEnrichment` speichern.

- [x] **A3.1 — Sendermodul-Interface, Fehler-Firewall & persistente `SourceEnrichment`-Tabelle aufbauen.**
      Voraussetzung: Phase 2. Owner: neu `src/sources/types.ts`,
      neu `src/sources/registry.ts`, neu `src/sources/enrichment-store.ts`,
      `prisma/schema.prisma`, `prisma/legacy/sqlite/schema.prisma`,
      `prisma/migrations/`, `prisma/legacy/sqlite/migrations/`,
      `scripts/sqlite-schema.mjs`, `scripts/check-postgresql-schema.mjs`,
      `scripts/ci-postgresql.sh`, `src/lib/db-schema.test.ts`,
      `docs/providers.md`.
      **Umsetzung:**
      1. Minimales Sendermodul-Interface definieren:
         `id`, `matches(item): boolean`, `enrich(item, ctx): Promise<SourceFacts | null>`,
         optional `resolveStream(url, ctx)` für kurzlebige Stream-URLs beim
         Download-Start.
      2. Gemeinsame **Fehler-Firewall & parallelen Batch-Runner** (begrenzte
         Parallelität 4–6, pro-Item-Timeout ~3–5 s) in `src/sources/registry.ts`:
         Ein Fehler in einem Modul protokolliert strukturiert über `logger.ts`,
         setzt einen kurzen Negativ-Cooldown und lässt den Eintrag neutral
         weiterlaufen — niemals Abbruch anderer Einträge oder Budget-503.
      3. Neues gemeinsames Prisma-Modell `SourceEnrichment` (ohne
         Autoincrement-Sequenz, append-only Migration in SQLite + PostgreSQL,
         rekonstruierbarer Cache, `GRANT` in `scripts/ci-postgresql.sh`, Parität
         in `db-schema.test.ts` & `sqlite-schema.mjs`):
         `urlHash` (PK, stabiler URL-Identitäts-Hash ohne kurzlebige Query-Tokens),
         `sourceModule`, `audioLanguage`, `originalVersion`, `audioDescription`,
         `signLanguage`, `clearSpeech`, `width`, `height`, `availableUntil`,
         `extraJson` (z. B. YouTube-Format-Fakten), `status` (`ok` | `unavailable` |
         `error`), `enrichedAt`, `expiresAt`. Schreibvorgänge im
         `enrichment-store.ts` laufen strikt unter `writesEnabled()`-Guard
         (Read-Only-Starts lesen vorhandene Fakten, brechen aber nie beim
         Schreiben ab).
      **Abnahme:** Beide Migrationsketten migrieren frisch und inkrementell auf
      disposable SQLite und PostgreSQL 18; `validatePostgresqlStructure`,
      `checkSqliteSchema` und `db-schema.test.ts` sind grün; Firewall-Test
      belegt Isolation bei werfendem oder langsamem Modul.

- [x] **A3.2 — Sendermodule `src/sources/ard/` und `src/sources/arte/` sauber neu aufbauen.**
      Voraussetzung: `A3.1`. Owner: neu `src/sources/ard/`, neu `src/sources/arte/`,
      Consumer: `src/providers/hls/download.ts`, `src/services/tv-search-candidates.ts`,
      `src/providers/mediathek/search.ts`, `src/app/api/search/route.ts`,
      `src/services/sonarr-matcher.ts`, `docs/providers.md`.
      **Obsolete Dateien (im selben Cutover entfernen):**
      `src/services/ard-source-audio.ts`, `src/services/arte-editions.ts`,
      `src/services/arte-hls.ts`, `src/services/arte-language.ts`,
      `src/lib/arte-media-url.ts`, HbbTV-OPA-v3-Aufruf aus `source-audio.ts`.
      **Umsetzung:**
      1. **`src/sources/ard/`:** Kapselt die ARD Page-Gateway-API für den gesamten
         ARD-Verbund (Das Erste, BR, NDR, WDR, SWR, MDR, HR, RBB, SR, ONE…).
         Tolerantes Parsing (`availableTo: null`, `mediaCollection: null`,
         beliebige Block-Flags ohne Crash), keine CDN-Host-Allowlists, saubere
         Trennung von Standard, AD und Klare Sprache, `origLang=de` ohne `OV`.
      2. **`src/sources/arte/`:** Konsolidiert alle 4 bisherigen ARTE-Dateien in
         einem Modul (Player v2 + HLS-Manifest-Parser): explizites `LANGUAGE="de"`
         gewinnt vor Versionscodes, Fallback auf Versionscode-Mapping (`VA-STA`)
         bei `und`-MP4s ohne falsches `SUBBED`, keine Akamai-Host-Allowlist,
         Mehrspur-tolerant (Standard > Klare Sprache, AD ausgeschlossen), keine
         `avc1.`-Verengung; alter 404-anfälliger HbbTV-OPA-v3-Endpoint entfällt.
      3. `hlsDownloadAdapter` (`src/providers/hls/download.ts`) nutzt direkt
         `arteSource.resolveStream(...)`.
      **Abnahme:** Kausale Tests für ARD (`availableTo: null`, `blockedByFsk` mit
      `mediaCollection: null`, BR/NDR-CDN, AD vs. Standard, `origLang=de` ohne
      `OV`) und ARTE (`LANGUAGE="de"` mit `voa-deu`, `VA-STA` ohne `SUBBED`,
      Mehrspur-HLS, beliebiger HTTPS-Manifest-Host, 404 vs. leer); alle 5
      obsoleten Altdateien sind entfernt und `npm run build` grün.

- [x] **A3.3 — Sendermodule `src/sources/srf/`, `src/sources/youtube/` und `src/sources/generic/` konsolidieren, `source-audio.ts` & tote `src/providers/`-Registry ablösen.**
      Voraussetzung: `A3.2`. Owner: neu `src/sources/srf/`, neu `src/sources/youtube/`,
      neu `src/sources/generic/`, `src/app/api/providers/route.ts`,
      `src/app/api/search/route.ts`, `src/services/mediathek-release.ts`,
      `src/services/mediathek.ts`, `src/providers/hls/download.ts`,
      `src/server/audio-language.ts`, `docs/providers.md`.
      **Obsolete Dateien (im selben Cutover entfernen):**
      `src/services/source-audio.ts` (565 LOC), `src/services/source-media-facts.ts`
      (433 LOC) sowie die veraltete, nur noch von `/api/providers` genutzte
      RundfunkArr-Registry (`src/providers/base.ts`, `src/providers/registry.ts`,
      `src/providers/mediathekview.ts`, `src/providers/orf.ts`, `src/providers/index.ts`).
      **Umsetzung:**
      1. **`src/sources/srf/`:** Bündelt SRG-SSR-Katalogsuche, URN→HLS-Auflösung
         und das zugehörige Item-Mapping (`src/providers/srf.ts`,
         `src/providers/content-item.ts` und `src/services/srgssr-api.ts`
         zusammenführen).
      2. **`src/sources/youtube/`:** Bündelt die über `src/providers/youtube/*`,
         `src/services/youtube-*` und `src/lib/youtube-*` verstreuten Bausteine
         unter einer klaren Modulgrenze; nutzt **ausschließlich** `src/metadata/`
         (Säule 1) für Serien-/Film-Zuordnung und `SourceEnrichment` für
         Format-/Audio-Fakten.
      3. **`src/sources/generic/`:** Fallback für ZDF, 3sat, ORF, KiKA, Phoenix
         usw. — nutzt Katalog-Metadaten + optionales begrenztes MP4-Header-Probing
         (`mp4-audio-language.ts`), gespeichert in `SourceEnrichment`.
      4. `/api/providers` direkt an `src/sources/registry.ts` anbinden und die
         alte `src/providers/`-Registry entfernen (die 3 Transport-Adapter wandern
         in `A5.3` nach `src/transports/`).
      5. Alle Aufrufer von `enrichSourceAudio` / `enrichTvCandidates` /
         `enrichTvMatches` auf `src/sources/registry.ts` umstellen (liest warme
         DB-Fakten aus `SourceEnrichment`, reichert fehlende Einträge begrenzt
         parallel nach und persistiert sie).
      6. `source-audio.ts` und `source-media-facts.ts` vollständig entfernen.
      **Abnahme:** Kein Import mehr auf `source-audio.ts`, `source-media-facts.ts`
      oder `providers/registry`; `/api/providers` liefert unveränderten API-Vertrag;
      ein nach Neustart wiederholter Suchaufruf bedient angereicherte Fakten
      direkt aus `SourceEnrichment` ohne erneuten Sender-API-Call (SQLite + PG).

---

## Phase 4 — Säule 3b: Lokaler Mediathek-Katalog, Demand-Driven Enrichment & Bestandsabgleich

Ziel: Der lokale Mediathek-Katalog (`Filmliste-akt.xz` / `Filmliste-diff.xz`)
macht Suche & RSS komplett unabhängig von `mediathekviewweb.de`, liefert Treffer
in Millisekunden ohne 5.000er-Abschnitt und verbindet sich sauber mit
`ArrInventory` (Säule 2) und `SourceEnrichment` (Säule 3a) für bedarfsgesteuerte
Vorwärmung sowie eine transparente Quellen-Verfügbarkeitsübersicht.

- [x] **A4.1 — Backend-nativen lokalen Katalog-Speicher (`CatalogueStore`) umsetzen.**
      Voraussetzung: Phase 3. Owner: neu `src/catalogue/types.ts`,
      neu `src/catalogue/store.ts`, neu `src/catalogue/store-pg.ts`,
      neu `src/catalogue/store-sqlite.ts`, `src/lib/settings-schema.ts`,
      `prisma/schema.prisma`, `prisma/migrations/`,
      `scripts/check-postgresql-schema.mjs`, `scripts/ci-postgresql.sh`,
      `src/lib/db-schema.test.ts`, `Dockerfile`, `docs/database.md`.
      **Bestätigte Architektur-Festlegungen:**
      - **Mindestdauer beim Import:** konfigurierbar über
        `catalogue.minDurationSeconds` in `settings-schema.ts`, Default **`120 s`**
        (spart ~40–50 % Größe für kurze Nachrichten-Schnipsel; Kurzfilme und alle
        regulären Episoden/Filme bleiben erhalten).
      - **SQLite:** separate rekonstruierbare Datei `catalogue.sqlite` neben der
        Haupt-DB (`node:sqlite` + WAL + `FTS5`), damit ein 500k-Import niemals
        `Download`/`Config` sperrt und `checkSqliteSchema` der Haupt-DB unberührt
        bleibt.
      - **PostgreSQL:** PG-only Prisma-Modelle `CatalogueItem` (deterministische
        Hash-`id` als PK, keine Autoincrement-Sequenz) + `CatalogueSyncState`
        (PK `key`, analog `MigrationCheckpoint` in `prisma/schema.prisma`, in
        `db-schema.test.ts` vom SQLite-DMMF-Vergleich und von der operativen
        SQLite→PG-Migration ausgenommen) **ohne** DB-Trigger. Für die deutsche
        Volltextsuche (`GIN (to_tsvector('german', ...))`) die strikte
        Expression-Index-Ablehnung in `scripts/check-postgresql-schema.mjs`
        (Zeilen 144 & 199–203) gezielt für deklarierte, valide (`indisvalid &&
        indisready`) Katalog-Volltextindizes öffnen und `GRANT` in
        `scripts/ci-postgresql.sh` ergänzen.
      **Umsetzung:**
      1. Einheitliches `CatalogueStore`-Interface: `replaceAll(stream)`,
         `applyDiff(stream)`, `search(query)`, `recent(options)`, `status()`,
         `close()`.
      2. PG-Adapter (`store-pg.ts`): Streaming-Batch-Upsert/Swap in kleinen
         Transaktionen, Indizes auf `(channel, topic)`, `broadcastAt`,
         `catalogueUpdatedAt` sowie deutsche Volltextsuche.
      3. SQLite-Adapter (`store-sqlite.ts`): Separate `catalogue.sqlite` mit
         `FTS5` (Titel + Thema + Sender) und atomarem Tabellen-/Dateitausch beim
         Voll-Import; bei fehlender/korrupter Katalogdatei sauberer Neuaufbau
         ohne Beeinträchtigung von `Download`/`Config`.
      **Abnahme:** Synthetischer Vertragstest mit 25.000 Einträgen auf **beiden**
      Backends (disposable PG 18 + disposable SQLite): (a) Voll-Import,
      Diff-Update und Suche (inkl. Umlaute, Bindestriche, Thema/Titel,
      Datumssortierung) liefern identische Fach-Ergebnisse in <100 ms;
      (b) gleichzeitiger Download-Queue-Write während laufendem SQLite-Import
      blockiert nicht; (c) `npm run build` (inkl. Standalone-Bündelung mit
      `node:sqlite`), `validatePostgresqlStructure`, `checkSqliteSchema` und
      `/api/health?mode=ready` sind grün.

- [x] **A4.2 — Bewirtschaftungsjob für `Filmliste-akt.xz` und stündliches `Filmliste-diff.xz` implementieren.**
      Voraussetzung: `A4.1`. Owner: neu `src/catalogue/filmliste-parser.ts`,
      neu `src/catalogue/sync.ts`, `src/instrumentation.ts`,
      `src/app/api/system/route.ts`, neu `src/app/api/catalogue/sync/route.ts`,
      `src/app/settings/page.tsx`, `Dockerfile` (`xz` ist bereits im Runner-Image
      vorhanden), `docs/architecture.md`.
      **Umsetzung:**
      1. Streaming-Parser für das offizielle MediathekView-Filmlisten-JSON-Format
         (inkl. geerbter Sender-/Thema-Felder und kompakter URL-Präfix-Auflösung
         wie `12|pfad.mp4`), gespeist aus `xz -dc` als begrenztem Kindprozess
         (`owned-process.ts`, Speicher-/Größen- und Zeitlimit; kein 350-MB-JSON
         im Node-Heap).
      2. Sync-Strategie: Beim ersten Start und **einmal täglich (alle 24 h)**
         `Filmliste-akt.xz` vollständig ersetzen (da `Filmliste-diff.xz` nur neue/
         geänderte Einträge liefert und keine Lösch-Tombstones enthält, bereinigt
         der tägliche Voll-Sync abgelaufene/ausgelistete Beiträge atomar!);
         dazwischen stündlich inkrementelles `Filmliste-diff.xz` über
         `https://verteiler.mediathekview.de/...` mit `ETag` / `If-Modified-Since`.
         **HTTP-Redirects:** Anders als `fetchWithRetry` (`redirect: "error"`)
         folgt der Sync-Client kontrolliert maximal 3 HTTPS-302-Redirects auf
         öffentliche Hosts und blockiert HTTP-Downgrades sowie Loopback-/Private-IPs
         (SSRF-Schutz).
      3. Gestartet in `src/instrumentation.ts` unter
         `PINGUFUNK_BOOT_QUEUE === "1" && PINGUFUNK_WRITES_ENABLED === "1"` mit
         `installWorkerShutdownHandlers` und einem `onCatalogueSynced`-Hook (in
         `A4.4` an den Enrichment-Worker angebunden). **Container-Readiness:**
         `/api/health?mode=ready` bleibt auch während laufendem Initial-Sync auf
         `200` (kein Swarm-Restart-Loop); der Sync-Status wird über `/api/system`
         gemeldet.
      4. In `/settings`: Katalog-Status (Eintragszahl, letzter Voll-/Diff-Sync,
         Alter, Fehlerstatus) + Button *„Katalog jetzt aktualisieren“*.
      **Abnahme:** Synthetische `.xz`-Voll- und Diff-Fixtures (inkl. HTTPS-302-
      Redirect, geerbtem Thema/Sender, komprimierter HD-/Low-URL, kaputter
      Einzelzeile, `120 s`-Filter und `304 Not Modified`) durchlaufen echten
      `xz`-Stream → Parser → `CatalogueStore` auf SQLite + PostgreSQL mit flachem
      Heap; Desktop-only UI-Prüfung auf `/settings` (Katalog-Karte & Trigger per
      Maus + Tastatur) ohne Konsolenfehler.

- [x] **A4.3 — Suche, RSS und Ruleset-Generator auf den lokalen Katalog + `ArrInventory` umstellen.**
      Voraussetzung: `A4.2`. Owner: neu `src/catalogue/search.ts` (löst
      `src/providers/mediathek/search.ts` ab), `src/services/content-search.ts`,
      `src/services/mediathek.ts`, `src/services/sonarr-rss.ts`,
      `src/services/ruleset-generator.ts`, `src/app/api/search/route.ts`,
      `src/lib/mediathek-client.ts`, `src/lib/settings-schema.ts`,
      `src/app/api/cache/route.ts`.
      **Umsetzung:**
      1. `src/catalogue/search.ts` (ersetzt `src/providers/mediathek/search.ts`)
         und `ruleset-generator.ts` lesen primär aus dem lokalen `CatalogueStore`
         (ohne 1.000er-Pagination und ohne 5.000er-Fensterabbruch).
      2. **Cold-Start-Verhalten (`mediathek-client.ts`):** Solange der lokale
         Katalog nach einem frischen Start noch `0` Einträge hat, nutzt die Suche
         sauber gekapselt `mediathekviewweb.de/api/query` als einmaligen
         Cold-Start-Fallback; sobald der lokale Katalog gefüllt ist, laufen alle
         Suchen rein lokal.
      3. `sonarr-rss.ts` und `fetchMovieSearchForRssSync` drastisch vereinfachen:
         überwachte fehlende Episoden (`ArrEpisode` mit `monitored=true, hasFile=false`)
         und fehlende Filme (`ArrMovie` mit `monitored=true, hasFile=false`)
         werden direkt lokal gegen `CatalogueStore` + `SourceEnrichment`
         abgeglichen — inkl. beliebig alter wiederveröffentlichter Episoden ohne
         komplizierte Rollover-Cursor gegen externe APIs.
      4. Veraltete Such-Cache-Einstellungen (`cache.ttl.search`) in
         `settings-schema.ts` / `/settings` und `/api/cache` bereinigen.
      **Abnahme:** End-to-End-Tests für TV-Suche (inkl. älterer wiederveröffentlichter
      Episoden), Film-Suche, RSS-Sync, Ruleset-Generierung und Web-UI-Suche laufen
      vollständig ohne Netzwerkzugriff auf `mediathekviewweb.de` gegen
      `CatalogueStore` + `ArrInventory` + `SourceEnrichment` auf SQLite + PostgreSQL.

- [x] **A4.4 — Demand-Driven Enrichment-Worker (`ArrInventory` × `CatalogueStore`) & abgeleitete Bestands-Verfügbarkeitsansicht.**
      Voraussetzung: `A4.3`. Owner: neu `src/server/enrichment-worker.ts`,
      neu `src/inventory/availability.ts`, neu `src/app/api/inventory/route.ts`,
      `src/instrumentation.ts`, `src/app/api/system/route.ts`,
      `src/app/shows/page.tsx`, `src/app/settings/page.tsx`,
      `docs/architecture.md`.
      **Kernprinzip (KISS, kein API-Hammering & kein Second Source of Truth):**
      - Der Enrichment-Worker reichert **niemals** blind 600k Katalog-Einträge an,
        sondern joint lokal in Millisekunden:
        1. **Priorität 1 (Demand-Queue):** Einträge aus Live-Suchen ohne frisches
           `SourceEnrichment`.
        2. **Priorität 2 (Wanted-Vorwärmung):** Alle Katalog-Treffer (lokale
           Mediathek + SRF + YouTube) für fehlende überwachte Episoden/Filme aus
           `ArrInventory` (`monitored=true, hasFile=false`) — automatisch
           angestoßen über die Hooks `onCatalogueSynced` (`A4.2`) und
           `onInventorySynced` (`A2.2`) sowie periodisch; strikt rate-limitiert
           pro Sendermodul, unter `PINGUFUNK_BOOT_QUEUE === "1" &&
           PINGUFUNK_WRITES_ENABLED === "1"` und `installWorkerShutdownHandlers`.
      - **Bestands- & Quellen-Verfügbarkeitsansicht:** `src/inventory/availability.ts`
        leitet aus `ArrInventory` × `CatalogueStore` (+ YouTube/SRF) ×
        `SourceEnrichment` je überwachtem fehlendem Eintrag ab, in welchen
        Quellen er verfügbar ist (z. B. *ARD 1080p DE*, *ARTE 720p DE*, *YouTube*,
        *nur AD/OV*, *nicht gefunden*). Kein manuell gepflegter Besitzstatus!
      - `/shows` erhält einen klaren Bestands-Tab (*„Gesuchter Bestand“* für
        überwachte Sonarr-Serien & Radarr-Filme über `GET /api/inventory` mit
        Filter *Verfügbar* / *Nicht gefunden* / *Alle* und Link zur Suche/Download)
        neben der bestehenden Serien-Übersicht (`GET /api/shows` bleibt
        abwärtskompatibel).
      **Abnahme:** Synthetische Integrationstests (SQLite + PostgreSQL 18)
      belegen: (a) der Worker reichert gezielt nur Treffer überwachter fehlender
      `ArrInventory`-Titel an (unüberwachte Katalog-Einträge erzeugen 0
      Sender-API-Calls), und erste Newznab-Abrufe liefern sofort `GERMAN` +
      Auflösung; (b) `GET /api/inventory` weist Verfügbarkeit pro Quelle sauber
      abgeleitet aus (inkl. YouTube + ARD + ARTE + „nicht gefunden“);
      (c) `PINGUFUNK_WRITES_ENABLED=0` verhindert Schreibzugriffe, Shutdown
      beendet sauber; (d) Desktop-only UI-Prüfung auf `/shows` (Filter-Buttons,
      Serien-/Film-Tab, Leer- & Trefferzustand per Maus + Tastatur) ohne
      Konsolenfehler.

---

## Phase 5 — Säule 4: Lineare Matching-Pipeline, flaches `JobSpec`, vollständige Protokoll-Adapter & Abschluss-QA

Ziel: Die letzte Schicht historischer Komplexität abtragen — eine einzige
lineare Matching-Pipeline über die 4 Säulen, ein minimales `JobSpec` statt
`MediaExpectations v1–v7` (inkl. Entfernung von `tv-source-review` / `v4`),
saubere Modulgrößen unter `src/transports/`, vollständige und performante
Newznab-/RSS- & SABnzbd-/NZB-Adapter inkl. kompletter Kategorie- und
Sprachen-Taxonomie sowie eine aktuelle Produkt-README.

- [x] **A5.1 — 4 parallele Matching-Pfade zu einer linearen, sender-agnostischen Pipeline vereinheitlichen.**
      Voraussetzung: `A4.4`. Owner: neu `src/matching/` (`pipeline.ts`,
      `series.ts`, `movies.ts`, `title-normalize.ts`), Consumer:
      `src/services/mediathek.ts`, `src/services/sonarr-rss.ts`,
      `src/inventory/availability.ts`, `src/app/api/newznab/route.ts`,
      `docs/architecture.md`.
      **Obsolete Dateien (im selben Cutover entfernen):**
      `src/services/ruleset-matcher.ts`, `src/services/sonarr-matcher.ts`,
      `src/services/source-programme.ts`, `src/services/tv-search-matcher.ts`,
      `src/services/movie-matcher.ts`, `src/services/tv-search-delivery.ts`
      (585 LOC + altes `Config["internal.tv-delivery.*"]`-Journal).
      **Umsetzung:**
      1. Klare, lineare Vorrang-Pipeline für Serien-Kandidaten (ein Eintrag wird
         genau einmal klassifiziert — kein Durchrutschen in eine alte Regel mehr):
         `1. Explizite Programm-/YouTube-Bindung` → `2. Kanonischer Episodenabgleich`
         gegen `src/metadata/` (Titel-Normalisierung, Bindestriche/Zahlwörter,
         Produktionsjahr vs. Erstausstrahlung, Laufzeittoleranz) → `3. Rulesets`
         → `4. Neutrale Rohkandidaten`.
      2. `(1/6)`-Mehrteiler-Zuordnung bei einstaffeligen Serien für alle Sender
         (ARD, ZDF, 3sat, ORF, SRF, ARTE) verallgemeinern.
      3. Versteckte Titelwort-Filter (`trailer|teaser|preview|clip|outtakes`)
         ersatzlos entfernen (Mindestdauer & Laufzeittoleranz genügen; Arr ist
         Filter-Owner).
      4. `tv-search-delivery.ts` (585 LOC) vollständig entfernen; alte
         `internal.tv-delivery.*`-Keys aus `Config` werden ignoriert bzw.
         bereinigt.
      **Abnahme:** Regressionssuite deckt alle belegten Problemfälle ab
      (*Grauroter Morgen*, *Schmale Schultern*, `S2019E01→S08E01` ohne Leak,
      Doppelfolge `E04–E05`, `(1/6)` bei ARD/ZDF-Miniserie, Episodentitel mit
      Wort *„Trailer“*, Film-Remakes ohne Fehlzuordnung); `tv-search-delivery.ts`
      und die 5 alten Einzel-Matcher sind vollständig entfernt.

- [x] **A5.2 — `MediaExpectations` (`v1`–`v7`) durch flaches `JobSpec` ersetzen, `tv-source-review` entfernen & Audio-Tagging entkoppeln.**
      Voraussetzung: `A3.3` + `A0.5` (kann parallel zu Phase 4 umgesetzt werden).
      Owner: neu `src/lib/job-spec.ts`, Consumer (gemeinsamer Cutover!):
      `src/services/nzb-release.ts`, `src/services/newznab.ts`,
      `src/services/ui-nzb.ts`, `src/app/api/newznab/fake_nzb_download/route.ts`,
      `src/app/api/search/route.ts`, `src/app/search/page.tsx`,
      `src/services/sab-api.ts`, `src/services/download.ts`,
      `src/services/source-enqueue.ts`, `src/providers/mediathek/programme.ts`,
      `src/server/source-download.ts`, `src/server/download-manager.ts`,
      `src/server/audio-language.ts`, `src/services/job-diagnostics.ts`,
      `docs/architecture.md`.
      **Obsolete Dateien (im selben Cutover entfernen — vom Nutzer bestätigt):**
      `src/lib/media-expectations.ts` (366 LOC),
      `src/services/release-media-expectations.ts` (155 LOC),
      `src/services/tv-source-review.ts` (456 LOC),
      `src/app/api/tv-source-review/route.ts`, `src/lib/tv-review-client.ts`,
      `src/server/sonarr-job-title.ts` (historische `v5`-Übergangshilfe).
      *(Hinweis: `src/components/uncertain-enqueue.tsx` gehört zur
      `EnqueueIntent`-Idempotenz bei Timeout, nicht zu `tv-source-review`, und
      bleibt erhalten.)*
      **Umsetzung:**
      1. Flaches `JobSpec`-Schema mit kollisionsfreiem Diskriminator
         (`schema: "job_spec_v1"`, eindeutig getrennt von historischen
         `version: 1..7`-Objekten) und ausschließlich den genutzten Feldern:
         `transport` (`mp4` | `hls` | `youtube`), optional `audioLanguage`
         (für MKV-Tagging), optional `youtubeRef`, optional `programmeBinding`
         (für `S2019E01→S08E01` / Doppelfolge `E04–E05` inkl. Import-Diagnose).
         Gespeichert in der bestehenden Spalte `Download.mediaExpectations`.
      2. Schlanken Lese-Adapter für historische DB-Zeilen (`v1`–`v7` → `JobSpec`)
         behalten, damit bestehende Queue-/History-Jobs beim Update lesbar und
         retry-fähig bleiben; alle Producer schreiben nur noch `job_spec_v1`.
      3. In `src/server/audio-language.ts`: bestätigte deutsche Sprache direkt
         aus dem eingefrorenen `JobSpec` übernehmen statt nach MP4-Download noch
         einmal live die Sender-API zu befragen.
      4. *Entscheidungsgate DB-Cleanup:* Spalte `Download.mediaValidation` erst
         nach erfolgreichem Produktiv-Rollout ohne alte Receiver optional droppen.
      **Abnahme:** Ende-zu-Ende-Tests auf SQLite + PostgreSQL 18: (a) neue NZBs
      aus Newznab + Web-UI erzeugen `job_spec_v1` und schließen MP4 (inkl.
      `und→deu`-Audio-Tagging ohne Netzwerk-Re-Check), HLS und YouTube sauber ab;
      (b) historische `v3`/`v5`/`v6`/`v7`-DB-Zeilen bleiben lesbar und retry-fähig;
      alle benannten obsoleten Dateien sind entfernt; Desktop-only UI-Prüfung auf
      `/search` und `/movies` (Suche + direkter Download-Button per Maus &
      Tastatur) ohne Konsolenfehler.

- [x] **A5.3 — Transport-Umzug nach `src/transports/` abschließen & Monolithen aufteilen (`ytdlp.ts`, `newznab.ts`, Settings/Setup-UI).**
      Voraussetzung: `A3.3` + `A5.2`. Owner: neu `src/transports/`
      (`dispatch.ts`, `mp4.ts`, `hls.ts`, `hls-downloader.ts`, `youtube.ts`),
      `src/server/ytdlp.ts` (1.052 LOC), `src/server/source-download.ts`,
      `src/providers/*` (Restauflösung), `src/services/newznab.ts` (908 LOC),
      `src/app/settings/page.tsx` (880 LOC), `src/app/settings/youtube-settings.tsx`
      (825 LOC), `src/app/setup/page.tsx` (799 LOC), `docs/architecture.md`.
      **Umsetzung:**
      1. **Transport-Achse finalisieren:** Alle 3 Transport-Adapter aus
         `src/providers/{mediathek,hls,youtube}/download.ts`, die Rest-Hilfe
         `src/providers/mediathek/programme.ts` (sofern noch vorhanden) und den
         Dispatch aus `src/server/source-download.ts` nach `src/transports/`
         überführen; das damit vollständig geleerte Altverzeichnis `src/providers/`
         entfernen.
      2. `src/server/ytdlp.ts` trennen in `src/server/ytdlp-binary.ts`,
         `src/transports/hls-downloader.ts` und `src/sources/youtube/metadata.ts`.
      3. `src/services/newznab.ts` trennen in `src/services/release-title.ts`
         (Release-Namensformatierung, Sprach-/Qualitätstags) und
         `src/services/newznab-xml.ts` (RSS/XML-Serialisierung, Kategorien,
         Pagination).
      4. `settings/page.tsx` und `setup/page.tsx` in klar getrennte
         Abschnitts-Karten (Katalog & Sync, Arr-Bestand & Sync, Downloads &
         Worker, Sprachpolitik, Systemstatus) gliedern; obsolete Optionen
         (`download.enableHLS` im Frontend) entfernen.
      **Abnahme:** `src/providers/`, `src/server/ytdlp.ts` und der alte
      `src/services/newznab.ts`-Monolith sind durch die benannten fokussierten
      Module abgelöst; `npm run lint`, `npm run format:check`, `npm run typecheck`,
      `npm test`, `npm run build` grün; Desktop-only UI-Prüfung
      (`pingufunk-visual-qa`) auf `/settings`, `/setup`, `/search`, `/movies`,
      `/shows`, `/downloads` und `/logs` (Navigation, Formular-Speichern &
      Fehlerzustand per Maus + Tastatur) ohne Konsolenfehler.

- [ ] **A5.5 — Vollständige Newznab-Kategorie- & ISO-639-Sprachen-Taxonomie sowie Schema-Vorbereitung (`ArrSeries`, `SourceEnrichment`).**
      Voraussetzung: `A4.3`, `A5.1`, `A5.2`, `A5.3` (alle erfüllt; sofort
      startbar). Owner: neu `src/lib/newznab-taxonomy.ts`, neu
      `src/lib/languages.ts`, `src/lib/language-policy.ts`,
      `src/services/language-editions.ts`, `src/services/release-title.ts`,
      `src/services/newznab-xml.ts`, `src/app/api/newznab/route.ts` (nur
      `<caps>`-Quelle), `src/sources/*`, `src/server/audio-language.ts`,
      `src/services/sonarr-metadata.ts`, `src/inventory/types.ts`,
      `src/inventory/sync.ts`, `src/inventory/store.ts`,
      `src/metadata/types.ts`, `src/types/index.ts`, `prisma/schema.prisma`,
      `prisma/legacy/sqlite/schema.prisma`, `prisma/migrations/`,
      `prisma/legacy/sqlite/migrations/`, `scripts/check-postgresql-schema.mjs`,
      `scripts/sqlite-schema.mjs`, `src/lib/db-schema.test.ts`,
      `docs/architecture.md`.
      **Nutzerentscheidung (2026-12-05):** Vollständige standardisierte
      Newznab-/Prowlarr-Kategorieliste und vollständige ISO-639-/Arr-Sprachenliste
      als einzige, kanonische Datenquelle implementieren — unabhängig davon,
      welche Kategorien oder Sprachen heute aktiv durch Downloadquellen befüllt
      werden.
      **Umsetzung:**
      1. **Vollständige Newznab-/Torznab-Kategorie-Taxonomie (`src/lib/newznab-taxonomy.ts`):**
         - Komplette standardisierte Newznab-Kategorie-Hierarchie als Single
           Source of Truth definieren: `1000` Console (`1010`–`1180`), `2000`
           Movies (`2010` Foreign, `2020` Other, `2030` SD, `2040` HD, `2045`
           UHD, `2050` BluRay, `2060` 3D, `2070` DVD, `2080` WEB-DL, `2090`
           x265), `3000` Audio (`3010` MP3, `3020` Video, `3030` Audiobook,
           `3040` Lossless, `3050` Other, `3060` Foreign), `4000` PC
           (`4010`–`4070`), `5000` TV (`5010` WEB-DL, `5020` Foreign, `5030`
           SD, `5040` HD, `5045` UHD, `5050` Other, `5060` Sport, `5070` Anime,
           `5080` Documentary, `5090` x265), `6000` XXX (`6010`–`6090`), `7000`
           Books (`7010`–`7060`), `8000` Other (`8010`–`8020`).
         - Reine Hilfsfunktionen für Parent↔Child-Auflösung
           (`expandCategoryIds`, `matchesRequestedCategories`,
           `resolveMediaCategories`, `classifyCategoryScope`), ohne versteckte
           Seiteneffekte.
         - **Genau eine `<caps>`-Quelle & saubere TV-/Film-Kategorien:** Tote
           `getCapabilitiesXml()`-Kopie (`newznab-xml.ts:556-597`) und das
           hartkodierte `<caps>` in `route.ts:132-152` durch einen einzigen
           Renderer aus `newznab-taxonomy.ts` ablösen; TV-Kategorie-Verschmutzung
           in `newznab-xml.ts:319-330` entfernen (TV-Releases senden niemals
           `2000`/`2030`/`2040`, Auflösung mappt exakt auf `5030`/`5040`/`5045`
           + `5010` WEB-DL bzw. `2030`/`2040`/`2045` + `2080` WEB-DL; Anime
           `5070`, Documentary `5080`, Sport `5060`, Foreign `5020`/`2010`
           sofern faktisch belegt).
      2. **Vollständige ISO-639-/Arr-/Newznab-Sprachenliste (`src/lib/languages.ts`):**
         - Komplette standardisierte Sprach-Registry mit ISO 639-1 (2-stellig),
           ISO 639-2/B & 639-2/T (3-stellig), BCP-47-Normalisierung
           (`de-DE`/`de_AT` → `deu`), englischem Newznab-/Arr-Namen, deutschem
           UI-Namen, Release-Titel-Tag und FFmpeg-Tag (vollständige
           ISO-639-Abdeckung aller Sonarr-/Radarr-/Prowlarr- und europäischen/
           internationalen Sprachen inkl. `de/deu/ger`, `en/eng`, `fr/fra/fre`,
           `it/ita`, `es/spa`, `nl/nld/dut`, `pl/pol`, `pt/por`, `ja/jpn`,
           `ko/kor`, `zh/zho/chi`, `ru/rus`, `sv/swe`, `da/dan`, `no/nor`,
           `fi/fin`, `cs/ces/cze`, `tr/tur`, `ar/ara`, `uk/ukr`, `hu/hun`,
           `ro/ron/rum`, `el/ell/gre`, `he/heb`, `hi/hin`, `hr/hrv`,
           `sk/slk/slo`, `sl/slv`, `bg/bul`, `sr/srp`, `ca/cat`, `eu/eus/baq`,
           `gl/glg`, `rm/roh`, `lb/ltz`, `multi/MULTi`, `und/Unknown` usw.).
         - Alle Sprach-Consumer (`language-policy.ts`, `language-editions.ts`,
           `release-title.ts`, `src/sources/*`, `src/server/audio-language.ts`)
           auf diese eine Registry umstellen: `applyLanguageEdition` bereinigt
           Quell-Sprachbehauptungen über `languages.ts` und gibt verifizierte
           Sprach-Tags (`GERMAN`, `ENGLISH`, `FRENCH`, `MULTi`, `OV`, …) streng
           faktenbasiert aus; bewährte Fail-Closed-Regel bleibt unverändert
           (kein Sprachtag ohne positive Quellen-Evidenz; Untertitel erzeugen
           niemals falsches `SUBBED`; Default-`LanguagePolicy` unverändert).
      3. **Append-only Schema-Ergänzungen für Protokoll-Metadaten (SQLite + PostgreSQL):**
         - `ArrSeries` ergänzen um `seriesType String @default("standard")`,
           `imdbId String?`, `tmdbId Int?`, `tvMazeId Int?`, `tvRageId Int?`
           (mit Indizes auf `imdbId`, `tmdbId`, `tvMazeId`, `tvRageId`) und in
           `src/services/sonarr-metadata.ts`, `src/inventory/types.ts`,
           `src/inventory/sync.ts` und `src/inventory/store.ts` (inkl.
           `findArrSeriesByExternalId`) aus Sonarr `/api/v3/series` übernehmen.
         - `SourceEnrichment` ergänzen um `subtitleLanguagesJson String?`
           (HLS-`bandwidthBps` bleibt schlank im bestehenden `extraJson`).
         - Append-only Migrationen in beiden Ketten (`prisma/migrations/` &
           `prisma/legacy/sqlite/migrations/`), Prisma-Clients über
           `node scripts/generate-database-clients.mjs` regenerieren;
           `SeriesLookupInput` (`src/metadata/types.ts`) sowie `TvSearchContext`
           und `TvdbData` (`src/types/index.ts`) sauber typisieren (keine
           `as any`-Casts); historische SQLite-Shapes in
           `scripts/sqlite-schema.mjs` erhalten, Parität in
           `scripts/check-postgresql-schema.mjs` und `src/lib/db-schema.test.ts`
           verifizieren.
      **Abnahme:** Kausale Tests (SQLite + PG 18) belegen: (a)
      `newznab-taxonomy.ts` löst Parent↔Child-Kategorien und Auflösungs-/Typ-
      Mappings für alle Standardkategorien deterministisch auf; `t=caps` nutzt
      genau diese eine Quelle und TV-Items enthalten keine `2000`-Kategorien
      mehr; (b) `languages.ts` normalisiert ISO-639-1, ISO-639-2/B+T, BCP-47,
      Arr-/Newznab-Namen und FFmpeg-Codes konsistent bidirektional ohne
      Regressionen in `language-editions`/`audio-language`; (c) `ArrSeries`
      übernimmt `seriesType` und Fremd-IDs aus Sonarr-Fixtures;
      `validatePostgresqlStructure`, `checkSqliteSchema`, `db-schema.test.ts`,
      `npm run lint`, `npm run typecheck`, `npm test` grün.

- [ ] **A5.6 — Vollständiges, performantes Newznab-/RSS-Protokoll, XML-Fehler, optionaler Secret-`apikey` & zustandsloses `t=get`.**
      Voraussetzung: `A5.5`. Owner: neu `src/lib/api-key-auth.ts`,
      `src/lib/settings-redaction.ts`, `src/lib/credential-settings.ts`,
      `src/app/api/settings/route.ts`, `src/services/newznab-xml.ts`,
      `src/services/release-title.ts`, `src/services/nzb-release.ts`,
      `src/metadata/series.ts`, `src/app/api/newznab/route.ts`,
      `src/app/api/newznab/api/route.ts`,
      `src/app/api/newznab/fake_nzb_download/route.ts`,
      `src/services/mediathek.ts`, `src/services/sonarr-rss.ts`,
      `src/app/api/newznab/route.test.ts`, `src/services/arte-consumer.test.ts`,
      `src/services/radarr-provider.test.ts`, `scripts/arr-test-provider.mjs`,
      `scripts/media-container-contract.mjs`, `docs/architecture.md`.
      **Umsetzung:**
      1. **Vollständige `<caps>`-Parameter, Mixed-Category-Routing & `cat=`-Filtering:**
         - `t=caps` deklariert vollständiges `<server>`, `<limits max="5000" default="100"/>`,
           `<registration available="no" open="no"/>`, `<searching>` (`search`
           mit `q`, `tv-search` mit `q,tvdbid,imdbid,tmdbid,tvmazeid,rid,season,ep`,
           `movie-search` mit `q,imdbid,tmdbid,year,genre`, `audio-search` /
           `book-search` ehrlich als `available="no"`) und den kompletten
           `<categories>`-Baum aus `newznab-taxonomy.ts`.
         - Alle beworbenen Suchparameter tatsächlich auswerten: `tvsearch` parst
           und löst neben `tvdbid` auch `imdbid` (mit/ohne `tt`-Präfix wie in
           `movie-search-context.ts`), `tmdbid`, `tvmazeid` und `rid` (über
           `findArrSeriesByExternalId` / `src/metadata/series.ts`) auf; `movie`
           akzeptiert und validiert `genre` sauber statt abzubrechen; Standard-
           Parameter `extended=0|1`, `attrs=...` und `o=xml` werden sauber
           akzeptiert (unbekanntes `o` → XML `<error code="201"/>`).
         - **Mixed-Category-Routing (`t=search&cat=2000,5000`) & Kategorie-Isolation:**
           Route in `newznab/route.ts:179` bedient bei kombinierten Film-+TV-
           Kategorien (Prowlarr!) beide Domänen gemeinsam statt TV zu verwerfen;
           jede Anfrage mit `cat=` filtert Ergebnisse exakt über
           `matchesRequestedCategories` (z. B. `cat=5040` → nur HD-TV,
           `cat=2045` → nur UHD-Filme, unbefüllte Kategorien wie `cat=3000`/
           `7000` liefern ehrlich leeres XML `total="0"` ohne TV-/Film-Leak;
           `t=music`/`t=book` liefern XML `<error code="203"/>`).
      2. **Vollständige `<newznab:attr>`-Attribute, HLS-Größenschätzung & Daily-Shows:**
         - Konsistente Ausgabe aller faktisch vorhandenen Newznab-Attribute auf
           TV-, Film- und generischen Items: `category`, `size`, `guid`,
           `language` (aus `languages.ts`), `subs` (sofern vorhanden), `tvdbid`,
           `season`, `episode` (endlich auch auf gematchten TV-Items in
           `newznab-xml.ts:50-66`!), `tvairdate`, `tmdbid`, `imdb` (numerisch
           ohne `tt`, Newznab-Standard) + `imdbid` (`tt...`), `tvmazeid`,
           `rageid`, `year`, `resolution`/`video`, `audio`, `usenetdate`,
           `files`, `poster` — niemals erfundene Werte.
         - **Keine `<enclosure length="0">`-Falle für HLS/YouTube:** Bei
           unbekannter Bytegröße (`size === 0`) deterministische, realistische
           Größenschätzung aus `SourceEnrichment.extraJson.bandwidthBps × duration`
           oder Fallback `duration × auflösungsabhängige Standard-Bitrate`
           (z. B. `2160p`/`1080p`/`720p`/`576p`/`480p`) für `enclosure.length`
           und `<newznab:attr name="size">`, damit Standard-Quality-Definitions
           in Sonarr/Radarr ohne `minSize: 0`-Workaround greifen.
         - Daily-Titel (`Show.yyyy-MM-dd...`) zusätzlich bei
           `ArrSeries.seriesType === "daily"` erzeugen, nicht nur bei
           `seasonNumber > 1950` (`newznab-xml.ts:296`).
      3. **Newznab-XML-Fehlercodes & optionaler Secret-`apikey`:**
         - Alle Fehlerantworten von `/api/newznab`, `/api/newznab/api` und
           `/api/newznab/fake_nzb_download` liefern standardkonformes
           Newznab-XML (`<?xml version="1.0" encoding="UTF-8"?><error code="..." description="..."/>`
           mit `Content-Type: application/xml; charset=utf-8`):
           - `HTTP 200` + `<error code="100|200|201|202|203|300" .../>` für
             Protokoll-, Auth-, Parameter- und Not-Found-Fehler (`100`
             Credentials/API-Key, `200` fehlender Parameter, `201` ungültiger
             Parameter, `202` unbekannte Funktion `t`, `203` Funktion nicht
             verfügbar, `300` unbekannte Release-ID), damit Sonarr/Radarr/
             Prowlarr (`NewznabRssParser.PreProcess`) den Fehlercode sauber
             auswerten können statt bei `4xx` abzubrechen.
           - `HTTP 503` + `<error code="900" description="..."/>` strikt bei
             echtem Totalausfall oder fehlkonfiguriertem API-Key-Secret
             (`CredentialConfigurationError` schlägt fail-closed fehl — niemals
             stiller Fallback auf ungeschützten Betrieb!).
         - Optionalen API-Key über `CREDENTIAL_ENV["api.pingufunk.key"] = "PINGUFUNK_API_KEY"`
           in `src/lib/settings-redaction.ts` + `credential-settings.ts`
           (`PINGUFUNK_API_KEY` / `PINGUFUNK_API_KEY_FILE` inkl. automatischer
           Log-Redaktion, UI-Maskierung und sauberem `credentialPresence`-Handling
           in `src/app/api/settings/route.ts`) sowie neuen Guard
           `src/lib/api-key-auth.ts` (zeitkonstanter Vergleich via
           `crypto.timingSafeEqual`, akzeptiert Query `apikey` oder Header
           `X-Api-Key`; ungesetzt = offen für volle Abwärtskompatibilität).
      4. **Kompakte, zustandslose NZB-URLs, `t=get`/`t=details` & seitenstabile RSS-Performance:**
         - Standard-Endpunkte `t=get&id=<token>` und `t=details&id=<token>`
           ergänzen; Enclosures nutzen standardkonform
           `/api/newznab?t=get&id=<token>` mit kompaktem, zustandslosem
           `deflateRaw`+`base64url`-Release-Token über das flache `JobSpec` aus
           `A5.2` (typisch 200–600 Zeichen, neustart- und
           `PINGUFUNK_WRITES_ENABLED=0`-fest, mit hartem Input-Limit ≤2.048
           Zeichen und `zlib.inflateRawSync(..., { maxOutputLength: 8192 })`
           gegen Deflate-Bomben sowie identischer URL-/Titel-/`JobSpec`- und
           `validateReleaseSource`-Prüfung über einen gemeinsamen Decoder für
           `t=get`, `/api/newznab/fake_nzb_download` und später `A5.8` `addurl`).
           **Gemeinsamer Consumer-Cutover:** `scripts/media-container-contract.mjs`,
           `scripts/arr-test-provider.mjs`, `src/services/arte-consumer.test.ts`,
           `src/services/radarr-provider.test.ts` und
           `src/app/api/newznab/route.test.ts` im selben Schritt auf die neue
           Enclosure-URL + XML-Fehler umstellen; bestehender
           `/api/newznab/fake_nzb_download`-Pfad bleibt für `?token=` und
           historische `?encodedUrl=...`-Links (inkl. `youtube-arr-smoke.mjs`)
           vollständig abwärtskompatibel; Alt-Strings `rundfunk-*.nzb` /
           `rundfunkarr-validation` auf `pingufunk-*` bereinigen; toten
           `movieOnly`-Validation-Zweig auflösen und Validation-RSS streng auf
           `offset === 0` bei TV-/Standard-RSS begrenzen (Film-RSS bleibt bei
           `total="0"` ehrlich leer; niemals Validation-Item bei `offset > 0`
           oder fremden Kategorien wie `cat=3000`).
         - Stabile kurzlebige RSS-Seiten-Snapshots (z. B. 60 s, begrenzte LRU,
           invalidiert bei Katalog-/Bestands-Sync sowie in
           `invalidateSettingConsumers` in `src/app/api/settings/route.ts`)
           über alle RSS-Modi (TV, Film, Mixed) für konsistente `offset > 0`-
           Pagination; NZB-URLs erst nach dem Slicing (`offset..offset+limit`)
           erzeugen und XML kompakt serialisieren (`renderOpts: { pretty: false }`).
      **Abnahme:** Kausale Protokoll- & Sicherheitstests (SQLite + PG 18) weisen
      nach: (a) `tvsearch` mit `imdbid`/`tmdbid`/`tvmazeid`/`rid` löst Serien
      korrekt auf, `t=search&cat=2000,5000` liefert Film + TV, `cat=5040`
      filtert exakt auf HD-TV; (b) gematchte TV- und Film-Items enthalten
      `episode`, `size`, `language`, `imdb` + `imdbid`, `tmdbid`, `tvdbid`;
      (c) HLS-Releases ohne Katalog-Bytegröße liefern realistische `length > 0`
      (Standard-Sonarr-/Radarr-Quality-Definitions bestehen ohne `minSize: 0`);
      (d) Fehlerfälle (`t=unknown`, ungültige Pagination, fehlender/falscher
      optionaler `apikey`, `t=get` mit ungültiger ID, Deflate-Bomben-Token)
      liefern valides Newznab-XML `<error code="..."/>` ohne Secret-Leak im Log;
      (e) `t=get&id=<token>` und `t=details&id=<token>` funktionieren zustandslos
      auch unter `PINGUFUNK_WRITES_ENABLED=0` mit URLs <2.000 Zeichen;
      (f) `offset > 0`-Pagination über TV-, Film- und Mixed-RSS liefert stabile
      Seiten ohne Neuberechnung; bestehende Tests in `route.test.ts` sind sauber
      auf das XML-Fehlerformat umgestellt.

- [ ] **A5.7 — SABnzbd-Queue-Steuerung, Live-Abbruch (`AbortSignal.any`), persistente Priorität/Pause & echte Status-/Diskspace-Metriken.**
      Voraussetzung: `A1.1`, `A5.2`, `A5.3` (alle erfüllt; sofort parallel zu
      `A5.5`/`A5.6` startbar). Owner: `src/services/sab-api.ts`,
      `src/services/download.ts`, `src/lib/download-read.ts`,
      `src/server/download-manager.ts`, `src/server/download-worker-state.ts`,
      `prisma/schema.prisma`, `prisma/legacy/sqlite/schema.prisma`,
      `prisma/migrations/`, `prisma/legacy/sqlite/migrations/`,
      `scripts/check-postgresql-schema.mjs`, `scripts/sqlite-schema.mjs`,
      `scripts/postgresql-preflight.mjs`, `scripts/postgresql-row-transform.mjs`,
      `scripts/postgresql-verify.mjs`, `src/lib/db-schema.test.ts`,
      `docs/architecture.md`.
      **Umsetzung:**
      1. **Persistente Priorität & pro-Job-Pause ohne Migrationsbruch (SQLite + PG):**
         - Append-only Spalte `priority Int @default(0)` an `Download` in beiden
           DB-Ketten (Prisma-Clients via `node scripts/generate-database-clients.mjs`
           regenerieren); da `Download` eines der 7 operativen Migrationsmodelle
           ist, `scripts/postgresql-preflight.mjs` (`sourceFieldContract.Download`),
           `scripts/postgresql-row-transform.mjs` (Default `priority: 0n` für
           historische SQLite-Snapshots ohne `priority`-Spalte) und
           `scripts/sqlite-schema.mjs` (`knownShapes`/`validateSourceLedger`)
           gemeinsam aktualisieren, sodass ältere SQLite-Backups weiterhin
           verlustfrei nach PostgreSQL importierbar und verifizierbar bleiben!
         - Pro-Job-Pause über bestehende Spalte `Download.status = "paused"`
           (keine Extra-Spalte): in `download.ts` (`readDownloads("queue")`) und
           `download-read.ts` (`statuses.queue.Paused = "paused"`) einbinden;
           Queue und Worker sortieren aktive Jobs deterministisch nach
           `[{ priority: "desc" }, { createdAt: "asc" }, { id: "asc" }]` und
           überspringen `"paused"`-Jobs.
      2. **Echter Live-Abbruch laufender Transfers & Queue-Kommandos (KISS):**
         - Alle 3 Transport-Adapter (`mp4`, `hls`, `youtube`, `hls-downloader`,
           `ffmpeg`) respektieren `context.signal` bereits — in
           `download-worker-state.ts` & `download-manager.ts` pro aktivem Job
           einen `AbortController` (`activeControllers: Map<string, AbortController>`)
           plus `cancelledJobs: Set<string>` und globalen `queuePaused`-Zustand
           verwalten und `AbortSignal.any([lease.signal, jobController.signal])`
           an `transferSource` und `convertMp4ToMkv` übergeben. Ein gelöschter
           aktiver Job bricht Transfer/Subprozess sofort ab, bereinigt sein
           Staging-Verzeichnis und wird im `catch`/`finally` **nicht** mehr als
           `"failed"` zurückgeschrieben.
         - In `sab-api.ts` implementieren (inkl. SABnzbd-Komma-Listen bis max.
           100 IDs bei `value=id1,id2,...` für Sonarr-/Radarr-Bulk-Aktionen und
           SABnzbd-Prioritätsskala `-100` Default→`0`, `-2` Pause, `-1` Low,
           `0` Normal, `1` High, `2` Force):
           - `mode=queue&name=delete&value=<id1,id2|all>` (inkl. `del_files=1`,
             schützt via `writesEnabled()` und `UnsafeDownloadPathError`; räumt
             nach `fs.unlink` auch das leere Job-Verzeichnis non-rekursiv auf)
           - `mode=queue&name=pause&value=<id1,id2>` (ohne `value` = globale
             Pause), `mode=queue&name=resume&value=<id1,id2>` (ohne `value` =
             globales Resume), `mode=queue&name=priority&value=<id>&value2=<prio>`,
             `mode=queue&name=change_cat&value=<id>&value2=<cat>`
           - Globales `mode=pause` & `mode=resume` (setzt `queuePaused` und
             stößt bei `resume` `triggerDownloadProcessing()` an)
           - `mode=history&name=delete&value=<id1,id2|all>` (inkl. `del_files=1`
             + non-rekursiver Bereinigung leerer Job-Verzeichnisse).
      3. **Echte `fullstatus`-/Queue-Metriken & Dateisystem-Diskspace:**
         - `mode=fullstatus`, `mode=status` und `mode=qstatus` liefern reale
           Live-Werte aus `getQueue()` + Worker-State (`state`: `"Downloading"`
           | `"Paused"` | `"Idle"`, `paused`, `speed`, `kbpersec`, `mb`,
           `mbleft`, `noofslots`, `have_warnings: "0"`) statt harter Nullen.
         - Echte Speicherplatz-Abfrage per `fs.statfs` auf Download- und
           Temp-Pfad (`diskspace1`, `diskspace2`, `diskspacetotal1`,
           `diskspacetotal2` in GB, defensiver Fallback bei `statfs`-Fehler).
         - `getQueue()` liefert dieselben Top-Level-Felder (`paused`, `speed`,
           `kbpersec`, `mb`, `mbleft`, `diskspace1`, `diskspace2`,
           `diskspacetotal1`, `diskspacetotal2`, `status`) neben `slots` und
           bestehender Pagination (`noofslots`, `noofslots_total`, `start`,
           `limit`).
      **Abnahme:** Kausale Tests auf disposable SQLite + PG 18 belegen: (a)
      `mode=queue&name=delete&value=<id>` bricht einen laufenden Download
      nachweislich ab, löscht die Temp-Datei, entfernt den Slot und erzeugt
      keinen nachträglichen `"failed"`-Eintrag; (b) `pause`/`resume`/`priority`/
      `change_cat` sowie globales `mode=pause`/`resume` und
      `history&name=delete&value=all` wirken persistent auf Queue-Reihenfolge
      und Verarbeitung; (c) historischer SQLite-Snapshot ohne `priority`-Spalte
      migriert und verifiziert weiterhin sauber via `postgresql-import.mjs` nach
      PostgreSQL (`validatePostgresqlStructure`, `checkSqliteSchema`,
      `db-schema.test.ts` grün); (d) `fullstatus`, `status`, `qstatus` und
      `queue` liefern während aktivem Download reale Live-Metriken und valide
      `diskspace*`-Werte.

- [ ] **A5.8 — SABnzbd-Ingress (`multipart/form-data`, `gzip`, SSRF-sicheres `addurl`, `get_cats`, dynamische Kategorien, NZB-1.1 & Fehlerformat).**
      Voraussetzung: `A5.6`, `A5.7`. Owner: `src/services/sab-api.ts`,
      `src/services/download.ts`, `src/lib/enqueue-request.ts`,
      `src/services/nzb-release.ts`, `src/lib/api-key-auth.ts`,
      `src/lib/settings-schema.ts`, `src/app/api/route.ts`,
      `src/app/api/download/route.ts`, `docs/architecture.md`.
      **Umsetzung:**
      1. **Echtes `multipart/form-data`-, Form- & `gzip`-Parsing für `addfile`:**
         - `enqueue-request.ts` & `sab-api.ts` parsen `multipart/form-data`,
           `application/x-www-form-urlencoded` und rohes `application/x-nzb`
           strukturiert statt Regex über rohe Multipart-Boundaries: `mode`,
           `cat`, `nzbname`, `priority`, `pp` und `apikey` werden sowohl aus
           Query-Parametern **als auch** aus Form-Feldern akzeptiert (Query und
           Form dürfen nicht widersprüchlich kollidieren); `nzbname` überschreibt
           optional den Job-Titel sicher unter `validateReleaseTitle`.
         - Optionales `Content-Encoding: gzip` wird unter strengem
           dekomprimiertem Byte-Limit (`MAX_NZB_BYTES` via Streaming-`Gunzip`,
           Schutz vor Gzip-Bomben) akzeptiert; bestehende `MAX_NZB_BYTES`-,
           Timeout- und `EnqueueIntent`-Idempotenz-Grenzen
           (`tests/integration/enqueue-runtime.test.ts`, unveränderter
           Payload-Hash bei Standard-Priorität `0`) bleiben vollständig erhalten.
      2. **SSRF-sicheres, netzwerkfreies `mode=addurl` (`GET` & `POST`):**
         - `mode=addurl` (Parameter `name=<url>`, optional `cat`, `nzbname`,
           `priority`) akzeptiert ausschließlich Pingufunks eigene NZB-URLs
           (`/api/newznab?t=get&id=...`, `/api/newznab/api?t=get&id=...` oder
           `/api/newznab/fake_nzb_download?...`, Origin strikt abgeglichen
           gegen `PINGUFUNK_PUBLIC_URL` bzw. Request-Origin) und dekodiert das
           Release **direkt in-process** über den gemeinsamen Decoder aus `A5.6`
           — **ohne** eigenen HTTP-`fetch()` (null SSRF-Angriffsfläche, kein
           Self-Deadlock hinter Reverse-Proxys!).
      3. **`mode=get_cats`, dynamische Kategorien, NZB-1.1 & SAB-Fehlerformat:**
         - `mode=get_cats` implementieren; `mode=get_config` liefert dynamisch
           Standard- plus benutzerdefinierte Kategorien: neues Setting
           `download.categories` in `settings-schema.ts` mit striktem
           `category-list`-Validator über `validateCategory()` aus
           `src/lib/download-paths.ts` (max. 32 Einträge, kein Path-Traversal)
           ergänzt um aktive Queue-/History-Kategorien, sodass eigene
           Arr-Kategorien keine Health-Warnings auslösen.
         - Alle Fehlerantworten in `sab-api.ts` auf SABnzbds konsistentes
           Format `{ status: false, error: "..." }` vereinheitlichen,
           SAB-Priorität `-100` (Sonarr-/Radarr-Default) sauber auf `0`
           normalisieren und den optionalen API-Key-Guard aus
           `src/lib/api-key-auth.ts` (Query `apikey`, Form-Feld `apikey` oder
           Header `X-Api-Key`) anbinden.
         - Vollständige NZB-1.1-`<head><meta>`-Unterstützung (`title`,
           `category`, `language` zusätzlich zu `pingufunk-media-expectations`)
           beim Generieren und Parsen in `nzb-release.ts` ohne Bruch historischer
           NZBs.
      **Abnahme:** Kausale Tests (SQLite + PG 18) weisen nach: (a) `POST /api`
      mit `mode=addfile`, `cat`, `priority` (inkl. Sonarr-Default `-100 → 0`),
      `nzbname` und NZB-Upload im `multipart/form-data`-Body (sowie
      `application/x-www-form-urlencoded`, `Content-Encoding: gzip` + Ablehnung
      einer Gzip-Bombe > `MAX_NZB_BYTES`, Konflikt zwischen Query & Form sowie
      rohem `application/x-nzb`) enqueuet sauber ohne Bruch von
      `enqueue-runtime.test.ts`; (b) `mode=addurl` verarbeitet eigene
      Pingufunk-NZB-URLs/`t=get`-Tokens in-process (0 ausgehende HTTP-Calls)
      und lehnt fremde/Loopback-/Private-IP-URLs ab (SSRF-Test); (c)
      `mode=get_cats` und `mode=get_config` spiegeln konfigurierte
      (`download.categories` mit Path-Traversal-Ablehnung) und genutzte
      Kategorien wider; (d) alle Fehlerpfade inkl. falschem oder
      fehlkonfiguriertem optionalem `apikey` (fail-closed, ohne Secret-Leak im
      Log) liefern `{ status: false, error }`; (e) NZB-1.1-Roundtrip erhält
      `title`, `category`, `language` und `job_spec_v1`; Inline-Verträge
      (Gzip-/Deflate-Limits, fail-closed Auth, Prioritäts-Mapping,
      Cancellation-Guard) sind knapp auf Englisch dokumentiert (`pingufunk-inline-doc`).

- [ ] **A5.4 — Abschluss-Vertragstests (SQLite + PG 18) & neue Produkt-README (DE/EN, ehem. `P18.1`).**
      Voraussetzung: `A5.1`, `A5.2`, `A5.3`, `A5.5`, `A5.6`, `A5.7`, `A5.8`.
      Owner: `tests/`, `README.md`, `README.de.md`, `docs/architecture.md`.
      **Zwischenstand (2026-12-05):** Basis-Vertragstests (SQLite + PostgreSQL
      18), Desktop-Visual-QA über alle 7 geänderten Routen, neue zweisprachige
      Produkt-README (`README.md` EN + `README.de.md` DE), aktualisierte
      `docs/architecture.md` sowie Forgejo-CI (`ci.yml` Lauf `#54` auf
      `29eca4d`: `checks`, `postgresql-integration` und `container`) waren für
      `A5.1`–`A5.3` bereits grün. **Offene Restpunkte vor `[x]`:** Umsetzung
      und Verifikation von `A5.5`–`A5.8`, anschließender grüner Abschlusslauf
      von `ci.yml` sowie ausdrückliche Dispatch-Freigabe bzw. Lauf von
      `.forgejo/workflows/integration.yml` (`workflow_dispatch`, Extended
      Integration).
      **Umsetzung:**
      1. Komplette Vertrags-Testsuite über alle 4 Säulen prüfen (`src/metadata/`
         + `ArrInventory` → lokaler `CatalogueStore` + 5 Sendermodule +
         `SourceEnrichment` + Demand-Driven Worker → lineare Matching-Pipeline →
         vollständiges Newznab/RSS + Kategorie-/Sprachen-Taxonomie + vollständige
         SABnzbd-API → `JobSpec` → `src/transports/{mp4,hls,youtube}` →
         Audio-Tagging → Arr-Import-Diagnose) auf disposable SQLite und
         PostgreSQL 18, schlank nach `pingufunk-test-gates` ohne Mock-Ballast
         (inkl. Standard-Sonarr-/Radarr-Quality-Definitions ohne `minSize: 0`-
         Workaround).
      2. Forgejo-CI (`ci.yml`) sowie den erweiterten Integrations-Workflow
         (`integration.yml`) gegen die neue Architektur vollständig grün laufen
         lassen.
      3. Eigenständige, aktuelle Pingufunk-README (Deutsch & Englisch gemäß
         `P18.1` / `CONTRIBUTING.md`) mit der neuen 4-Säulen-Architektur
         (lokaler Katalog, Sendermodule, Arr-Bestands-Snapshot, SQLite &
         PostgreSQL, parallele Worker, klare RundfunkArr-Attribution) sowie
         aktualisierter `docs/architecture.md` fertigstellen.
      **Abnahme:** Alle Forgejo-CI-Gates (Checks, PG-Integration, Container-Smoke,
      Extended Integration) sind grün; READMEs enthalten keine veralteten
      Pfade/Flags/Screenshots und keine privaten Infrastrukturdaten.

---

## Phase 6 — Separater Homelab- & Betriebs-Abschluss (nur nach eigener Freigabe)

> Diese Phase berührt Live-Dienste, Container-Rollout und echte Medien/Arr-Instanzen.
> Keine Ausführung im Rahmen von Code-Aufträgen ohne ausdrückliche separate
> Nutzerfreigabe je Schritt.

- [ ] **A6.1 — Kontrollierter Homelab-Rollout & offene Live-Einzelpunkte aus Chat 2 abhaken.**
      Voraussetzung: Freigegebener, grüner Forgejo-`main`-Release-Stand +
      ausdrückliche Betriebs-Freigabe. Owner: Homelab-Deployment (Portainer /
      Swarm), Sonarr, Radarr, Prowlarr.
      **Offene Punkte (aus Chat 2 übernommen, nichts vergessen):**
      1. **Portainer GHCR-`denied`-Fehler klären:** Ursache finden, warum anonyme
         `docker pull`-Aufrufe auf den Swarm-Nodes funktionieren, Portainer beim
         GHCR-Tag-Abruf jedoch `denied` meldet (Registry-Auth-Konfiguration in
         Portainer vs. öffentliches GHCR-Paket).
      2. **Kontrollierter Rollout der neuen Pingufunk-Version** (Worker-Drain,
         Backup der aktiven DB, Migration, Start, Beobachtung des initialen
         Filmlisten-Syncs, Arr-Bestands-Syncs & Demand-Driven Enrichments in
         `/logs`, `/shows` und `/settings`).
      3. **Offene Einzel-Fälle verifizieren / aufräumen:**
         - 3 heruntergeladene *Der Usedom-Krimi*-Folgen (Sonarr-Mapping-Warnung)
         - Automatische RSS-Erkennung für *Schmale Schultern* und *Borowski und
           das Haus der Geister*
         - 4 verwaiste MKVs im Download-Ordner sowie unzugeordnete lokale Datei
           *Der Tote vom Straßenrand* (nur nach Rücksprache löschen/zuordnen)
         - Verwaisten BitSearch-Indexer-Eintrag in Prowlarr bei Bedarf bereinigen.
      **Abnahme:** Portainer zieht regulär das getestete GHCR-Image; Sonarr &
      Radarr laufen ohne 503-/Cooldown-Ereignisse gegen den lokalen Katalog und
      Bestands-Snapshot; alle benannten Altfälle sind geklärt oder bewusst
      abgeschlossen.

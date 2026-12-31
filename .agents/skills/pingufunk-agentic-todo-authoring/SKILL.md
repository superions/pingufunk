---
name: pingufunk-agentic-todo-authoring
description: Create, repair or consolidate executable phased Pingufunk TODOs from approved plans and raw findings. Use for code-anchored planning with preserved requirements, explicit owners, dependencies and acceptance; not for implementing or weakening an approved task contract.
---

# Pingufunk TODO-Authoring

Ein TODO ermöglicht den sofortigen Start beim ersten offenen Punkt ohne
erfundene Produktentscheidung. Deutsch gemäß `CONTRIBUTING.md`; Code,
Inline-Kommentare und Conventional Commits bleiben Englisch. Diese
Pingufunk-Adaption hat keine Myoxus-Tool- oder Host-Abhängigkeit.

## Quellen, Bestandsarchitektur-Inventar & Autorität

**Pflicht-Schritt 0 (vor jedem TODO-Entwurf):** Vor der ersten Checkbox die
tatsächliche Bestandsarchitektur im Scope inventarisieren — **nicht nur
Ordner/Import-DAG, sondern auch Betriebs- und Datenrealität**:

- `AGENTS.md`, [Architektur & Bestandsinvarianten](../../../docs/development/architecture.md),
  [Datenbankbetrieb](../../../docs/operations/database.md),
  [Reverse Proxy](../../../docs/operations/reverse-proxy.md), aktuelle
  Nutzerentscheidungen, vorhandene `todo/*.md`-Verträge, relevante Code-Owner
  (`src/`, `scripts/`, `prisma/`, `test-matrix/`, `docs/`) sowie reale
  Bestandsdaten (`data/rulesets.json`, `data/shows.json`) und belegte
  Reviewbefunde vollständig prüfen.
- Quantitative Betriebsinvarianten prüfen und bei Lücken oder Änderungen
  verbindlich in `docs/development/architecture.md` / `docs/operations/database.md`
  fortschreiben (Tabellengrößen & Index-Budgets wie `CatalogueItem` ~600k+
  Zeilen, `fillfactor = 80`/HOT-Schutz, Pool- & Timeout-Grenzen,
  `PINGUFUNK_AUTO_MIGRATE`- vs. Docker-`HEALTHCHECK`-Zeitfenster, reale
  Reverse-Proxy-/Netzwerklaufwerk-Verträge), damit dieses Wissen beim späteren
  Archivieren erledigter `todo/*.md`-Dateien niemals verloren geht.
- Vorhandene projektlokale Reviews und Verträge nutzen; keinen fremden privaten
  Bestand importieren. Upstream-Änderungen (RundfunkArr) als Fakten prüfen,
  nicht als Erlaubnis zum Scopewechsel.

Vor Konsolidierung jede gültige Anforderung einer gemeinsamen Leitlinie oder
konkreten Checkbox zuordnen. Nur belegte erledigte/veraltete oder vom Nutzer
verworfene Arbeit entfernen. Nicht ausgeführte Arbeit bleibt offen, auch wenn
Analyse oder Charakterisierungstest bereits fertig sind.

## Lebenszyklus & Status aktiver Verträge

- Jeder Phasenvertrag unter `todo/` trägt am Dokumentkopf einen eindeutigen
  Status-Banner (`Status: AKTIV`, `Status: GEPLANT (Nachfolgevertrag nach …)`
  oder `Status: ABGESCHLOSSEN`), damit zu keinem Zeitpunkt mehrere Verträge
  gleichzeitig beanspruchen, der aktive Vertrag zu sein.
- Genau **ein** Vertrag ist `AKTIV`. Wird ein umfassender Folgevertrag erstellt,
  während ein anderer Vertrag gerade umgesetzt wird, erhält der neue Vertrag
  `Status: GEPLANT (Nachfolgevertrag nach todo/<vorgänger>.md)` und berührt
  weder den laufenden Vertrag noch dessen offene Arbeitsbaum-Änderungen.
- Der Übergang `GEPLANT` → `AKTIV` → `ABGESCHLOSSEN` (inkl. Schließen des
  Vorgängers und Aktualisierung von `AGENTS.md`) gehört immer in eine
  **getrackte Abschluss- bzw. Aktivierungs-Checkbox**, niemals in ungetrackte
  Abschlussprosa.
- Kein Metaindex, Ledger, Done-Archiv oder konkurrierender Zweitplan.

## Phasen, Granularität & KISS-Vertrag

- Gemeinsame Nutzerentscheidungen, Sicherheits-/Erhaltungsregeln,
  Architektur-/Größenleitplanken und Abnahmepolitik einmal vor den Phasen.
  Danach eine kompakte Phasen-/Abhängigkeitsübersicht und die geordnete
  Checkboxliste als einziger ausführbarer Vertrag; **keine** Pflichtoperation
  (auch kein Closeout oder Statuswechsel) in ungetrackter Abschlussprosa.
- Phasen nach unabhängig beurteilbarem Ergebnis und primärem Code-Owner
  schneiden; Abhängigkeiten vor dem Ergebnis nennen. Paket-IDs eindeutig und
  stabil halten (z. B. `E1.1`, `E2.3`). Keine reine Ordnertaxonomie.
- **Granularität, Scope-Disziplin & KISS:**
  - **Bugfixes/Härtung und Feature-Ausbau trennen:** Keine Monolith-Verträge,
    die Fehlerbehebung und breiten Feature-Ausbau in dutzenden Paketen mischen.
    Kompakte, thematisch geschlossene Verträge schneiden (Richtwert **~3–8
    Pakete** pro Vertrag, einzeln abnehmbar und ausrollbar).
  - **Caller-Nachweis vor Ausbau (0-Caller-Regel):** Für jeden Audit-Befund
    zuerst echte Produktions-Aufrufer im Code prüfen. Hat ein bemängeltes Feld,
    Typ-Mitglied oder Branch **0 reale Aufrufer**, ist die Standardlösung
    **Entfernen (KISS)** — niemals ein neuer Index oder ein neues Subsystem.
  - **Harte Migrations- & Subsystem-Umbau-Sperre:** Schema-Migrationen auf
    großen/heißen Tabellen (`CatalogueItem`, `Download`, `ArrEpisode`) und
    Subsystem-Rewrites sind standardmäßig **unzulässig**, solange eine reine
    Code-Lösung möglich ist, und dürfen niemals still als Notlösung während
    eines TODO-Reviews entstehen. Ist eine Migration unvermeidbar, verlangt sie
    ein explizites **Nutzer-Entscheidungsgate** mit belastbarer Rechnung
    (Warum kein reiner Code-Fix, Lock-Art, geschätzte Backfill-/Index-Dauer auf
    ~600k+ Zeilen, Index-/WAL-Wachstum, Verträglichkeit mit
    `PINGUFUNK_AUTO_MIGRATE`, Docker-`HEALTHCHECK` & `statement_timeout`,
    Rollback-Grenze).
  - Jede Checkbox ist genau **ein** kohärentes, buildbares, eigenständig
    verifizierbares Arbeitspaket (Zielgröße: ein sauberer Commit/Checkpoint,
    keine Sammel-Mega-Aufgaben und keine File-/Screenshot-Mikroaufgaben ohne
    Produktresultat). **Schneide-Heuristik:** Sobald eine Checkbox mehr als eine
    unabhängige Domäne/Schicht vermischt, mehrere Monolithen bündelt oder
    deutlich über ~15–20 Produktionsdateien umfasst, sauber in separate, einzeln
    grün baubare Pakete teilen. Shared Abstraktionen und Registries erst
    gemeinsam mit ihren realen Consumern einführen — keine spekulativen
    Frameworks ohne konkreten Abnehmer.
- Jede Checkbox nennt verbindlich:
  1. **Abhängigkeit** (oder „keine — sofort parallel startbar“),
  2. **Zielowner & betroffene Dateien/Symbole** (gegen die reale Codebasis verifiziert),
  3. **Umsetzung** in konkreter Abhängigkeitsfolge (Producer + Consumer zusammen),
  4. **Erhaltener Vertrag & Ausschlüsse** (inkl. obsoleter Zweige, die entfernt werden),
  5. **Binäre Abnahme & Gates** (kausale Tests, `test-matrix/`, Doku-Owner).
- **Architektur-, Bundle- & Plattform-Leitplanken beim Planen prüfen:**
  - 4-Säulen-Grenzen (`scripts/tooling/verify-architecture-boundaries.mjs`),
    Knip 6, geschützte Container-Skriptpfade (`PROTECTED_RUNTIME_SCRIPTS` in
    `scripts/tooling/forbid-legacy-tooling.mjs`), ~450-LOC-Richtgrenze für
    Produktionsdateien (Hotspots vor Ausbau schneiden; legitime Datentabellen
    oder zusammenhängende Binär-/Stream-Parser ggf. ehrlich benennen statt
    unerfüllbare Pauschalgrenzen zu behaupten) und Dual-Backend-Parität
    (SQLite & PostgreSQL 18 gleichwertig).
  - **Next.js Server-/Client-Bundle-Grenze:** Niemals ein Modul mit Node-APIs
    (`node:fs`, `node:crypto`, Prisma, `logger.ts`, Server-Secrets,
    `sourceModules`) transitiv in `"use client"`-Dateien oder client-importierte
    Module (`settings-schema.ts`, `sources/types.ts`) hineinziehen — reine
    Client-Metadaten strikt in Node-freien Modulen trennen.
  - **CI-Scope- & Test-Matrix-Kopplung:** Bei Datei-Verschiebungen, neuen
    Vitest-Projekten oder neuen Doku-/Lint-Suites stets alle gekoppelten
    Infrastruktur-Owner mitplanen (`scripts/ci-detect-scope.mjs`,
    `scripts/test/vitest-isolation-partition.mjs`,
    `scripts/test/audit-test-quality.mjs`, `test-matrix/domains/*.json`,
    `test-matrix/runtime-budgets.json`, `scripts/test/verify-matrix-self-check.mjs`,
    `scripts/test/verify-ci-workflows.mjs`).
  - **Keine Vorab-Doku für ungebaute Verträge:** Ein unabhängig/parallel
    laufender Doku-Track darf ausschließlich bereits ausgelieferte Verträge
    dokumentieren — niemals Env-Vars, Vitest-Projekte oder Registries aus noch
    offenen Phasen.
  - Ein gemeinsamer Contract-Cutover bewegt Producer und Consumer zusammen;
    Zwischenstände dürfen niemals kaputte Starts oder inkompatible Interfaces
    als erledigt hinterlassen.
  - Jeden Operations-, Entscheidungs- oder Freigabestopp explizit in der
    betroffenen Checkbox markieren. Ungeklärte Defaults, externe API-Zusagen
    oder Datenmigrationen sind explizite Entscheidungsgates, kein vages „ggf.“.
    Planfreigabe ist niemals Produktions-Deployment-, Live-Grab-,
    Migrations- oder Release-Freigabe.
  - Eigenständige Dokumentations- und Betriebshärtungsphasen sind vollwertige
    Produktresultate, wenn sie konkrete Zielowner, Code-Synchronität und
    prüfbare Drift-/Link-Abnahmen tragen.

## Zyklisches Authoring-Review (vor Übergabe Pflicht, max. 4 Zyklen)

Jedes neu erstellte oder wesentlich geänderte TODO wird vor Abschluss zyklisch
gegen die reale Codebasis und Bestandsarchitektur geprüft und nachgebessert, bis
**0 offene P0/P1-Findings** vorliegen — gedeckelt auf **max. 4 Zyklen** (Ziel:
2–3; nur P0/P1 und echte funktionale P2 lösen einen weiteren Zyklus aus, niemals
Stil-Nitpicks; bleiben nach Zyklus 4 P0/P1 offen, **Stopp & Eskalation an den
Nutzer**). Rein lesende Code-, Daten-, Importgraph-, Lint-/Knip- und
Schema-Inspektion ist hierfür Pflicht; volle Produkt-Test-/Build-Gates laufen
erst bei der Umsetzung:

1. **Code-Anker & Bestandsdaten-Prüfung:** Existieren alle genannten Dateien,
   Symbole, Tabellen, `test-matrix/`-Suiten und geschützten Skriptpfade exakt
   so? Werden reale Bestandsdaten (`data/rulesets.json`, `data/shows.json`)
   gegen geplante Schema-/Validierungsänderungen geprüft? Kollidiert ein Schritt
   mit einem laufenden Vorgänger-TODO?
2. **Bestandsarchitektur, Datenphysik & Verhältnismäßigkeit:** Hält jeder
   Entwurf die quantitativen Invarianten aus `docs/development/architecture.md`
   und `docs/operations/database.md` ein (~600k+ Zeilen, Index-Budget,
   `fillfactor = 80`/HOT, Pool- & Timeout-Grenzen, `HEALTHCHECK`-Fenster,
   Reverse-Proxy-/Share-Topologie, reale Framework-Interna)? Wurden für jeden
   Befund echte Aufrufer nachgewiesen und ungefragte Migrationen/Rewrites
   ausgeschlossen?
3. **Abhängigkeits-DAG, Bundle- & Cutover-Sicherheit:** Ist der Paketgraph
   zyklenfrei? Werden Next.js-Client-Bundle-Grenzen, `ci-detect-scope.mjs`,
   `vitest-isolation-partition.mjs` und `verify-matrix-self-check.mjs`
   eingehalten? Kann jedes Paket eigenständig grün bauen und alle Gates bestehen?
4. **Granularität, KISS & Scope-Treue:** Keine zu groben Sammelpakete, keine
   Mikroaufgaben, keine Over-Engineering-Abstraktionen ohne Consumer, keine
   verlorene Anforderung aus dem Auftrag, keine Pflichtarbeit in ungetrackter
   Abschlussprosa.
5. **Abnahme-, Review-, Doku- & Gate-Schärfe:** Jede Checkbox kennzeichnet
   explizit, ob ein unabhängiges Code-Review erforderlich ist (Materialitäts-Gate),
   besitzt kausale Positiv- und Negativ-Abnahmen (keine selbstbestätigenden
   Mocks, keine bloßen Status-200-/Source-String-Checks), reale
   Pingufunk-Befehle (`./scripts/pf`, `test-matrix/`, `yarn`), korrekte
   Plattformgrenzen (aktive Host-/Nutzerregeln wie lokale Container-Verbote
   beachten; PG-Suites auf dafür freigegebenem Dev-Host/CI; UI desktop-only;
   temporäre Prüfreste entfernen) und integrierte Doku-Owner (inkl.
   Fortschreibung von `architecture.md`/`database.md` bei Architekturänderungen).

## Review, Gates und Status bei Umsetzung

- Volle Produktgates (`./scripts/pf test`, `./scripts/pf build`) bei **reinem
  TODO-Authoring** nicht ausführen; sie gehören zur Umsetzung der Pakete
  (rein lesende statische Inspektionen für das zyklische Review bleiben davon
  unberührt).
- **Code-Review vor Tests (materialitätsgesteuert, gedeckelt):**
  - _Marginale Pakete/Änderungen_ (reine Doku/Texte, kosmetische CSS-/Label-
    Tweaks, triviale 1-Datei-Fixes ohne Schema-, Security-, Protokoll-,
    Worker- oder Zustandsrisiko) benötigen keine separate Review-Schleife.
  - _Inhaltlich relevante Pakete_ (DB/Migrationen/Hot-Table-Queries,
    Security/Auth/Proxy/CSRF/SSRF/Secrets/Container,
    Matching/Newznab/SAB/Sender/Worker/Dateisystem/Resume, zustandsbehaftete
    UI/SSE/Dialoge/Auth, CI/Release/GHCR, mehrschichtige Refactors) erfordern
    **vor `[x]` und vor dem nächsten Paket** ein eigenständiges, kritisches
    Diff-Code-Review gegen Bestandsarchitektur, echte Aufrufer,
    Runtime-/Framework-Verhalten und Nebenwirkungen — **max. 3 Zyklen** (Ziel
    1–2; nur P0/P1/echte funktionale P2 zählen; bei offenem P0/P1 nach Zyklus 3
    sofortiger Stopp & Nutzer-Eskalation). Grüne Tests ersetzen kein
    Code-Review; selbstbestätigende Mocks sind als Review-Befund zu rügen.
- **Stop-on-Red-CI & Abschluss-Review:** Nach jedem Push auf `origin/main` muss
  CI grün bleiben — niemals weitere Pakete auf rote CI stapeln. Verträge mit
  inhaltlich relevanten Änderungen enthalten vor Vertrags-Closeout eine
  getrackte Abschluss-Review-Checkbox (max. **4 Zyklen** gesamt, danach
  Eskalation bei offenem P0/P1).
- Bei der Umsetzung ändert sich nur der Checkboxstatus (`[ ]` → `[x]`) und
  optional eine knappe Abschlussnotiz direkt am Punkt. Abhängigkeits-, Scope-
  oder Abnahmeänderungen erfordern einen autorisierten Replan; Konflikte
  stoppen den betroffenen Punkt — kein stilles Umdeuten.
- Erfüllt bedeutet: unveränderte binäre Abnahme bestanden, erforderliches
  Diff-Code-Review (sowie Inline-Doc-Review) mit 0 offenen P0/P1, relevante
  Gates und CI grün; ein späterer Befund öffnet den betroffenen Punkt erneut.
  Direkt auf `main` arbeiten und verifizierte Checkpoints direkt auf
  `origin/main` pushen (Nutzerentscheidung 2026-12-05; Topicbranch nur bei
  begründeter Ausnahme); niemals impliziter Upstream-PR oder Produktionsrollout.
- Beginn: erste offene Checkbox auf dem gewählten Abhängigkeitspfad; unabhängige
  Phasen/Tracks blockieren sich nicht allein durch ihre Reihenfolge im Dokument.
- Sibling-Skills bei Einsatz vorab lesen:
  [pingufunk-test-gates](../pingufunk-test-gates/SKILL.md),
  [pingufunk-dev-runtime](../pingufunk-dev-runtime/SKILL.md),
  [pingufunk-postgresql-migration](../pingufunk-postgresql-migration/SKILL.md),
  [pingufunk-visual-qa](../pingufunk-visual-qa/SKILL.md),
  [pingufunk-inline-doc](../pingufunk-inline-doc/SKILL.md),
  [pingufunk-dependency-review](../pingufunk-dependency-review/SKILL.md) und
  [pingufunk-container-release](../pingufunk-container-release/SKILL.md).

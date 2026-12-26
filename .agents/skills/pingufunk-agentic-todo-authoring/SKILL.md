---
name: pingufunk-agentic-todo-authoring
description: Create, repair or consolidate executable phased Pingufunk TODOs from approved plans and raw findings. Use for code-anchored planning with preserved requirements, explicit owners, dependencies and acceptance; not for implementing or weakening an approved task contract.
---

# Pingufunk TODO-Authoring

Ein TODO ermöglicht den sofortigen Start beim ersten offenen Punkt ohne
erfundene Produktentscheidung. Deutsch gemäß `CONTRIBUTING.md`; Code,
Inline-Kommentare und Conventional Commits bleiben Englisch. Diese
Pingufunk-Adaption hat keine Myoxus-Tool- oder Host-Abhängigkeit.

## Quellen und Autorität

`AGENTS.md`, aktuelle Nutzerentscheidungen, vorhandene `todo/*.md`-Verträge,
relevante Code-Owner (`src/`, `scripts/`, `prisma/`, `test-matrix/`, `docs/`)
und belegte Reviewbefunde im betroffenen Scope vollständig prüfen. Vorhandene
projektlokale Reviews und Verträge nutzen; keinen fremden privaten Bestand
importieren. Upstream-Änderungen (RundfunkArr) als Fakten prüfen, nicht als
Erlaubnis zum Scopewechsel.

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
- **Granularität & KISS:** Jede Checkbox ist genau **ein** kohärentes,
  buildbares, eigenständig verifizierbares Arbeitspaket (Zielgröße: ein
  sauberer Commit/Checkpoint, keine Sammel-Mega-Aufgaben und keine
  File-/Screenshot-Mikroaufgaben ohne Produktresultat). **Schneide-Heuristik:**
  Sobald eine Checkbox mehr als eine unabhängige Domäne/Schicht vermischt,
  mehrere Monolithen bündelt oder deutlich über ~15–20 Produktionsdateien
  umfasst, sauber in separate, einzeln grün baubare Pakete teilen. Shared
  Abstraktionen und Registries erst gemeinsam mit ihren realen Consumern
  einführen — keine spekulativen Frameworks ohne konkreten Abnehmer.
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

## Zyklisches Authoring-Review (vor Übergabe Pflicht)

Jedes neu erstellte oder wesentlich geänderte TODO wird vor Abschluss zyklisch
gegen die reale Codebasis geprüft und nachgebessert, bis **0 offene Findings**
vorliegen (rein lesende Code-, Importgraph-, Lint-/Knip- und Schema-Inspektion
ist hierfür Pflicht; volle Produkt-Test-/Build-Gates laufen erst bei der
Umsetzung):

1. **Code-Anker & Pfadprüfung:** Existieren alle genannten Dateien, Symbole,
   Tabellen, `test-matrix/`-Suiten und geschützten Skriptpfade exakt so? Kollidiert
   ein Schritt mit einem laufenden Vorgänger-TODO?
2. **Abhängigkeits-DAG, Bundle- & Cutover-Sicherheit:** Ist der Paketgraph
   zyklenfrei? Werden Next.js-Client-Bundle-Grenzen, `ci-detect-scope.mjs`,
   `vitest-isolation-partition.mjs` und `verify-matrix-self-check.mjs`
   eingehalten? Kann jedes Paket eigenständig grün bauen und alle Gates bestehen?
3. **Granularität, KISS & Scope-Treue:** Keine zu groben Sammelpakete, keine
   Mikroaufgaben, keine Over-Engineering-Abstraktionen ohne Consumer, keine
   verlorene Anforderung aus dem Auftrag, keine Pflichtarbeit in ungetrackter
   Abschlussprosa.
4. **Abnahme-, Doku- & Gate-Schärfe:** Jede Checkbox hat kausale Positiv- und
   Negativ-Abnahmen (keine bloßen Status-200-/Source-String-Checks), reale
   Pingufunk-Befehle (`./scripts/pf`, `test-matrix/`, `yarn`), korrekte
   Plattformgrenzen (aktive Host-/Nutzerregeln wie lokale Container-Verbote
   beachten; PG-Suites auf dafür freigegebenem Dev-Host/CI; UI desktop-only;
   temporäre Prüfreste entfernen) und integrierte Doku-Owner.

## Review, Gates und Status bei Umsetzung

- Volle Produktgates (`./scripts/pf test`, `./scripts/pf build`) bei **reinem
  TODO-Authoring** nicht ausführen; sie gehören zur Umsetzung der Pakete
  (rein lesende statische Inspektionen für das zyklische Review bleiben davon
  unberührt).
- Bei der Umsetzung ändert sich nur der Checkboxstatus (`[ ]` → `[x]`) und
  optional eine knappe Abschlussnotiz direkt am Punkt. Abhängigkeits-, Scope-
  oder Abnahmeänderungen erfordern einen autorisierten Replan; Konflikte
  stoppen den betroffenen Punkt — kein stilles Umdeuten.
- Erfüllt bedeutet: unveränderte binäre Abnahme bestanden, Owner-/Inline-Doc-Review
  ohne offene Findings, relevante Gates grün; ein späterer Befund öffnet den
  betroffenen Punkt erneut. Direkt auf `main` arbeiten und verifizierte
  Checkpoints direkt auf `origin/main` pushen (Nutzerentscheidung 2026-12-05;
  Topicbranch nur bei begründeter Ausnahme); niemals impliziter Upstream-PR
  oder Produktionsrollout.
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

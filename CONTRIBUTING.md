# Beitragen zu Pingufunk

Vielen Dank für dein Interesse an Pingufunk! Wir freuen uns über jede Art von Beitrag.

## Sprache

- **Dokumentation**: Deutsch (`README.md` Englisch + `README.de.md` Deutsch)
- **Code & Kommentare**: Englisch
- **Commit Messages**: Englisch (Conventional Commits)
- **Issues & Pull Requests**: Deutsch oder Englisch

## Entwicklungsumgebung einrichten

### Voraussetzungen

- Node.js 26 LTS (siehe `.node-version`)
- Yarn `4.19.0` (im Repo über `.yarn/releases/yarn-4.19.0.cjs` und `packageManager` gepinnt)
- FFmpeg & FFprobe (optional, für MKV-Konvertierung und Audio-Sprachtagging; Pfad explizit über `PINGUFUNK_FFMPEG_PATH` / `PINGUFUNK_FFPROBE_PATH` setzen — Pingufunk scannt kein `$PATH`)
- Git

### Setup

```bash
# Repository klonen
git clone https://github.com/superions/pingufunk.git
cd pingufunk

# Dependencies installieren (inkl. Prisma-7-Client-Generierung)
yarn install --immutable

# Preflight prüfen
./scripts/pf preflight

# Nur neue disposable SQLite-Entwicklungsinstallation initialisieren
mkdir -p prisma/data
./scripts/pf db:migrate

# Development Server starten
./scripts/pf dev
```

### Verfügbare Befehle (`./scripts/pf` & `package.json`)

| Befehl                                                   | Beschreibung                                                                                        |
| -------------------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| `./scripts/pf dev`                                       | Startet den Development Server (Next 16.5 + React Compiler)                                         |
| `./scripts/pf start`                                     | Startet den gebauten Production Server über `scripts/application-entrypoint.mjs`                    |
| `./scripts/pf build`                                     | Führt Preflight und den Next.js-16.5-Production-Build aus                                           |
| `./scripts/pf preflight`                                 | Prüft Node 26, Yarn-Lockfile-Parität und generierte Prisma-7-Clients                                |
| `./scripts/pf check`                                     | Führt Preflight, Legacy-/Architektur-/Docs-Guards, Knip, Oxlint, Prettier, Typecheck & Validate aus |
| `./scripts/pf precommit`                                 | Führt Legacy-Tooling-Guard und `lint-staged` auf gestagten Dateien aus                              |
| `./scripts/pf lint`                                      | Führt Oxlint (`--deny-warnings`), `oxlint-tsgolint` (type-aware) und Prettier-Check aus             |
| `yarn lint:fix`                                          | Führt Oxlint mit Auto-Fix aus                                                                       |
| `yarn format`                                            | Formatiert Code mit Prettier (`--cache`)                                                            |
| `yarn format:check`                                      | Prüft Formatierung mit Prettier (`--cache`)                                                         |
| `./scripts/pf typecheck`                                 | Führt TypeScript-7-Typecheck (`tsgo`) aus                                                           |
| `./scripts/pf validate`                                  | Validiert `data/shows.json`, `data/rulesets.json` und `data/youtube-sources.json`                   |
| `./scripts/pf test --tier fast --tier contract --strict` | Führt die komplette Fast-/Contract-Test-Matrix (inkl. `unit-ui` und SQLite-Tests) aus               |
| `./scripts/pf test --suite ui.unit --strict`             | Führt ausschließlich die `happy-dom`-UI-/Hook-Tests aus                                             |
| `./scripts/pf test --suite database.postgresql --strict` | Führt die PostgreSQL-18-Integrationssuite gegen einen disposable Container aus                      |
| `./scripts/pf test --suite quality.coverage --strict`    | Führt V8-Coverage über ganz `src/` inkl. Non-Regression-Thresholds aus                              |
| `./scripts/pf vitest [args]`                             | Führt den gescopeten Vitest-5-Diagnose-Wrapper für gezielte Einzelspecs aus                         |
| `./scripts/pf canary-sources`                            | Manueller Sender-Contract-Canary (`--source`, `--fixture`, `--strict`, `--json`)                    |
| `./scripts/pf db:migrate`                                | Wendet ausstehende Datenbank-Migrationen über `scripts/database-migrate.mjs` an                     |
| `./scripts/pf db:generate`                               | Regeneriert SQLite- und PostgreSQL-Prisma-7-Clients samt DMMF-Snapshots                             |
| `./scripts/pf audit`                                     | Prüft Laufzeit- und Dev-Abhängigkeiten per `yarn npm audit --all --recursive --severity low`        |
| `./scripts/pf guard`                                     | Prüft Legacy-Tooling-Verbot und geschützte Container-Skriptpfade                                    |

Der Dependency-Audit gehört zur normalen CI (`audit.dependencies`) und bricht
bereits bei LOW-Befunden ab (`--all --recursive --severity low`, inkl.
Dev-/Test-/Buildwerkzeuge). Audit- oder Registryfehler bleiben fehlgeschlagene
Gates; keine pauschalen Ignores und keine erzwungenen Blind-Upgrades verwenden.
Der Audit prüft bekannte Paketbefunde und ersetzt keinen Scan eines tatsächlich
gebauten Images.

Vitest 5 und `@vitest/coverage-v8` gemeinsam auf kompatible, identische Versionen
aktualisieren. Transitive Updates zuerst über die erlaubten Versionsbereiche
der übergeordneten Pakete auflösen und mit `yarn install --immutable`,
`./scripts/pf preflight` sowie den betroffenen Matrix-Suites verifizieren;
zusätzliche `resolutions` in `package.json` nur bei einer belegten, anderweitig
nicht lösbaren Sicherheits- oder Kompatibilitätsgrenze einführen.

Linting läuft nativ über Oxlint (`.oxlintrc.json` mit `--deny-warnings` inkl.
React-Compiler-Regeln über `eslint-plugin-react-hooks` als `jsPlugins`),
`oxlint-tsgolint` (`scripts/tooling/run-oxlint-type-aware.mjs`) für typgeprüfte
Async-/Promise-Regeln und Prettier `3.10` (`--cache`). ESLint und
`tools/minimatch-compat` sind vollständig entfernt und durch
`scripts/tooling/forbid-legacy-tooling.mjs` gesperrt.

## Pull Requests

### Workflow

1. Forke das Repository
2. Erstelle einen Feature-Branch: `git checkout -b feature/mein-feature`
3. Nimm deine Änderungen vor
4. Stelle sicher, dass alle Checks bestehen:
   ```bash
   ./scripts/pf check
   ./scripts/pf test --tier fast --tier contract --strict
   ./scripts/pf build
   ```
5. Committe deine Änderungen mit Conventional Commits
6. Pushe in deinen Fork
7. Erstelle einen Pull Request

### Conventional Commits

Wir verwenden [Conventional Commits](https://www.conventionalcommits.org/) für einheitliche Commit Messages:

```
<type>(<scope>): <description>

[optional body]
```

**Types:**

| Type       | Beschreibung                    |
| ---------- | ------------------------------- |
| `feat`     | Neues Feature                   |
| `fix`      | Bugfix                          |
| `docs`     | Dokumentation                   |
| `style`    | Formatierung (kein Code-Change) |
| `refactor` | Code-Refactoring                |
| `perf`     | Performance-Verbesserung        |
| `test`     | Tests hinzufügen/ändern         |
| `chore`    | Build-Prozess, Dependencies     |

**Beispiele:**

```
feat(indexer): add support for Arte mediathek
fix(download): handle timeout errors gracefully
docs: update installation instructions
chore(deps): update oxlint and prettier
```

## Shows & Rulesets hinzufügen

Eine der einfachsten Möglichkeiten beizutragen ist das Hinzufügen neuer Shows und Rulesets.

### Neue Show hinzufügen

1. **Show in `data/shows.json` hinzufügen:**

```json
{
  "tvdbId": 123456,
  "name": "Show Name (English)",
  "germanName": "Show Name (Deutsch)",
  "aliases": ["Alternativer Name"],
  "episodes": [
    {
      "name": "Episode Title",
      "seasonNumber": 1,
      "episodeNumber": 1,
      "aired": "2024-01-01"
    }
  ]
}
```

2. **Ruleset in `data/rulesets.json` hinzufügen:**

```json
{
  "id": 1001,
  "mediaId": 1001,
  "topic": "Mediathek Topic Name",
  "priority": 0,
  "filters": "[{\"attribute\":\"duration\",\"type\":\"GreaterThan\",\"value\":\"30\"}]",
  "titleRegexRules": "[]",
  "episodeRegex": "(?<=E)(\\d{2})(?=\\))",
  "seasonRegex": "(?<=S)(\\d{2})(?=/E)",
  "matchingStrategy": "SeasonAndEpisodeNumber",
  "media": {
    "media_id": 1001,
    "media_name": "Show Name",
    "media_type": "show",
    "media_tvdbId": 123456,
    "media_tmdbId": null,
    "media_imdbId": null
  }
}
```

### Tipps für Rulesets

- **`topic`**: Der exakte Name des Themas in der Mediathek (z. B. `"Tatort"`, `"heute-show"`)
- **`episodeRegex`**: Regex zum Extrahieren der Episodennummer aus dem Titel (Capture-Gruppe 1)
- **`seasonRegex`**: Regex zum Extrahieren der Staffelnummer (Capture-Gruppe 1)
- **`filters`**: JSON-Array mit Filtern für Dauer, Sender (`channel`), Titel usw.
- **`matchingStrategy`** (exakt 5 kanonische Werte):
  - `SeasonAndEpisodeNumber` — Klassische Staffel-/Episodennummerierung (`S01E01`, `S01/E01`)
  - `ItemTitleExact` — Exakter Abgleich des Episodentitels
  - `ItemTitleIncludes` — Episodentitel im Mediathek-Titel enthalten
  - `ItemTitleEqualsAirdate` — Ausstrahlungsdatum (`YYYY-MM-DD` / deutsches Datum) im Titel
  - `ByAbsoluteEpisodeNumber` — Fortlaufende absolute Episodennummer

### Testen

Teste dein Ruleset lokal:

1. Validieren: `./scripts/pf validate`
2. Development Server starten: `./scripts/pf dev`
3. Im Match-Debugger (`/logs` → Tab _Match-Diagnose_) oder über `http://localhost:3000/api/newznab?t=tvsearch&tvdbid=123456` prüfen, ob die Episoden korrekt gematcht werden.

## Code Style

- Oxlint (`oxlint --deny-warnings` + `oxlint-tsgolint`) und Prettier `3.10` prüfen Code Style, Accessibility und Async-Korrektheit
- Pre-commit Hooks (`.husky/pre-commit` → `./scripts/pf precommit`) prüfen automatisch Guard, Oxlint und Formatierung
- TypeScript 7 Strict Mode (`ES2025`) ist aktiviert
- Die 4-Säulen-Architekturgrenzen und Zyklenfreiheit werden automatisiert über `scripts/tooling/verify-architecture-boundaries.mjs` (`architecture.guard`) geprüft

### Regeln

- Keine unbenutzten Variablen, Exports oder Typen (Knip 6 prüft `exports` und `types` strikt; lokale Platzhalter mit `_`-Prefix)
- Serverseitiges Logging läuft ausschließlich über `logger` (`src/lib/logger.ts`, automatische Secret-Redaktion, steuerbar via `LOG_LEVEL` und `LOG_FORMAT=pretty|json`); `no-console` ist außerhalb von `src/lib/logger.ts`, `scripts/` und Tests als Error aktiviert
- Explizite `any`-Typen und fehlende `react/exhaustive-deps` sind als Error gesperrt

## Issues

### Bug Reports

Bitte verwende das Bug Report Template und füge folgende Informationen hinzu:

- Beschreibung des Problems
- Schritte zur Reproduktion
- Erwartetes vs. tatsächliches Verhalten
- Umgebung (OS, Node 26 LTS / Docker, SQLite oder PostgreSQL 18)
- Relevante, redaktierte Logs (keine Geheimnisse)

### Feature Requests

Beschreibe:

- Was soll das Feature tun?
- Warum ist es nützlich?
- Gibt es bestehende Alternativen?

## Fragen?

Siehe auch den [Dokumentations-Hub](docs/README.md) (insbesondere das
[Erweiterungs-Handbuch](docs/development/extending.md) und
[Testing & CI](docs/development/testing-and-ci.md)). Bei Fragen erstelle gerne
ein Issue mit dem Label "question" oder starte eine Discussion.

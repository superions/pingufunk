# Agenten-Workflow & Projekt-Skills

Die Repository-[AGENTS.md](../AGENTS.md) ist der verbindliche Einstieg für
KI-Agenten. Wiederverwendbare Arbeitsabläufe liegen projektlokal unter
`.agents/skills/` und sind gezielt auf Pingufunk zugeschnitten.

---

## 1. Übernommene Arbeitsprinzipien

- Klare Code-Ownership innerhalb der 4-Säulen-Architektur, serverseitige
  Autorität für Identität, Sprache, Secrets und Persistenz sowie laufend
  fortgeschriebene quantitative Bestandsarchitektur-Invarianten in
  [Architektur](../docs/development/architecture.md) und
  [Datenbankbetrieb](../docs/operations/database.md).
- **Code-Review vor Tests (materialitätsgesteuert, gedeckelt):** Inhaltlich
  relevante Änderungen (DB/Migrationen/Hot-Table-Queries,
  Security/Auth/Proxy/CSRF/SSRF/Secrets/Container,
  Matching/Protokolle/Sender/Worker/Dateisystem, zustandsbehaftete UI/SSE,
  CI/Release/GHCR, mehrschichtige Refactors) durchlaufen vor der Abnahme ein
  unabhängiges Diff-Code-Review (max. **3 Zyklen** je Paket, max. **4 Zyklen**
  für TODO-Authoring oder Abschluss-Review; nur P0/P1/echte funktionale P2
  lösen Folgerunden aus; offenes P0/P1 nach dem Limit erzwingt sofortigen Stopp
  & Nutzer-Eskalation). Marginale Änderungen brauchen keine separate
  Review-Schleife.
- **Stop-on-Red-CI & Migrations-Sperre:** Kein Weiterstapeln auf `main` bei
  roter CI; keine Hot-Table-Migrationen (`CatalogueItem`, `Download`,
  `ArrEpisode`) oder Subsystem-Umbauten ohne Caller-Nachweis (0 Aufrufer →
  entfernen statt ausbauen) und explizites Nutzer-Entscheidungsgate mit
  Lock-/Laufzeit-/Größenrechnung.
- Geschützte persistierte Verträge, getrennte append-only Migrationsketten für
  SQLite und PostgreSQL 18 ohne stilles Fallback.
- Isolierte, kausale Tests mit echtem Fehlersignal (alle Ratchet-Zähler auf `0`),
  ehrliche Evidenzwiederverwendung und Verifikation des tatsächlich gebauten
  bzw. ausgelieferten Bundles.
- Desktop-only UI-Prüfung, prägnante englische Inline-Verträge, sichere
  Prozessgruppen-Behandlung und regelmäßige kohärente Git-Checkpoints direkt
  auf `origin/main` (Ausnahme-Branches nur bei ausdrücklichem Bedarf).
- Genehmigte Planverträge unter `todo/` werden im Implementierungsmodus nicht
  still abgeschwächt; operative Rollouts bleiben stets separat freigabepflichtig.

### Referenz-Dokumentation

- **Dokumentations-Hub:** [docs/README.md](../docs/README.md)
- **Betriebsdokumentation:**
  [Deployment](../docs/operations/deployment.md),
  [Konfiguration](../docs/operations/configuration.md),
  [Reverse Proxy](../docs/operations/reverse-proxy.md),
  [Datenbankbetrieb](../docs/operations/database.md),
  [Troubleshooting](../docs/operations/troubleshooting.md)
- **Entwicklungsdokumentation:** [Architektur](../docs/development/architecture.md),
  [Sendermodule](../docs/development/providers.md),
  [API-Referenz](../docs/development/api-reference.md),
  [Erweiterungs-Handbuch](../docs/development/extending.md),
  [Testing & CI](../docs/development/testing-and-ci.md),
  [ADRs](../docs/development/decisions.md)

---

## 2. Projektlokale Skills (`.agents/skills/`)

| Skill                                                                                | Zuständigkeit                                                                                                      |
| ------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------ |
| [pingufunk-test-gates](skills/pingufunk-test-gates/SKILL.md)                         | `./scripts/pf`, `test-matrix/`, Yarn 4.19, Vitest 5 (inkl. `unit-ui`), Oxlint + `oxlint-tsgolint`, TS 7, Next 16.5 |
| [pingufunk-dev-runtime](skills/pingufunk-dev-runtime/SKILL.md)                       | Next-/Container-/Servarr-Diagnose, `./scripts/pf preflight`, hängende Prozesse, stale Bundles                      |
| [pingufunk-visual-qa](skills/pingufunk-visual-qa/SKILL.md)                           | Desktop-only UI-Verifikation gegen laufendes Bundle, Matched-Screenshots, Console-Prüfung & Cleanup                |
| [pingufunk-dependency-review](skills/pingufunk-dependency-review/SKILL.md)           | Dependency-Audits, `yarn.lock`, Prisma 7, Next 16.5, native Medienwerkzeuge und `./scripts/pf audit`               |
| [pingufunk-container-release](skills/pingufunk-container-release/SKILL.md)           | Forgejo-CI, öffentlicher GitHub-Export und geprüfte OCI-/GHCR-Releases                                             |
| [pingufunk-inline-doc](skills/pingufunk-inline-doc/SKILL.md)                         | Prägnante englische Inline-Verträge in TypeScript/TSX, Shell und SQL                                               |
| [pingufunk-postgresql-migration](skills/pingufunk-postgresql-migration/SKILL.md)     | Semantische Preserve/Normalize/Reject-Matrix für SQLite→PostgreSQL, Prisma-7-Adapter, Sequenzen & Rollback         |
| [pingufunk-agentic-todo-authoring](skills/pingufunk-agentic-todo-authoring/SKILL.md) | Codeverankerte deutsche Phasenverträge unter `todo/` ohne Metaindizes oder Done-Archive                            |

Alle acht Skills sind eigenständig, portabel und enthalten keine privaten
Hosts, Zugangsdaten oder fremden Wrapper. Subagent-Delegation (parallele
Recherche, isolierte Implementierung, unabhängige Verifikation) ist ausdrücklich
erlaubt.

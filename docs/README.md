# Pingufunk Dokumentation

Willkommen in der zentralen Dokumentation von Pingufunk. Die Inhalte sind nach
Zielgruppe klar getrennt in **Betrieb** und **Entwicklung**.

## Betrieb (`docs/operations/`)

Für Betreiber, Self-Hoster und Produktions-Rollouts:

| Dokument                                                     | Inhalt                                                                                |
| ------------------------------------------------------------ | ------------------------------------------------------------------------------------- |
| [Deployment & Betrieb](operations/deployment.md)             | Docker Compose (SQLite & PostgreSQL 18), `migrator` vs. Auto-Migrate, systemd, Egress |
| [Konfigurationsreferenz](operations/configuration.md)        | Alle Umgebungsvariablen, alle 19 Secret-Paare (`*_FILE`) und alle 63 DB-Settings      |
| [Reverse Proxy & SSE](operations/reverse-proxy.md)           | Traefik, Caddy, Nginx, Forward-Auth-Ausnahmen, SSE `/api/events`, Security-Header     |
| [Datenbankbetrieb & Cutover](operations/database.md)         | SQLite & PostgreSQL 18, PG-URL-Regeln, ausführbares Cutover-Runbook, Backup/Restore   |
| [Monitoring & Fehlerbehebung](operations/troubleshooting.md) | Healthchecks, Prometheus `/api/metrics`, Logging, Webhooks und 9 Fehler-Playbooks     |

## Entwicklung (`docs/development/`)

Für Entwickler, Reviewer und Maintainer:

| Dokument                                                 | Inhalt                                                                                   |
| -------------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| [Architektur & Invarianten](development/architecture.md) | 4-Säulen-DAG (4 Mermaid-Diagramme), Domänen-Glossar, Invarianten und Stack               |
| [Sendermodule & Arr-Vertrag](development/providers.md)   | Alle 9 Sendermodule, deklarative Capabilities, `SourceEnrichment`, Arr v3, Canary        |
| [HTTP-API-Referenz](development/api-reference.md)        | Alle 36 `/api/**`-Endpunkte inkl. Auth-, CSRF- und Write-Gate-Matrix                     |
| [Erweiterungs-Handbuch](development/extending.md)        | 6 Rezepte: Sendermodul, Dual-Backend-Migration, Setting, Transport, Matrix & API-Route   |
| [Testing, CI & Releases](development/testing-and-ci.md)  | 5 Vitest-5-Projekte, V8-Coverage, Playwright-Desktop-E2E (`ui.e2e`), Forgejo-CI & GHCR   |
| [Architektur-Entscheidungen](development/decisions.md)   | 8 kompakte ADRs (Single-Replica, Dual-Backend, Katalog, Sprachpolitik, Tooling, Gate G3) |

## Weitere Einstiegspunkte im Repository

- [README (Deutsch)](../README.de.md) · [README (English)](../README.md)
- [Beitragen (Contributing)](../CONTRIBUTING.md)
- [Sicherheitsrichtlinie (Security)](../SECURITY.md)
- [Changelog](../CHANGELOG.md)
- [Marke & Artwork](../artwork/README.md)
- [Agenten-Workflow & Skills](../.agents/WORKFLOW.md)

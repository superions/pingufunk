# Pingufunk Dokumentation

Willkommen in der zentralen Dokumentation von Pingufunk. Die Inhalte sind nach
Zielgruppe klar getrennt in **Betrieb** und **Entwicklung**.

## Betrieb (`docs/operations/`)

Für Betreiber, Self-Hoster und Produktions-Rollouts:

| Dokument                                                     | Inhalt                                                                                |
| ------------------------------------------------------------ | ------------------------------------------------------------------------------------- |
| [Deployment & Betrieb](operations/deployment.md)             | Docker Compose (SQLite & PostgreSQL 18), `migrator` vs. Auto-Migrate, systemd, Egress |
| [Konfigurationsreferenz](operations/configuration.md)        | Alle Umgebungsvariablen, alle 13 Secret-Paare (`*_FILE`) und alle 45 DB-Settings      |
| [Reverse Proxy & SSE](operations/reverse-proxy.md)           | Traefik, Caddy, Nginx, Forward-Auth-Ausnahmen, SSE `/api/events`, Security-Header     |
| [Datenbankbetrieb & Cutover](operations/database.md)         | SQLite & PostgreSQL 18, PG-URL-Regeln, ausführbares Cutover-Runbook, Backup/Restore   |
| [Monitoring & Fehlerbehebung](operations/troubleshooting.md) | Healthchecks, strukturiertes Logging, Webhooks und 9 konkrete Fehler-Playbooks        |

## Entwicklung (`docs/development/`)

Für Entwickler, Reviewer und Maintainer:

| Dokument                                                 | Inhalt                                                                                  |
| -------------------------------------------------------- | --------------------------------------------------------------------------------------- |
| [Architektur & Invarianten](development/architecture.md) | 4-Säulen-DAG (4 Mermaid-Diagramme), Domänen-Glossar, Invarianten und Stack              |
| [Sendermodule & Arr-Vertrag](development/providers.md)   | Alle 7 Sendermodule, deklarative Capabilities, `SourceEnrichment`, Arr v3, Canary       |
| [HTTP-API-Referenz](development/api-reference.md)        | Alle 32 `/api/**`-Endpunkte inkl. Auth-, CSRF- und Write-Gate-Matrix                    |
| [Erweiterungs-Handbuch](development/extending.md)        | 5 Rezepte: Sendermodul, Dual-Backend-Migration, Setting, Transport, Test-Matrix         |
| [Testing, CI & Releases](development/testing-and-ci.md)  | 5 Vitest-5-Projekte, V8-Coverage, 3-Stufen-Forgejo-CI, GitHub-Export, GHCR & `scripts/` |
| [Architektur-Entscheidungen](development/decisions.md)   | 7 kompakte ADRs (Single-Replica, Dual-Backend, Katalog, Sprachpolitik, Tooling)         |

## Weitere Einstiegspunkte im Repository

- [README (Deutsch)](../README.de.md) · [README (English)](../README.md)
- [Beitragen (Contributing)](../CONTRIBUTING.md)
- [Sicherheitsrichtlinie (Security)](../SECURITY.md)
- [Changelog](../CHANGELOG.md)
- [Marke & Artwork](../artwork/README.md)
- [Agenten-Workflow & Skills](../.agents/WORKFLOW.md)

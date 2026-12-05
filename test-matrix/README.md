# Pingufunk Test-Matrix

Zentrales, domänenmodulares Steuerungsmodell für lokale Prüfungen und Forgejo-CI.

## Einstieg

```bash
./scripts/pf test --list
./scripts/pf test --changed --dry-run
./scripts/pf test --tier fast --tier contract --strict
./scripts/pf test --suite database.postgresql --strict
node scripts/test/summarize-runs.mjs --write-report
```

## Architektur

- `owners.json`: Die 8 Eigentümerdomänen entlang der Pingufunk-4-Säulen-Architektur.
- `domains/*.json`: Suite-Definitionen, Ausführungsklassen (`light-parallel`, `cpu-bounded`, `service-serial`, `exclusive`), `subsumes_suites`-Deduplizierung und Pfad-Routing-Regeln (inkl. Doc-Only-Boundary: reine Dokumentationsänderungen selektieren 0 Produkt-Suites).
- `runtime-budgets.json`: Gemessene Laufzeit-Baselines, Warn-/Strict-Schwellen und gemeinsames +20-%-Fluktuationsband. Produktfehler überschreiben immer Budget-Exitcode `125`.
- `test-quality-budgets.json`: Non-Increase-Ratchet gegen geskippte/fokussierte Tests, leere `catch`-Blöcke, Quelltext-String-Checks und ungekapselte Langzeit-Sleeps.

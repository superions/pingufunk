## Beschreibung

Beschreibe kurz, was dieser PR ändert und welches Problem er löst.

## Art der Änderung

- [ ] Bug Fix (behebt ein Problem ohne Breaking Changes)
- [ ] Neues Feature (fügt Funktionalität hinzu ohne Breaking Changes)
- [ ] Breaking Change (behebt oder fügt hinzu mit Breaking Changes)
- [ ] Neue Show / Ruleset
- [ ] Dokumentation
- [ ] Refactoring

## Checkliste

- [ ] Ich habe die [CONTRIBUTING.md](CONTRIBUTING.md) gelesen
- [ ] Mein Code folgt dem Code Style des Projekts
- [ ] `./scripts/pf check` läuft ohne Fehler (Preflight, Guards, Knip, Oxlint, Prettier, Typecheck, Data-Validation)
- [ ] `./scripts/pf test --tier fast --tier contract --strict` läuft ohne Fehler
- [ ] `./scripts/pf build` läuft ohne Fehler
- [ ] Bei DB-/Schema-Änderungen: `./scripts/pf test --suite database.postgresql --strict` verifiziert
- [ ] Ich habe meine Änderungen lokal getestet

## Für Shows/Rulesets

Falls dieser PR eine neue Show oder ein Ruleset hinzufügt:

- [ ] Show in `data/shows.json` hinzugefügt
- [ ] Ruleset in `data/rulesets.json` hinzugefügt
- [ ] `./scripts/pf validate` besteht ohne Fehler
- [ ] Lokales Testing durchgeführt (Newznab Endpoint oder Match-Debugger auf `/logs`)
- [ ] Episoden werden korrekt gematcht

## Screenshots (falls UI-Änderungen)

Füge hier Desktop-Screenshots hinzu, falls relevant.

## Zusätzliche Informationen

Weitere Informationen, die für das Review hilfreich sein könnten.

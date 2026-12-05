---
name: pingufunk-test-gates
description: Select and report Pingufunk implementation and CI verification using ./scripts/pf, test-matrix, Yarn 4, Vitest 5, Oxlint, TypeScript 7 and Next 16.5. Use for meaningful regression tests, explicit test cleanup, changed-code gates and evidence reuse; production integration requires authorization.
---

# Pingufunk Test-Gates

Lies AGENTS.md, den betroffenen Planvertrag, package.json, vitest.config.mts,
test-matrix/ und einschlägige Tests/Workflows. Pingufunk nutzt seinen eigenen
Wrapper `./scripts/pf` und die Domänen-Matrix unter `test-matrix/` (Node 26 LTS,
Yarn 4.19.0, Vitest 5, Oxlint + `oxlint-tsgolint`, Prettier 3.10, TypeScript 7,
Next 16.5) — keine Myoxus-Cargo-Wrapper oder fremden Hosts.

## Testansatz und Bereinigung

Nutzerentscheidung vom 2026-11-06: Trivialtests entfernen, nicht aus Gewohnheit
behalten. Bei ausdrücklich beauftragter Bereinigung im Zweifel entfernen;
für diese Bereinigung verbindlich 90 % ± 5 % des gesamten aktuellen Testbestands
entfernen. Keine Empfehlung; anhand der tatsächlich entdeckten Fälle nachweisen.
Testanzahl und Coverage sind kein Qualitäts- oder Freigabenachweis.

- Wenige aussagekräftige Abläufe über die tatsächlichen Owner-Grenzen prüfen.
  Beispiel: HLS-Fortschrittsausgabe → Parser → Scheduler → echte disposable
  Datenbank → abgeschlossener Job. Kein gegenseitiges Wegmocken des Vertrags.
- Behalten: belegte Regressionen, echte Produktentscheidungen und wesentliche
  Fehlerfolgen. Externe Dienste und Medienbytes dürfen synthetisch sein;
  den geschützten Ablauf und seine Persistenz nicht durch Erfolgsmocks ersetzen.
- Entfernen: triviale Getter/Setter, Frameworkverhalten, Quelltext-/Wortlautchecks,
  reine Mockaufruf-/Durchreichprüfungen, Implementierungsspiegel und Duplikate.
  Gleichartige Parameterfälle ohne andere Verzweigung oder Fehlerfolge bündeln.
- Vor einer Löschung kurz den geschützten Vertrag prüfen; eigenständigen
  Schutz nur bei konkretem Nutzen behalten. Keine Inventar-/Dokumentationspflicht
  für jeden gelöschten Test und keine Ersatztests für bloße Implementierungsdetails.
- Bei einem Fehler muss der aussagekräftige Regressionstest am defekten Stand
  scheitern und mit der Korrektur bestehen. Einige repräsentative Negativfälle
  genügen; keine spekulativen Fallmatrizen.

## Ausführung und Nachweis

Gates aus `test-matrix/`, `package.json` und CI wählen (`./scripts/pf preflight`,
`./scripts/pf test --changed`, `./scripts/pf test --tier fast --tier contract --strict`,
`./scripts/pf test --suite database.postgresql --strict`, `./scripts/pf build`).
Fokusprüfung zur Diagnose (`./scripts/pf vitest run <pfad>` oder `--project`),
danach passende Matrix-Suite; bestehende grüne Evidenz ohne relevante Änderung nutzen.
Lint (`oxlint` + `oxlint-tsgolint`), Typecheck (`tsgo`), Format und Build
entsprechend dem tatsächlichen Änderungsscope. Datenbankabläufe gegen disposable
SQLite und disposable `postgres:18-alpine` prüfen, wenn beide betroffen sind;
keine Produktion im Test.
Ressourcen und eigene Prozessgruppen begrenzen und nach Testende schließen.
UI-Änderungen separat am ausgelieferten Desktop-Bundle prüfen.

Ergebnis nennt die geprüften Produktabläufe, relevante Grenzen sowie entfernte
Redundanz. Grüne Mocktests, hohe Testzahlen oder Coverage niemals als Beleg für
ungeprüfte Downloads oder produktive Importfähigkeit ausgeben.

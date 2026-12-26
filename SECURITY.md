# Sicherheitsrichtlinie (Security Policy)

## Unterstützte Versionen

Sicherheitskorrekturen werden fortlaufend auf dem aktiven `main`-Branch und dem
zugehörigen Container-Image (`ghcr.io/superions/pingufunk:main` bzw. den
zugehörigen `sha-<commit>`-Tags) bereitgestellt.

## Sicherheitsarchitektur im Überblick

- **Serverseitige Geheimnisse & Fail-Closed:** Alle 13 Server-Secrets
  (`DATABASE_URL`, `PINGUFUNK_API_KEY`, `PINGUFUNK_UI_PASSWORD`,
  `PINGUFUNK_WEBHOOK_URL`, `PINGUFUNK_WEBHOOK_TOKEN`, Arr-/Metadaten-/SRF-Keys
  und Streaming-Proxy) liegen ausschließlich serverseitig (bevorzugt über
  nicht-symbolische `*_FILE`-Secret-Dateien). Leere, unlesbare, symbolisch
  verlinkte oder widersprüchliche Secret-Konfigurationen schlagen fail-closed
  fehl.
- **Automatische Redaktion:** `src/lib/logger.ts` und alle API-Fehlerpfade
  redaktieren bekannte Secrets, Datenbank-URLs, Bearer-Tokens, Query-`apikey`s,
  Telegram-Bot-Tokens und Discord-Webhook-Tokens.
- **CSRF- & Authentifizierungsschutz:** Mutierende Web-UI- und SABnzbd-Routen
  prüfen `Sec-Fetch-Site`, `Origin` und `Referer`. Außerhalb eines
  vertrauenswürdigen LANs ohne Reverse-Proxy-Forward-Auth müssen **sowohl**
  `PINGUFUNK_API_KEY_FILE` (für Newznab/SAB) **als auch**
  `PINGUFUNK_UI_PASSWORD_FILE` (für Web-UI & interne APIs) gesetzt sein.
- **SSRF- & Medien-Schutz:** Downloads, HLS-Auflösungen, Webhook-Zustellungen
  (`redirect: "error"`) und In-Process-`addurl`-Aufrufe erzwingen strikte
  IP-/Origin-Prüfungen und laden keine unverifizierten Binaries nach.
- **Dependency-Audit:** `./scripts/pf audit` prüft alle direkten und transitiven
  Laufzeit- und Entwicklungsabhängigkeiten ab Schweregrad `low` als reguläres
  CI-Gate.

## Sicherheitslücken melden

Bitte melde Sicherheitslücken **nicht** über öffentliche Issues oder Pull
Requests. Nutze stattdessen den privaten Sicherheitskontakt des Repository-
Betreibers (GitHub Security Advisory auf `superions/pingufunk` oder direkter
Kontakt).

Bitte liefere für eine schnelle Bewertung:

1. Betroffene Komponente bzw. Endpunkt und Commit-SHA / Image-Digest
2. Minimaler Reproduktionsweg (synthetische Daten, keine produktiven Secrets)
3. Einschätzung der Auswirkung (z. B. Auth-Bypass, SSRF, Secret-Leak)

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
- **CSRF-, Header- & Authentifizierungsschutz:** Mutierende Web-UI- und
  SABnzbd-Routen prüfen `Sec-Fetch-Site`, `Origin` und `Referer`. Alle Antworten
  liefern `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`,
  `Referrer-Policy: no-referrer`, `Permissions-Policy`, eine
  `Content-Security-Policy` sowie bei HTTPS `Strict-Transport-Security` (HSTS).
  Außerhalb eines vertrauenswürdigen LANs ohne Reverse-Proxy-Forward-Auth müssen
  **sowohl** `PINGUFUNK_API_KEY_FILE` (für Newznab/SAB) **als auch**
  `PINGUFUNK_UI_PASSWORD_FILE` (für Web-UI & interne APIs, inkl.
  prozesslokalem In-Memory-Per-Client-Login-Rate-Limit mit progressivem
  Backoff; Zähler werden bei Prozessneustart zurückgesetzt und nicht über
  mehrere Replikas geteilt) gesetzt sein.
- **Expliziter Schreibschalter (Read-Only-Wartungsmodus):**
  `PINGUFUNK_WRITES_ENABLED=0` (Standard bei PostgreSQL) blockiert sämtliche
  Schreib-APIs, Hintergrund-Syncs und Download-Worker fail-closed (`HTTP 503`).
- **SSRF- & Medien-Schutz:** Downloads, HLS-Auflösungen, fail-closed
  HLS-Playlist-Vorprüfungen (bei direktem Zugriff ohne Proxy), MP4-Header-Probes,
  Untertitel-Abrufe, Webhook-Zustellungen (`redirect: "error"`) und
  In-Process-`addurl`-Aufrufe erzwingen strikte IP-/DNS-/Origin-Prüfungen und
  laden keine unverifizierten Binaries nach. LAN-fähige Arr-Clients und
  Verbindungstests blockieren Link-Local-Cloud-Metadata-Adressen
  (`169.254.0.0/16`, `fe80::/10`).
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

# Sicherheitsrichtlinie (Security Policy)

## Unterstützte Versionen

Sicherheitskorrekturen werden fortlaufend auf dem aktiven `main`-Branch und dem
zugehörigen Container-Image (`ghcr.io/superions/pingufunk:main` bzw. den
zugehörigen `sha-<commit>`-Tags) bereitgestellt.

## Sicherheitsarchitektur im Überblick

- **Serverseitige Geheimnisse & Fail-Closed:** Alle 19 Server-Secrets
  (`DATABASE_URL`, `PINGUFUNK_API_KEY`, `PINGUFUNK_UI_PASSWORD`,
  `PINGUFUNK_FORWARD_AUTH_SECRET`, `PINGUFUNK_TOKEN_SECRET`,
  `PINGUFUNK_WEBHOOK_URL`, `PINGUFUNK_WEBHOOK_TOKEN`, Arr-/Metadaten-/SRF-Keys,
  globaler und Pro-Sender-Streaming-Proxys
  `PINGUFUNK_PROXY_{ORF,SRF,YOUTUBE}_URL` sowie optionales
  `PINGUFUNK_YOUTUBE_PO_TOKEN`) liegen ausschließlich serverseitig (bevorzugt
  über nicht-symbolische `*_FILE`-Secret-Dateien; ebenso die pfadbasierte
  Opt-in-Cookie-Datei `PINGUFUNK_YOUTUBE_COOKIES_FILE` mit `O_NOFOLLOW`). Leere,
  unlesbare, symbolisch verlinkte oder widersprüchliche Secret-Konfigurationen
  schlagen fail-closed fehl.
- **Automatische Redaktion:** `src/lib/logger.ts` und alle API-Fehlerpfade
  redaktieren bekannte Secrets (inkl. Legacy-DB-Credentials, Proxy-Zugangsdaten
  samt Basic-Auth-Header sowie URL- und Base64-kodierter Varianten),
  Datenbank-URLs, Bearer-Tokens, `X-Pingufunk-Proxy-Secret`, Query-`apikey`s,
  Telegram-Bot-Tokens und Discord-Webhook-Tokens. Proxy-Zugangsdaten werden
  niemals über CLI-Argumente (`--proxy`) an `yt-dlp` übergeben.
- **CSRF-, Header- & Authentifizierungsschutz:** Mutierende Web-UI- und
  SABnzbd-Routen prüfen `Sec-Fetch-Site`, `Origin` und `Referer`. Alle Antworten
  liefern `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`,
  `Referrer-Policy: no-referrer`, `Permissions-Policy`,
  `Cross-Origin-Resource-Policy: same-origin`, eine dynamische
  Pro-Request-Nonce-`Content-Security-Policy` (ohne `'unsafe-inline'` in
  `script-src`; `style-src 'self' 'unsafe-inline'` für Tailwind/Radix),
  konditionales `Cross-Origin-Opener-Policy: same-origin` (HTTPS/`localhost`)
  sowie bei HTTPS `Strict-Transport-Security` (HSTS).
  Ohne konfiguriertes Proxy-Shared-Secret (`PINGUFUNK_FORWARD_AUTH_SECRET_FILE`
  mit Header `X-Pingufunk-Proxy-Secret`) ignoriert Pingufunk sämtliche
  `X-Forwarded-*`-, `X-Real-IP`- und `Remote-User`-Header vollständig.
  Web-UI-Passwort-Sessions nutzen serverseitig über `Config["internal.uiSessionEpoch.v1"]`
  widerrufbare HMAC-SHA256-`v2`-Cookies (24-h-Idle-Timeout, 7-Tage-Absolute-TTL),
  progressiven Per-Client-Login-Backoff/Lockout (direkte Clients teilen den
  Bucket `"local"`, hinter einem verifizierten Reverse-Proxy pro Client-IP) und
  strukturiertes Auth-Audit-Logging. Außerhalb eines vertrauenswürdigen LANs
  müssen **sowohl** `PINGUFUNK_API_KEY_FILE` (für Newznab/SAB) **als auch**
  `PINGUFUNK_UI_PASSWORD_FILE` bzw. `PINGUFUNK_FORWARD_AUTH_SECRET_FILE`
  (mit Reverse-Proxy-Forward-Auth) gesetzt sein.
- **Expliziter Schreibschalter (Read-Only-Wartungsmodus):**
  `PINGUFUNK_WRITES_ENABLED=0` (Standard bei PostgreSQL) blockiert sämtliche
  Schreib-APIs, Hintergrund-Syncs und Download-Worker fail-closed (`HTTP 503`).
- **SSRF-, Sandbox- & Medien-Schutz:** Downloads, HLS-Auflösungen (inkl.
  Vorabprüfung aller Varianten-, `#EXT-X-KEY`-, `#EXT-X-MAP`- und Segment-URIs
  sowie einheitlicher `yt-dlp`-Sandbox-Flags und FFmpeg-Protokoll-Whitelist),
  MP4-Header-Probes, Untertitel-Abrufe, Webhook-Zustellungen
  (`redirect: "error"`), HMAC-SHA256-signierte `v2`-Release-Tokens (ohne
  unsignierte `encodedUrl`-Umgehung) und In-Process-`addurl`-Aufrufe erzwingen
  strikte IP-/DNS-/Origin-Prüfungen und laden keine unverifizierten Binaries
  nach. LAN-fähige Arr-Verbindungstests blockieren
  Link-Local-Cloud-Metadata-Adressen (`169.254.0.0/16`, `fe80::/10`).
- **Container- & Supply-Chain-Härtung:** Das Produktions-Image (`runner`) baut
  auf gepinnten Multi-Arch-OCI-Index-Digests auf, verzichtet auf `npm`, `yarn`,
  `corepack`, `shadow`, `tar` sowie setuid/setgid-Binaries, unterstützt
  `read_only: true` + `tmpfs: [/tmp:exec]` (numerisches `su-exec "$PUID:$PGID"`
  oder direkter Non-Root-`--user`-Start) und durchläuft gemeinsam mit dem
  One-Shot-Image `ghcr.io/superions/pingufunk-migrator` automatisierte
  Trivy-CVE-Scans und CycloneDX-/SPDX-SBOM-Prüfungen vor jedem GHCR-Publish.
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

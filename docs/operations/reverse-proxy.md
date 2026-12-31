# Reverse Proxy, SSE & HTTP-Sicherheit

Dieser Leitfaden beschreibt den sicheren Betrieb von Pingufunk hinter **Traefik**,
**Caddy** oder **Nginx** inklusive Server-Sent Events (`/api/events`),
Forward-Auth und HTTP-Security-Headern.

---

## 1. Subdomain vs. Unterpfad (`PINGUFUNK_PUBLIC_URL`)

- **Empfehlung (Web-UI + APIs):** Pingufunk über eine **eigene Subdomain**
  bereitstellen (z. B. `https://pingufunk.example.invalid`) und
  `PINGUFUNK_PUBLIC_URL=https://pingufunk.example.invalid` setzen.
- **Subpath-Grenze:** Next.js läuft bewusst ohne `basePath` (`next.config.ts`).
  Ein Unterpfad in `PINGUFUNK_PUBLIC_URL` (z. B. `/pingufunk`) wird für
  Newznab-Download-Links, CSRF-Prüfungen und In-Process-`addurl` unterstützt,
  **nicht** für die vollständige Web-UI-Navigation.
- **Weiterleitungs-Header & Vertrauensgrenze:** Da direkte HTTP-Clients
  `X-Forwarded-*`-, `X-Real-IP`- und `Remote-User`-Header frei fälschen können,
  **ignoriert** Pingufunk sämtliche Forwarding-Header standardmäßig vollständig.
  Setze `PINGUFUNK_PUBLIC_URL` im Reverse-Proxy-Betrieb immer explizit für
  Redirects, `Secure`-Cookies, HSTS und CSRF-Origin-Prüfungen. Nur wenn
  zusätzlich das Shared-Secret `PINGUFUNK_FORWARD_AUTH_SECRET_FILE` gesetzt ist
  **und** der Reverse-Proxy den Header `X-Pingufunk-Proxy-Secret` exakt sendet
  (empfohlen in Kombination mit Loopback-Bind `127.0.0.1:6767`), wertet
  Pingufunk `X-Forwarded-For`, `X-Forwarded-Host`, `X-Forwarded-Proto`,
  `X-Real-IP` und `Remote-User` aus.

---

## 2. Authentifizierung & Forward-Auth-Ausnahmen

| Endpunkt-Gruppe                                                      | Auth-Mechanismus                                           | Bei Forward-Auth (Authelia/Authentik)                        |
| -------------------------------------------------------------------- | ---------------------------------------------------------- | ------------------------------------------------------------ |
| Web-UI (`/`, `/downloads`, `/settings`, …) & UI-APIs                 | Optional `PINGUFUNK_UI_PASSWORD_FILE` oder Forward-Auth    | **Geschützt** (Forward-Auth aktiv)                           |
| `/api/newznab`, `/api/newznab/api`, `/api/newznab/fake_nzb_download` | Optional `PINGUFUNK_API_KEY_FILE` (`apikey` / `X-Api-Key`) | **Bypass** (damit Prowlarr/Sonarr/Radarr zugreifen können)   |
| `/api`, `/api/download` (SABnzbd-kompatibel)                         | Optional `PINGUFUNK_API_KEY_FILE`                          | **Bypass** (damit Sonarr/Radarr einreihen & abfragen können) |
| `/api/health` (`?mode=live` / `?mode=ready`)                         | Öffentlich (Health-Probes)                                 | **Bypass** (für Monitoring/Orchestrator)                     |
| `/api/metrics` (Prometheus-Textformat)                               | Dual-Auth (`PINGUFUNK_API_KEY` oder UI-Session / offen)    | **Bypass optional** (für Prometheus-Scraper mit `X-Api-Key`) |

> **Wichtige Sicherheitsregel:** Wenn Pingufunk außerhalb eines vertrauenswürdigen
> LANs ohne Forward-Auth erreichbar ist, müssen **beide** Secrets gesetzt sein:
> `PINGUFUNK_UI_PASSWORD_FILE` (Web-UI & interne APIs) **und**
> `PINGUFUNK_API_KEY_FILE` (Newznab & SABnzbd). Ist Web-UI-Schutz ohne
> `PINGUFUNK_API_KEY` aktiv, warnt Pingufunk sowohl beim Start im Log als auch
> in `/settings` (Tab API-Keys).
>
> **Verifizierte Forward-Auth (`PINGUFUNK_FORWARD_AUTH_SECRET_FILE`):**
>
> - Für Forward-Auth ohne doppeltes Login bleibt `PINGUFUNK_UI_PASSWORD_FILE`
>   ungesetzt und `PINGUFUNK_FORWARD_AUTH_SECRET_FILE` wird gesetzt; Pingufunk
>   lässt dann ausschließlich Anfragen durch, die sowohl den passenden Header
>   `X-Pingufunk-Proxy-Secret` als auch ein nicht-leeres `Remote-User` tragen
>   (direkte Zugriffe ohne Secret scheitern fail-closed mit `HTTP 401`). Der
>   Reverse-Proxy muss eingehende Client-Header `X-Pingufunk-Proxy-Secret` und
>   `Remote-User` zuvor entfernen/überschreiben und Pingufunk idealerweise nur
>   an `127.0.0.1:6767` binden.
> - Werden **beide** Secrets (`PINGUFUNK_UI_PASSWORD_FILE` +
>   `PINGUFUNK_FORWARD_AUTH_SECRET_FILE`) gesetzt, dient das Proxy-Secret
>   ausschließlich als Vertrauensanker für `X-Forwarded-For` (Per-IP-Login-Rate-Limit)
>   und `X-Forwarded-Host`/`Proto`; `Remote-User` umgeht niemals das Passwort-Login.
> - `PINGUFUNK_API_KEY_FILE` sollte für die vom Forward-Auth ausgenommenen
>   Arr-Pfade stets zusätzlich gesetzt sein.

---

## 3. Vorgaben für Server-Sent Events (`/api/events`)

Pingufunk aktualisiert Dashboard, `/downloads` und `/logs` in Echtzeit über
`GET /api/events`:

- **Kein Proxy-Buffering:** `X-Accel-Buffering: no` (wird von Pingufunk bereits
  gesendet; Proxy darf die Antwort nicht zwischenspeichern).
- **Keine Proxy-Komprimierung (gzip/brotli)** auf `/api/events`, da sonst
  einzelne Events verzögert oder gepuffert werden.
- **Read-Timeout > 60 s:** Pingufunk sendet alle **20 s** einen SSE-Heartbeat;
  Proxy-Read-Timeouts von mindestens `120 s` (besser `300 s`) verhindern
  unnötige Reconnects.
- **Client-Obergrenze:** Der Server begrenzt gleichzeitige SSE-Verbindungen auf
  **32 Clients** (ältere/überschüssige Verbindungen werden sauber abgewiesen;
  die UI fällt dann automatisch auf Polling zurück).

---

## 4. Praxisfertige Proxy-Konfigurationen

### Traefik (Docker Labels / Dynamic Config)

```yaml
services:
  pingufunk:
    image: ghcr.io/superions/pingufunk:main
    environment:
      - PINGUFUNK_PUBLIC_URL=https://pingufunk.example.invalid
    labels:
      - "traefik.enable=true"
      # 1. Web-UI & interne APIs (optional mit Forward-Auth-Middleware)
      - "traefik.http.routers.pingufunk-ui.rule=Host(`pingufunk.example.invalid`)"
      - "traefik.http.routers.pingufunk-ui.entrypoints=websecure"
      - "traefik.http.routers.pingufunk-ui.tls=true"
      - "traefik.http.routers.pingufunk-ui.middlewares=authelia@file"
      # 2. Arr-APIs & Healthcheck ohne Browser-Forward-Auth (per PINGUFUNK_API_KEY geschützt)
      - "traefik.http.routers.pingufunk-api.rule=Host(`pingufunk.example.invalid`) && (Path(`/api`) || Path(`/api/download`) || Path(`/api/health`) || PathPrefix(`/api/newznab`))"
      - "traefik.http.routers.pingufunk-api.entrypoints=websecure"
      - "traefik.http.routers.pingufunk-api.tls=true"
      - "traefik.http.routers.pingufunk-api.priority=100"
      # SSE-taugliches Streaming (flushInterval=-1 deaktiviert Response-Buffering)
      - "traefik.http.services.pingufunk.loadbalancer.server.port=6767"
      - "traefik.http.services.pingufunk.loadbalancer.responseforwarding.flushinterval=-1"
```

### Caddy (`Caddyfile`)

```caddyfile
pingufunk.example.invalid {
	@arr_or_health {
		path /api /api/download /api/health /api/newznab /api/newznab/*
	}

	handle @arr_or_health {
		reverse_proxy 127.0.0.1:6767 {
			header_up X-Forwarded-Host {host}
		}
	}

	handle /api/events {
		# Optional: forward_auth hier für Browser-Sessions belassen.
		# Hinweis: Auf diesem Pfad KEIN `encode gzip`/`encode zstd` aktivieren!
		reverse_proxy 127.0.0.1:6767 {
			flush_interval -1
			transport http {
				read_timeout 5m
			}
		}
	}

	handle {
		# Optional: forward_auth authelia:9091 { ... }
		reverse_proxy 127.0.0.1:6767 {
			header_up X-Forwarded-Host {host}
		}
	}
}
```

### Nginx

```nginx
server {
    listen 443 ssl;
    http2 on;
    server_name pingufunk.example.invalid;

    # TLS-Zertifikate hier einbinden

    client_max_body_size 16m;

    # SSE Live-Events: kein Buffering, kein Gzip, langer Read-Timeout
    location = /api/events {
        # Optional: auth_request hier genauso wie in location / einbinden
        proxy_pass http://127.0.0.1:6767;
        proxy_http_version 1.1;
        proxy_set_header Connection "";
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-Host $host;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_buffering off;
        proxy_cache off;
        gzip off;
        proxy_read_timeout 300s;
    }

    # Newznab, SABnzbd & Healthcheck (ohne Forward-Auth, mit PINGUFUNK_API_KEY)
    # Hinweis: optionale Trailing-Slashes beachten (z. B. /api/ oder /api/newznab/)
    location ~ ^/api(/newznab(/.*)?|/download/?|/health/?|/?)$ {
        proxy_pass http://127.0.0.1:6767;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-Host $host;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_read_timeout 120s;
    }

    # Web-UI & interne UI-APIs (hier optional auth_request einbinden)
    location / {
        proxy_pass http://127.0.0.1:6767;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-Host $host;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_read_timeout 120s;
    }
}
```

---

## 5. HTTP-Security-Header (`next.config.ts` & `src/proxy.ts`)

Pingufunk setzt für alle Antworten standardmäßig folgende Security-Header:

| Header                         | Wert / Herkunft                                                                                           | Schutzwirkung                                                                        |
| ------------------------------ | --------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| `X-Content-Type-Options`       | `nosniff` (`next.config.ts`)                                                                              | Verhindert MIME-Type-Sniffing                                                        |
| `X-Frame-Options`              | `DENY` (`next.config.ts`)                                                                                 | Blockiert Clickjacking per `<iframe>`                                                |
| `Referrer-Policy`              | `no-referrer` (`next.config.ts`)                                                                          | Unterbindet Referrer-Weitergabe vollständig                                          |
| `Permissions-Policy`           | `camera=(), microphone=(), geolocation=()` (`next.config.ts`)                                             | Deaktiviert ungenutzte Browser-Sensor-APIs                                           |
| `Cross-Origin-Resource-Policy` | `same-origin` (`next.config.ts`)                                                                          | Schützt Assets & API-Antworten vor Cross-Origin-Lesezugriffen                        |
| `Cross-Origin-Opener-Policy`   | `same-origin` (`src/proxy.ts`, nur auf HTTPS / `localhost` / Loopback)                                    | Isoliert den Browser-Kontext ohne Console-Warnungen auf reinem LAN-HTTP              |
| `Content-Security-Policy`      | `default-src 'self'; script-src 'self' 'nonce-<…>'; style-src 'self' 'unsafe-inline'; …` (`src/proxy.ts`) | Pro-Request-Nonce ohne `script-src 'unsafe-inline'` (`style-src` für Tailwind/Radix) |
| `Strict-Transport-Security`    | `max-age=31536000; includeSubDomains` (`src/proxy.ts`, automatisch auf HTTPS-Anfragen gesendet)           | Erzwingt HTTPS-Transport bei aktivem TLS / HTTPS-Proxy                               |

Zusätzlich erzwingt `src/lib/csrf-guard.ts` für alle mutierenden Web-UI- und
SAB-Routen eine Origin-/Host-Prüfung (Cross-Site → `HTTP 403`). Bei
Reverse-Proxy-Betrieb `PINGUFUNK_PUBLIC_URL=https://…` setzen (und optional
`PINGUFUNK_FORWARD_AUTH_SECRET_FILE` + `X-Pingufunk-Proxy-Secret` für
vertrauenswürdige `X-Forwarded-*`-Header), damit `Secure`-Cookies, CSRF-Prüfung
und HSTS zuverlässig greifen.

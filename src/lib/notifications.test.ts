import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import {
  formatWebhookRequest,
  getWebhookConfig,
  getWebhookStatus,
  sendWebhookNotification,
} from "./notifications";

interface CapturedRequest {
  method: string | undefined;
  url: string | undefined;
  headers: http.IncomingHttpHeaders;
  body: string;
}

async function startMockReceiver(
  handler: (req: http.IncomingMessage, body: string, res: http.ServerResponse) => void
): Promise<{ url: string; close: () => Promise<void> }> {
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      handler(req, Buffer.concat(chunks).toString("utf8"), res);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}/hook`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

describe("SSRF-safe notification webhooks (E5.2)", () => {
  const closers: Array<() => Promise<void>> = [];

  afterEach(async () => {
    delete process.env.PINGUFUNK_WEBHOOK_URL;
    delete process.env.PINGUFUNK_WEBHOOK_URL_FILE;
    delete process.env.PINGUFUNK_WEBHOOK_TOKEN;
    delete process.env.PINGUFUNK_WEBHOOK_TOKEN_FILE;
    while (closers.length > 0) {
      await closers.pop()!();
    }
  });

  it("validates configuration fail-closed on embedded credentials or conflicting env/file", async () => {
    expect(await getWebhookStatus()).toBe("missing");

    process.env.PINGUFUNK_WEBHOOK_URL = "http://user:pass@127.0.0.1:9000/hook";
    expect(await getWebhookConfig()).toEqual({ state: "misconfigured" });
    expect(await getWebhookStatus()).toBe("invalid");

    process.env.PINGUFUNK_WEBHOOK_URL = "http://127.0.0.1:9000/hook";
    process.env.PINGUFUNK_WEBHOOK_URL_FILE = "/nonexistent/webhook.secret";
    expect(await getWebhookStatus()).toBe("invalid");
  });

  it("delivers generic JSON, ntfy, and gotify payloads to a local receiver without leaking secrets", async () => {
    const received: CapturedRequest[] = [];
    const receiver = await startMockReceiver((req, body, res) => {
      received.push({ method: req.method, url: req.url, headers: req.headers, body });
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
    });
    closers.push(receiver.close);

    process.env.PINGUFUNK_WEBHOOK_URL = receiver.url;
    process.env.PINGUFUNK_WEBHOOK_TOKEN = "webhook-secret-token-999";

    const payload = {
      event: "download.failed" as const,
      title: "Download fehlgeschlagen: Tatort S01E01",
      message: "Kategorie: tv\nUrsache: HTTP 404",
      severity: "error" as const,
      details: { category: "tv" },
    };

    const genericRes = await sendWebhookNotification(payload, { format: "generic" });
    const ntfyRes = await sendWebhookNotification(payload, { format: "ntfy" });
    const gotifyRes = await sendWebhookNotification(payload, { format: "gotify" });

    expect(genericRes.ok).toBe(true);
    expect(ntfyRes.ok).toBe(true);
    expect(gotifyRes.ok).toBe(true);
    expect(received).toHaveLength(3);

    // 1. Generic JSON
    expect(received[0].headers.authorization).toBe("Bearer webhook-secret-token-999");
    expect(received[0].headers["content-type"]).toContain("application/json");
    const genericBody = JSON.parse(received[0].body);
    expect(genericBody.source).toBe("pingufunk");
    expect(genericBody.event).toBe("download.failed");
    expect(genericBody.details.category).toBe("tv");

    // 2. ntfy
    expect(received[1].headers.authorization).toBe("Bearer webhook-secret-token-999");
    expect(received[1].headers["content-type"]).toContain("text/plain");
    expect(received[1].headers.title).toContain("Download fehlgeschlagen");
    expect(received[1].headers.priority).toBe("high");
    expect(received[1].body).toContain("Kategorie: tv");

    // 3. Gotify
    expect(received[2].headers["x-gotify-key"]).toBe("webhook-secret-token-999");
    expect(received[2].url).toBe("/hook");
    const gotifyBody = JSON.parse(received[2].body);
    expect(gotifyBody.priority).toBe(8);
    expect(gotifyBody.extras.pingufunk.event).toBe("download.failed");
  });

  it("refuses HTTP 302 redirects fail-closed without following the redirect target", async () => {
    let targetHit = false;
    const target = await startMockReceiver((_req, _body, res) => {
      targetHit = true;
      res.writeHead(200);
      res.end("ok");
    });
    closers.push(target.close);

    const redirector = await startMockReceiver((_req, _body, res) => {
      res.writeHead(302, { Location: target.url });
      res.end();
    });
    closers.push(redirector.close);

    process.env.PINGUFUNK_WEBHOOK_URL = redirector.url;
    const result = await sendWebhookNotification(
      {
        event: "notification.test",
        title: "Test",
        message: "Redirect test",
        severity: "info",
      },
      { format: "generic" }
    );

    expect(result.ok).toBe(false);
    expect(result.error?.toLowerCase()).toContain("redirect");
    expect(targetHit).toBe(false);
  });

  it("strips non-ASCII and CRLF characters from ntfy Title headers", () => {
    const req = formatWebhookRequest(
      "ntfy",
      {
        event: "inventory.expiring",
        title: "Mediathek-Ablauf:\r\nÜbermorgen",
        message: "Läuft bald aus",
        severity: "warning",
      },
      null
    );
    expect(req.headers.Title).not.toMatch(/[\r\n]/);
    expect(/^[\x20-\x7E]+$/.test(req.headers.Title)).toBe(true);
  });

  it("formats sync.failed notifications with redaction and distinct ntfy tags", () => {
    const req = formatWebhookRequest(
      "ntfy",
      {
        event: "sync.failed",
        title: "Sync-Störung: Sonarr",
        message: "Sonarr-Synchronisation ist 3× in Folge fehlgeschlagen.",
        severity: "error",
        details: { source: "sonarr", consecutiveFailures: 3, error: "apikey=super-secret-123" },
      },
      "tok-1"
    );
    expect(req.headers.Tags).toBe("rotating_light,pingufunk");
    expect(req.headers.Priority).toBe("high");

    const generic = formatWebhookRequest(
      "generic",
      {
        event: "sync.failed",
        title: "Sync-Störung: Radarr",
        message: "Fehler mit apikey=secret-radarr-key",
        severity: "error",
        details: { source: "radarr", consecutiveFailures: 3, error: "apikey=secret-radarr-key" },
      },
      null
    );
    expect(generic.body).not.toContain("secret-radarr-key");
    expect(JSON.parse(generic.body)).toMatchObject({
      event: "sync.failed",
      severity: "error",
      details: { source: "radarr", consecutiveFailures: 3 },
    });
  });
});

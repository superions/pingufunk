import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as settingsModule from "./settings";
import {
  NOTIFICATION_FORMAT_META,
  NOTIFICATION_FORMATS,
  isValidTelegramChatId,
} from "./notification-format-meta";
import { NOTIFICATION_FORMAT_REGISTRY } from "./notification-formats";
import {
  formatWebhookRequest,
  getWebhookConfig,
  getWebhookStatus,
  notifyLowDiskSpace,
  notifyRestartRecovery,
  notifyWorkerLeaseLost,
  sendWebhookNotification,
  warmNotificationSettingsSnapshot,
  type NotificationFormat,
  type NotificationPayload,
} from "./notifications";
import { redactText } from "./logger";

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

  it("delivers all 6 formats across all 4 events to a local mock receiver and blocks 3xx redirects for every preset (F4.5)", async () => {
    const received: CapturedRequest[] = [];
    const receiver = await startMockReceiver((req, body, res) => {
      received.push({ method: req.method, url: req.url, headers: req.headers, body });
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
    });
    closers.push(receiver.close);

    process.env.PINGUFUNK_WEBHOOK_URL = receiver.url;
    process.env.PINGUFUNK_WEBHOOK_TOKEN = "appToken123456:userKey987654";

    const events: NotificationPayload[] = [
      {
        event: "download.failed",
        title: "Download fehlgeschlagen: Tatort",
        message:
          "Ursache: HTTP 404 bei https://api.telegram.org/bot123456:AAFakeSecretBotTokenValue123456789/sendMessage",
        severity: "error",
        details: { category: "tv", source: "ard" },
      },
      {
        event: "inventory.expiring",
        title: "Mediathek-Ablauf: Doku",
        message: "Läuft in 2 Tagen aus",
        severity: "warning",
        details: { remainingDays: 2 },
      },
      {
        event: "sync.failed",
        title: "Sync-Störung: Sonarr",
        message: "3× in Folge fehlgeschlagen",
        severity: "error",
        details: { source: "sonarr", consecutiveFailures: 3 },
      },
      {
        event: "notification.test",
        title: "Pingufunk Test",
        message: "Alles ok",
        severity: "info",
        details: { test: true },
      },
    ];
    const formats: NotificationFormat[] = [
      "generic",
      "ntfy",
      "gotify",
      "discord",
      "telegram",
      "pushover",
    ];

    for (const format of formats) {
      for (const payload of events) {
        const res = await sendWebhookNotification(payload, {
          format,
          telegramChatId: "-1001234567890",
        });
        expect(res.ok).toBe(true);
        expect(res.format).toBe(format);
      }
    }
    expect(received).toHaveLength(24);

    // Discord embeds (indices 12..15): color-coded + fields + redacted Telegram token
    const discordErr = JSON.parse(received[12].body);
    expect(discordErr.embeds).toHaveLength(1);
    expect(discordErr.embeds[0].color).toBe(0xdc2626);
    expect(discordErr.embeds[0].description).not.toContain("AAFakeSecretBotTokenValue123456789");
    expect(discordErr.embeds[0].fields).toContainEqual({
      name: "category",
      value: "tv",
      inline: true,
    });
    expect(JSON.parse(received[13].body).embeds[0].color).toBe(0xd97706);
    expect(JSON.parse(received[15].body).embeds[0].color).toBe(0x2563eb);

    // Telegram sendMessage (indices 16..19): chat_id + text
    const tgErr = JSON.parse(received[16].body);
    expect(tgErr.chat_id).toBe("-1001234567890");
    expect(tgErr.text).toContain("Download fehlgeschlagen: Tatort");
    expect(tgErr.text).not.toContain("AAFakeSecretBotTokenValue123456789");

    // Pushover messages.json (indices 20..23): token + user + severity->priority (-1/0/1)
    const poErr = JSON.parse(received[20].body);
    expect(poErr).toMatchObject({ token: "appToken123456", user: "userKey987654", priority: 1 });
    expect(JSON.parse(received[21].body).priority).toBe(0);
    expect(JSON.parse(received[23].body).priority).toBe(-1);

    // Redirect blocking holds for every format (discord, telegram, pushover, ...)
    let redirectTargetHit = false;
    const target = await startMockReceiver((_req, _body, res) => {
      redirectTargetHit = true;
      res.writeHead(200).end("ok");
    });
    closers.push(target.close);
    const redirector = await startMockReceiver((_req, _body, res) => {
      res.writeHead(302, { Location: target.url }).end();
    });
    closers.push(redirector.close);
    process.env.PINGUFUNK_WEBHOOK_URL = redirector.url;

    for (const format of formats) {
      const blocked = await sendWebhookNotification(events[3], {
        format,
        telegramChatId: "@pingufunk_channel",
      });
      expect(blocked.ok).toBe(false);
      expect(blocked.error?.toLowerCase()).toContain("redirect");
    }
    expect(redirectTargetHit).toBe(false);
  });

  it("fails closed before fetch on missing/invalid Telegram chat_id or Pushover token pair and redacts webhook paths (F4.5)", async () => {
    let fetchHits = 0;
    const receiver = await startMockReceiver((_req, _body, res) => {
      fetchHits += 1;
      res.writeHead(200).end("ok");
    });
    closers.push(receiver.close);
    process.env.PINGUFUNK_WEBHOOK_URL = receiver.url;

    const payload: NotificationPayload = {
      event: "notification.test",
      title: "Test",
      message: "Check",
      severity: "info",
    };

    // Telegram without chat_id or with malformed chat_id -> zero network calls
    const tgMissing = await sendWebhookNotification(payload, {
      format: "telegram",
      telegramChatId: "",
    });
    expect(tgMissing.ok).toBe(false);
    const tgInvalid = await sendWebhookNotification(payload, {
      format: "telegram",
      telegramChatId: "not valid!",
    });
    expect(tgInvalid.ok).toBe(false);

    // Pushover without token or with malformed pair -> zero network calls
    delete process.env.PINGUFUNK_WEBHOOK_TOKEN;
    const poMissing = await sendWebhookNotification(payload, { format: "pushover" });
    expect(poMissing.ok).toBe(false);
    process.env.PINGUFUNK_WEBHOOK_TOKEN = "single-token-without-colon";
    const poMalformed = await sendWebhookNotification(payload, { format: "pushover" });
    expect(poMalformed.ok).toBe(false);
    expect(fetchHits).toBe(0);

    // Logger redactText masks Telegram /bot<id>:<secret> and Discord /api/webhooks/<id>/<token> paths
    const tgLeaked = redactText(
      "POST https://api.telegram.org/bot987654321:AAFakeSecretBotToken_0123456789/sendMessage failed"
    );
    expect(tgLeaked).not.toContain("987654321:AAFakeSecretBotToken_0123456789");
    expect(tgLeaked).toContain("/bot[REDACTED]/sendMessage");

    const discordLeaked = redactText(
      "POST https://discord.com/api/webhooks/123456789012345678/Secret_Discord-WebhookToken999 failed"
    );
    expect(discordLeaked).not.toContain("Secret_Discord-WebhookToken999");
    expect(discordLeaked).toContain("/api/webhooks/123456789012345678/[REDACTED]");

    // Versioned Discord webhooks (/api/v10/webhooks/...) and Pushover split credentials are also redacted
    const discordV10 = redactText(
      "POST https://discord.com/api/v10/webhooks/123456789012345678/Secret.V10-Token failed"
    );
    expect(discordV10).not.toContain("Secret.V10-Token");
    expect(discordV10).toContain("/api/v10/webhooks/123456789012345678/[REDACTED]");

    process.env.PINGUFUNK_WEBHOOK_TOKEN = "pushoverAppTok99:pushoverUserKey88";
    const poOk = await sendWebhookNotification(payload, { format: "pushover" });
    expect(poOk.ok).toBe(true);
    expect(redactText("err pushoverAppTok99 and pushoverUserKey88")).toBe(
      "err [REDACTED] and [REDACTED]"
    );
  });

  it("keeps NOTIFICATION_FORMAT_META and NOTIFICATION_FORMAT_REGISTRY in 1:1 parity for all 6 formats (E3.5)", () => {
    expect(Object.keys(NOTIFICATION_FORMAT_REGISTRY)).toEqual([...NOTIFICATION_FORMATS]);
    expect(Object.keys(NOTIFICATION_FORMAT_META)).toEqual([...NOTIFICATION_FORMATS]);
    for (const format of NOTIFICATION_FORMATS) {
      expect(NOTIFICATION_FORMAT_META[format].label.length).toBeGreaterThan(0);
      expect(NOTIFICATION_FORMAT_META[format].hint.length).toBeGreaterThan(0);
      expect(typeof NOTIFICATION_FORMAT_REGISTRY[format]).toBe("function");
    }
    expect(NOTIFICATION_FORMAT_META.telegram.requiresTelegramChatId).toBe(true);
    expect(NOTIFICATION_FORMAT_META.pushover.requiresTokenPair).toBe(true);
    expect(isValidTelegramChatId("-1001234567890")).toBe(true);
    expect(isValidTelegramChatId("@pingufunk_news")).toBe(true);
    expect(isValidTelegramChatId("bad chat id")).toBe(false);
  });

  it("retries transient 429/5xx/network errors up to 3 attempts and never retries 4xx or 3xx redirects (Welle 1 P5)", async () => {
    process.env.PINGUFUNK_WEBHOOK_URL = "http://127.0.0.1:9999/hook";
    const payload: NotificationPayload = {
      event: "download.completed",
      title: "Download abgeschlossen: Tatort",
      message: "Kategorie: sonarr",
      severity: "info",
    };

    // 1. Retries 503 -> 429 -> 200 and succeeds on attempt 3
    let retryCalls = 0;
    const retryFetch: typeof fetch = async () => {
      retryCalls++;
      if (retryCalls === 1) return new Response("busy", { status: 503 });
      if (retryCalls === 2) return new Response("rate limited", { status: 429 });
      return new Response("ok", { status: 200 });
    };
    const retryRes = await sendWebhookNotification(payload, {
      format: "generic",
      fetchImpl: retryFetch,
      retryDelaysMs: [1, 1],
    });
    expect(retryRes).toMatchObject({ ok: true, status: 200 });
    expect(retryCalls).toBe(3);

    // 2. Retries transient network errors up to max 3 attempts
    let netCalls = 0;
    const netFetch: typeof fetch = async () => {
      netCalls++;
      if (netCalls < 3) throw new Error("socket hang up");
      return new Response(null, { status: 204 });
    };
    const netRes = await sendWebhookNotification(payload, {
      format: "generic",
      fetchImpl: netFetch,
      retryDelaysMs: [1, 1],
    });
    expect(netRes).toMatchObject({ ok: true, status: 204 });
    expect(netCalls).toBe(3);

    // 3. Never retries 4xx client errors or 3xx redirects
    let clientErrCalls = 0;
    const badReqRes = await sendWebhookNotification(payload, {
      format: "generic",
      fetchImpl: async () => {
        clientErrCalls++;
        return new Response("bad request", { status: 400 });
      },
      retryDelaysMs: [1, 1],
    });
    expect(badReqRes).toMatchObject({ ok: false, status: 400 });
    expect(clientErrCalls).toBe(1);

    let redirectCalls = 0;
    const redirectRes = await sendWebhookNotification(payload, {
      format: "generic",
      fetchImpl: async () => {
        redirectCalls++;
        return new Response(null, { status: 302, headers: { Location: "http://127.0.0.1/x" } });
      },
      retryDelaysMs: [1, 1],
    });
    expect(redirectRes.ok).toBe(false);
    expect(redirectRes.error?.toLowerCase()).toContain("redirect");
    expect(redirectCalls).toBe(1);
  });

  it("formats new operational lifecycle events with distinct ntfy tags and honors operational alert exports (Welle 1 P5)", () => {
    const leaseReq = formatWebhookRequest(
      "ntfy",
      {
        event: "worker.lease_lost",
        title: "Worker-Lease verloren",
        message: "Lease verloren",
        severity: "error",
      },
      null
    );
    expect(leaseReq.headers.Tags).toBe("rotating_light,pingufunk");

    const diskReq = formatWebhookRequest(
      "ntfy",
      {
        event: "system.low_disk",
        title: "Wenig Speicherplatz",
        message: "Nur 100 MiB frei",
        severity: "error",
      },
      null
    );
    expect(diskReq.headers.Tags).toBe("floppy_disk,pingufunk");

    const recoveryReq = formatWebhookRequest(
      "ntfy",
      {
        event: "worker.restart_recovery",
        title: "Neustart-Recovery: 2 unterbrochene Jobs",
        message: "2 Jobs markiert",
        severity: "warning",
      },
      null
    );
    expect(recoveryReq.headers.Tags).toBe("arrows_counterclockwise,pingufunk");

    const completedReq = formatWebhookRequest(
      "ntfy",
      {
        event: "download.completed",
        title: "Download abgeschlossen",
        message: "Fertig",
        severity: "info",
      },
      null
    );
    expect(completedReq.headers.Tags).toBe("white_check_mark,pingufunk");
    expect(typeof notifyWorkerLeaseLost).toBe("function");
    expect(typeof notifyLowDiskSpace).toBe("function");
    expect(typeof notifyRestartRecovery).toBe("function");
  });

  it("reports requeued and failed counts accurately in notifyRestartRecovery (W2.1)", async () => {
    process.env.PINGUFUNK_WEBHOOK_URL = "http://127.0.0.1:9999/hook";
    const boolSpy = vi
      .spyOn(settingsModule, "getBooleanSetting")
      .mockImplementation(async (key) => key === "notifications.onDownloadFailed");
    const enumSpy = vi.spyOn(settingsModule, "getEnumSetting").mockResolvedValue("generic");
    const payloads: Array<{ message: string; details?: Record<string, unknown> }> = [];
    const captureFetch: typeof fetch = async (_url, init) => {
      payloads.push(JSON.parse(String(init?.body)));
      return new Response("ok", { status: 200 });
    };

    try {
      expect(
        await notifyRestartRecovery(
          { count: 2, requeued: 2, failed: 0 },
          { fetchImpl: captureFetch, retryDelaysMs: [1] }
        )
      ).toBe(true);
      expect(payloads[0]?.message).toContain("2 unterbrochene Download-Aufträge");
      expect(payloads[0]?.message).toContain("automatisch neu eingereiht");
      expect(payloads[0]?.details).toEqual({
        interruptedCount: 2,
        requeuedCount: 2,
        failedCount: 0,
      });

      expect(
        await notifyRestartRecovery(
          { count: 3, requeued: 1, failed: 2 },
          { fetchImpl: captureFetch, retryDelaysMs: [1] }
        )
      ).toBe(true);
      expect(payloads[1]?.message).toContain("1 unterbrochene Download-Aufträge");
      expect(payloads[1]?.message).toContain("2 als fehlgeschlagen markiert");
    } finally {
      boolSpy.mockRestore();
      enumSpy.mockRestore();
    }
  });

  it("delivers worker.lease_lost during a first DB outage after snapshot warmup and enforces failure backoff/cooldown (Welle 1 P5)", async () => {
    process.env.PINGUFUNK_WEBHOOK_URL = "http://127.0.0.1:9999/hook";
    const boolSpy = vi
      .spyOn(settingsModule, "getBooleanSetting")
      .mockImplementation(async (key) => key === "notifications.onSyncFailed");
    const enumSpy = vi.spyOn(settingsModule, "getEnumSetting").mockResolvedValue("ntfy");
    const getSpy = vi.spyOn(settingsModule, "getSetting").mockResolvedValue(null);

    try {
      await warmNotificationSettingsSnapshot();

      // Simulate complete DB outage during lease loss.
      boolSpy.mockRejectedValue(new Error("database unavailable"));
      enumSpy.mockRejectedValue(new Error("database unavailable"));
      getSpy.mockRejectedValue(new Error("database unavailable"));

      let attempts = 0;
      const failFetch: typeof fetch = async () => {
        attempts++;
        return new Response("down", { status: 503 });
      };
      const t0 = 10_000_000_000;
      expect(
        await notifyWorkerLeaseLost({
          nowMs: t0,
          fetchImpl: failFetch,
          retryDelaysMs: [1, 1],
        })
      ).toBe(false);
      expect(attempts).toBe(3);

      // Within 5-minute failure backoff -> suppressed (0 extra attempts, no retry storm).
      expect(
        await notifyWorkerLeaseLost({
          nowMs: t0 + 60_000,
          fetchImpl: failFetch,
          retryDelaysMs: [1, 1],
        })
      ).toBe(false);
      expect(attempts).toBe(3);

      // After 5-minute failure backoff -> delivers using warmed ntfy format even while DB is down.
      let receivedTags = "";
      const okFetch: typeof fetch = async (_url, init) => {
        const headers = new Headers(init?.headers);
        receivedTags = headers.get("tags") ?? "";
        return new Response("ok", { status: 200 });
      };
      expect(
        await notifyWorkerLeaseLost({
          nowMs: t0 + 6 * 60_000,
          fetchImpl: okFetch,
          retryDelaysMs: [1, 1],
        })
      ).toBe(true);
      expect(receivedTags).toBe("rotating_light,pingufunk");

      // Within 1-hour success cooldown -> suppressed.
      expect(
        await notifyWorkerLeaseLost({
          nowMs: t0 + 30 * 60_000,
          fetchImpl: okFetch,
          retryDelaysMs: [1, 1],
        })
      ).toBe(false);
    } finally {
      boolSpy.mockRestore();
      enumSpy.mockRestore();
      getSpy.mockRestore();
    }
  });
});

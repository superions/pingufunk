import { ApiClientError, apiFetch } from "./api-client";
import { ENQUEUE_KEY_HEADER, parseEnqueueKey } from "./enqueue-key";

const STORAGE_KEY = "pingufunk.enqueue.v1";
const CAPACITY = 64;
const active = new Set<string>();
const CATEGORY_KEY_PATTERN = /^[A-Za-z0-9._-]{1,64}$/;
const DETERMINISTIC_REJECT_STATUSES = new Set([400, 401, 403, 422, 503]);

export interface UiEnqueueRequest {
  nzb: string;
  fingerprint: string;
  category: string;
}

export class UiEnqueueError extends Error {
  /** True only when server commit state is genuinely ambiguous (timeout, 500/502/504, 409). */
  readonly uncertain: boolean;

  constructor(message: string, options?: { uncertain?: boolean }) {
    super(message);
    this.name = "UiEnqueueError";
    this.uncertain = options?.uncertain ?? true;
  }
}

type Registry = Record<string, string>;

function load(storage: Storage): Registry {
  const raw = storage.getItem(STORAGE_KEY);
  if (raw === null) return {};
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    throw new UiEnqueueError("Gespeicherte Auftragsbestätigung ist ungültig. Queue prüfen.");
  }
  if (
    !value ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    Object.keys(value).length > CAPACITY
  )
    throw new UiEnqueueError("Gespeicherte Auftragsbestätigung ist ungültig. Queue prüfen.");
  for (const [key, intent] of Object.entries(value)) {
    if (
      !/^[a-f\d]{64}:[A-Za-z0-9._-]{1,64}$/.test(key) ||
      typeof intent !== "string" ||
      !/^[a-f\d-]{36}:\d{13}$/i.test(intent)
    )
      throw new UiEnqueueError("Gespeicherte Auftragsbestätigung ist ungültig. Queue prüfen.");
  }
  return value as Registry;
}

function clearPendingKey(storage: Storage, identity: string, key: string): void {
  try {
    const latest = load(storage);
    if (latest[identity] === key) {
      delete latest[identity];
      storage.setItem(STORAGE_KEY, JSON.stringify(latest));
    }
  } catch {
    /* Storage cleanup is best-effort; caller already handles the rejection. */
  }
}

function nonce(): string {
  // getRandomValues works on plain HTTP too; randomUUID/SubtleCrypto need not.
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] & 15) | 64;
  bytes[8] = (bytes[8] & 63) | 128;
  const hex = Array.from(bytes, (n) => n.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}:${Date.now()}`;
}

/**
 * One deliberate UI enqueue attempt.
 * - Deterministic rejections (400/401/403/422/503 maintenance) delete the idempotency key and
 *   throw `UiEnqueueError` with `uncertain: false` so no misleading retry modal appears.
 * - Ambiguous transport/server errors (timeout, 409, 500, 502, 504) keep the idempotency key
 *   across reload and set `uncertain: true`.
 */
export async function enqueueUiNzb(
  request: UiEnqueueRequest,
  newIntent = false,
  storage: Storage = sessionStorage
): Promise<string> {
  if (!/^[a-f\d]{64}$/.test(request.fingerprint))
    throw new UiEnqueueError("Auftragsdaten fehlen. Bitte die Suche erneut laden.", {
      uncertain: false,
    });
  if (!CATEGORY_KEY_PATTERN.test(request.category))
    throw new UiEnqueueError("Ungültige Ziel-Kategorie.", { uncertain: false });
  const identity = `${request.fingerprint}:${request.category}`;
  if (active.has(identity))
    throw new UiEnqueueError("Dieser Auftrag wartet bereits auf Bestätigung.", {
      uncertain: false,
    });
  active.add(identity);
  try {
    const registry = load(storage);
    if (!registry[identity] && Object.keys(registry).length >= CAPACITY)
      throw new UiEnqueueError(
        "Zu viele unbestätigte Aufträge. Queue prüfen, bevor neue Aufträge begonnen werden.",
        { uncertain: true }
      );
    const key = newIntent ? nonce() : (registry[identity] ?? nonce());
    try {
      parseEnqueueKey(key);
    } catch {
      throw new UiEnqueueError(
        "Der Auftragsschlüssel ist abgelaufen oder die Uhrzeit stimmt nicht. Queue prüfen; ein neuer Auftrag kann doppelt laden.",
        { uncertain: true }
      );
    }
    registry[identity] = key;
    storage.setItem(STORAGE_KEY, JSON.stringify(registry));
    let data: unknown;
    try {
      data = await apiFetch<unknown>("/api/downloads", {
        method: "POST",
        headers: { [ENQUEUE_KEY_HEADER]: key },
        body: {
          action: "enqueue",
          category: request.category,
          nzb: request.nzb,
        },
        timeoutMs: 15_000,
      });
    } catch (error) {
      if (error instanceof ApiClientError) {
        if (DETERMINISTIC_REJECT_STATUSES.has(error.status)) {
          clearPendingKey(storage, identity, key);
          const deterministicMessage =
            error.status === 503
              ? "Wartungsmodus aktiv: Schreibvorgänge sind derzeit deaktiviert."
              : error.status === 403
                ? "Anfrage blockiert (CSRF-Prüfung fehlgeschlagen)."
                : error.status === 401
                  ? "Anmeldung erforderlich. Bitte erneut anmelden."
                  : error.message || "Download-Anfrage wurde abgewiesen.";
          throw new UiEnqueueError(deterministicMessage, { uncertain: false });
        }
        throw new UiEnqueueError(
          error.status === 409
            ? "Auftragsschlüssel-Konflikt. Queue prüfen; nicht automatisch neu einreihen."
            : "Der Download wurde nicht bestätigt. Bewusstes Wiederholen verwendet denselben Auftragsschlüssel. Queue prüfen.",
          { uncertain: true }
        );
      }
      throw error;
    }
    if (!data || typeof data !== "object" || Reflect.get(data, "status") !== true)
      throw new UiEnqueueError(
        "Der Download wurde nicht bestätigt. Mit demselben Schlüssel wiederholen oder Queue prüfen.",
        { uncertain: true }
      );
    const ids: unknown = Reflect.get(data, "nzo_ids");
    if (
      !Array.isArray(ids) ||
      ids.length !== 1 ||
      typeof ids[0] !== "string" ||
      !/^[A-Za-z\d_-]{1,128}$/.test(ids[0])
    )
      throw new UiEnqueueError(
        "Die Auftrags-ID wurde nicht bestätigt. Queue prüfen, bevor du erneut einreihst.",
        { uncertain: true }
      );
    clearPendingKey(storage, identity, key);
    return ids[0];
  } catch (error) {
    if (error instanceof UiEnqueueError) throw error;
    throw new UiEnqueueError(
      "Der Download wurde nicht bestätigt oder der Auftragsschlüssel konnte nicht gespeichert werden. Queue prüfen; nicht automatisch neu einreihen.",
      { uncertain: true }
    );
  } finally {
    active.delete(identity);
  }
}

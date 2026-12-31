import { describeError, redactText } from "@/lib/logger";
import type { SourceFacts, SourceModuleId } from "./types";

export const CANARY_BROADCASTERS = [
  "ard",
  "zdf",
  "3sat",
  "arte",
  "srf",
  "rts",
  "orf",
  "kika",
  "phoenix",
] as const;

export type CanaryBroadcaster = (typeof CANARY_BROADCASTERS)[number];
type CanaryStatus = "pass" | "degraded" | "fail";

export interface YtdlpCanaryResult {
  status: CanaryStatus;
  version: string | null;
  extractorChecked: boolean;
  extractorOk: boolean | null;
  durationMs: number;
  note?: string;
  error?: string;
}

export interface CanarySourceResult {
  broadcaster: CanaryBroadcaster;
  sourceModule: SourceModuleId;
  status: CanaryStatus;
  audioLanguage: string | null;
  width: number | null;
  height: number | null;
  availableUntil: string | null;
  subtitleCount: number;
  durationMs: number;
  note?: string;
  error?: string;
}

export interface CanaryReport {
  generatedAt: string;
  summary: { total: number; pass: number; degraded: number; fail: number };
  results: CanarySourceResult[];
  ytdlp?: YtdlpCanaryResult;
}

const URL_RE =
  /\b[a-z][a-z0-9+.-]*:\/\/[^\s"'<>]+|(?:^|(?<=[\s"'(<]))\/\/[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+(?:\/[^\s"'<>]*)?/gi;
const QUERY_RE = /[?&][A-Za-z0-9_.-]+=[^\s"'<>]+/g;
const AUTH_HEADER_RE =
  /\b((?:proxy-)?authorization|api-auth|x-api-key|x-auth-token|x-token)(\s*[:=]\s*)(?:(?:basic|bearer|token|digest)\s+)?[^\s,"';}]+/gi;
const COOKIE_RE = /\b((?:set-)?cookie\s*[:=]\s*)[^\r\n]+/gi;
const UNVERIFIED_LANGS = new Set(["und", "unknown", "mul", "multi", "zxx"]);

export const clampCanaryInt = (
  v: number | undefined,
  fallback: number,
  min: number,
  max: number
): number =>
  typeof v === "number" && Number.isFinite(v)
    ? Math.max(min, Math.min(max, Math.trunc(v)))
    : fallback;

const posDim = (v: number | null | undefined): v is number =>
  typeof v === "number" && Number.isFinite(v) && v > 0;

/** Strip URLs, query parameters, auth headers, cookies, and runtime secrets from canary errors. */
export function sanitizeCanaryError(error: unknown): string {
  const s = describeError(error);
  const rawMsg =
    error instanceof Error ? error.message : typeof error === "string" ? error : (s.message ?? "");
  const raw = [
    s.errorName,
    s.httpStatus !== undefined ? `HTTP ${s.httpStatus}` : "",
    s.code ?? "",
    rawMsg,
  ]
    .filter(Boolean)
    .join(": ")
    .replace(URL_RE, "[REDACTED_URL]")
    .replace(AUTH_HEADER_RE, "$1$2[REDACTED]")
    .replace(COOKIE_RE, "$1[REDACTED]");
  const cleaned = redactText(raw).replace(QUERY_RE, "[REDACTED_QUERY]").replace(/\s+/g, " ").trim();
  return cleaned.slice(0, 160) || "Error";
}

export function makeCanaryFail(
  broadcaster: CanaryBroadcaster,
  sourceModule: SourceModuleId,
  durationMs: number,
  detail: { note?: string; error?: string }
): CanarySourceResult {
  return {
    broadcaster,
    sourceModule,
    status: "fail",
    audioLanguage: null,
    width: null,
    height: null,
    availableUntil: null,
    subtitleCount: 0,
    durationMs,
    ...detail,
  };
}

/** Map a `SourceModule.enrich()` result to deterministic `pass` / `degraded` / `fail` canary status. */
export function classifyCanaryFacts(
  broadcaster: CanaryBroadcaster,
  sourceModule: SourceModuleId,
  facts: SourceFacts | null,
  durationMs: number
): CanarySourceResult {
  if (!facts)
    return makeCanaryFail(broadcaster, sourceModule, durationMs, {
      note: "Source returned no facts",
    });
  const lang =
    typeof facts.audioLanguage === "string" ? facts.audioLanguage.trim().toLowerCase() : "";
  const audioLanguage = lang && !UNVERIFIED_LANGS.has(lang) ? lang : null;
  const dim =
    posDim(facts.width) && posDim(facts.height)
      ? { width: facts.width, height: facts.height }
      : (facts.videoDimensions?.find((d) => posDim(d.width) && posDim(d.height)) ?? null);
  const endsAt =
    facts.sourceAvailability?.state === "declared_rights" ? facts.sourceAvailability.endsAt : null;
  const availableUntil =
    facts.availableUntil instanceof Date && Number.isFinite(facts.availableUntil.getTime())
      ? facts.availableUntil.toISOString()
      : typeof endsAt === "number" && Number.isFinite(endsAt)
        ? new Date(endsAt * 1000).toISOString()
        : null;
  const base = {
    broadcaster,
    sourceModule: facts.sourceModule ?? sourceModule,
    audioLanguage,
    width: dim?.width ?? null,
    height: dim?.height ?? null,
    availableUntil,
    subtitleCount: Math.max(
      facts.subtitleTracks?.length ?? 0,
      facts.subtitleLanguages?.length ?? 0,
      facts.subtitleLanguage ? 1 : 0
    ),
    durationMs,
  };
  if (facts.status === "error")
    return { ...base, status: "fail", note: "Source reported error status" };
  if (facts.status === "fsk_time_gated")
    return {
      ...base,
      status: "degraded",
      note: "Sample currently gated by FSK time window (20/22–06 CET/CEST)",
    };
  if (facts.status === "unavailable")
    return { ...base, status: "fail", note: "Sample unavailable (expired, geoblocked, or DRM)" };
  if (audioLanguage && base.width && base.height) return { ...base, status: "pass" };
  if (audioLanguage)
    return { ...base, status: "degraded", note: "Missing verified video dimensions" };
  if (base.width && base.height)
    return { ...base, status: "degraded", note: "Missing verified audio language" };
  return { ...base, status: "fail", note: "No verified audio language or video dimensions" };
}

import { XMLParser } from "fast-xml-parser";
import { decodeXmlEntities } from "./xml";

/** Hard upper bound for fetched subtitle payloads (10 MiB). */
export const MAX_SUBTITLE_BYTES = 10 * 1024 * 1024;
const TEN_HOURS_MS = 10 * 3600 * 1000;
const SIX_HOURS_MS = 6 * 3600 * 1000;

export interface SubtitleCue {
  startMs: number;
  endMs: number;
  text: string;
}

const ttmlParser = new XMLParser({
  preserveOrder: true,
  ignoreAttributes: false,
  attributeNamePrefix: "@_",
  processEntities: false,
  trimValues: false,
  removeNSPrefix: true,
  parseTagValue: false,
  parseAttributeValue: false,
});

function formatSrtTimestamp(ms: number): string {
  const clamped = Math.max(0, Math.round(ms));
  const hours = Math.floor(clamped / 3_600_000);
  const minutes = Math.floor((clamped % 3_600_000) / 60_000);
  const seconds = Math.floor((clamped % 60_000) / 1_000);
  const millis = clamped % 1_000;
  return `${String(hours).padStart(2, "0")}:${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")},${String(millis).padStart(3, "0")}`;
}

/**
 * Parse TTML/WebVTT timestamps and offset expressions including `h`/`m`/`s`/`ms`,
 * frame offsets (`25f` and `HH:MM:SS:ff`), and TTML tick offsets (`10000000t` with `ttp:tickRate`).
 */
export function parseSubtitleTimestampMs(
  raw: string | undefined,
  frameRate = 25,
  tickRate = 1
): number | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;

  // Offset time: `12.5s`, `1500ms`, `2m`, `1h`, `25f` (frames), or `10000000t` (TTML ticks)
  const offset = /^(\d+(?:\.\d+)?)(h|m|s|ms|f|t)$/i.exec(trimmed);
  if (offset) {
    const val = Number(offset[1]);
    if (!Number.isFinite(val)) return null;
    const unit = offset[2].toLowerCase();
    if (unit === "f") {
      return Math.round((val / Math.max(1, frameRate)) * 1000);
    }
    if (unit === "t") {
      return Math.round((val / Math.max(1, tickRate)) * 1000);
    }
    const mult = unit === "h" ? 3_600_000 : unit === "m" ? 60_000 : unit === "s" ? 1_000 : 1;
    return Math.round(val * mult);
  }

  // Clock time: `HH:MM:SS.mmm`, `HH:MM:SS,mmm`, `MM:SS.mmm`, or `HH:MM:SS:ff`
  const clock = /^(?:(\d{1,2}):)?(\d{2}):(\d{2})(?:[.,](\d{1,3})|:(\d{2}))?$/.exec(trimmed);
  if (!clock) return null;
  const hours = Number(clock[1] ?? 0);
  const minutes = Number(clock[2]);
  const seconds = Number(clock[3]);
  if (minutes > 59 || seconds > 59) return null;

  let millis = 0;
  if (clock[4] !== undefined) {
    millis = Number(clock[4].padEnd(3, "0"));
  } else if (clock[5] !== undefined) {
    const frames = Number(clock[5]);
    millis = Math.round((frames / Math.max(1, frameRate)) * 1000);
  }
  return ((hours * 60 + minutes) * 60 + seconds) * 1000 + millis;
}

function normalizeCueText(raw: string): string {
  return raw
    .split(/\r?\n/)
    .map((line) => line.replace(/[ \t]+/g, " ").trim())
    .filter(Boolean)
    .join("\n")
    .trim();
}

/** Render normalized subtitle cues into UTF-8 SRT, shifting EBU-TT-D 10-hour broadcast offsets to 0. */
export function renderSrtCues(cues: SubtitleCue[]): string {
  const valid = cues
    .map((cue) => ({ ...cue, text: normalizeCueText(cue.text) }))
    .filter((cue) => cue.text.length > 0 && cue.endMs > cue.startMs);

  if (valid.length === 0) {
    throw new Error("No valid subtitle cues found");
  }

  // Normalize EBU-TT-D 10-hour broadcast timecode offset (`10:00:00.000`) back to 00:00:00,000.
  const minStart = Math.min(...valid.map((c) => c.startMs));
  const maxEnd = Math.max(...valid.map((c) => c.endMs));
  const shiftMs = minStart >= TEN_HOURS_MS && maxEnd - minStart < SIX_HOURS_MS ? TEN_HOURS_MS : 0;

  return (
    valid
      .map(
        (cue, idx) =>
          `${idx + 1}\n${formatSrtTimestamp(cue.startMs - shiftMs)} --> ${formatSrtTimestamp(cue.endMs - shiftMs)}\n${cue.text}`
      )
      .join("\n\n") + "\n"
  );
}

/**
 * Strip only genuine WebVTT cue markup tags (`<c.*>`, `<v ...>`, `<b>`, `<u>`, `<ruby>`, `<rt>`,
 * `<lang ...>`, timestamp tags `<00:01:02.000>`), preserving valid SRT `<i>`/`</i>` italics and
 * never corrupting literal `< ... >` comparisons in dialogue text.
 */
const WEBVTT_NON_ITALIC_TAG =
  /<\/?(?:c(?:\.[^>\s]+)?|v(?:\s[^>]*)?|b|u|ruby|rt|lang(?:\s[^>]*)?|\d{1,2}:\d{2}(?::\d{2})?[.,]\d{1,3})>/gi;

function sanitizeWebVttCueLine(rawLine: string): string {
  const stripped = rawLine
    .replace(WEBVTT_NON_ITALIC_TAG, "")
    .replace(/<i(?:\.[^>\s]+)?>/gi, "<i>")
    .replace(/<\/i>/gi, "</i>");
  return decodeXmlEntities(stripped);
}

/** Parse WebVTT (or SRT-compatible timing blocks) into timestamped cues. */
export function parseWebVttCues(text: string): SubtitleCue[] {
  const lines = text.replace(/\r\n/g, "\n").replace(/\r/g, "\n").split("\n");
  const cues: SubtitleCue[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i].trim();
    if (!line || line.startsWith("WEBVTT") || line.startsWith("X-TIMESTAMP-MAP")) {
      i++;
      continue;
    }
    // Skip WebVTT NOTE / STYLE / REGION metadata blocks until the next blank line.
    if (/^(?:NOTE|STYLE|REGION)(?:\s|$)/.test(line)) {
      i++;
      while (i < lines.length && lines[i].trim() !== "") i++;
      continue;
    }

    let timingLine = line;
    if (!timingLine.includes("-->") && i + 1 < lines.length && lines[i + 1].includes("-->")) {
      i++;
      timingLine = lines[i].trim();
    }

    if (!timingLine.includes("-->")) {
      i++;
      continue;
    }

    const parts = timingLine.split("-->");
    const startMs = parseSubtitleTimestampMs(parts[0]?.trim());
    // Strip trailing cue settings (`align:middle line:85%`).
    const endToken = parts[1]?.trim().split(/\s+/)[0];
    const endMs = parseSubtitleTimestampMs(endToken);
    i++;

    const payloadLines: string[] = [];
    while (i < lines.length && lines[i].trim() !== "") {
      payloadLines.push(sanitizeWebVttCueLine(lines[i]));
      i++;
    }

    if (startMs !== null && endMs !== null && endMs > startMs) {
      cues.push({ startMs, endMs, text: payloadLines.join("\n") });
    }
  }
  return cues;
}

type OrderedXmlNode = Record<string, unknown>;

function collectInlineTtmlText(nodes: unknown): string {
  if (!Array.isArray(nodes)) return "";
  let out = "";
  for (const node of nodes as OrderedXmlNode[]) {
    if ("#text" in node && typeof node["#text"] === "string") {
      out += decodeXmlEntities(node["#text"]);
      continue;
    }
    if ("br" in node) {
      out += "\n";
      continue;
    }
    for (const [key, val] of Object.entries(node)) {
      if (key === ":@" || key.startsWith("@_")) continue;
      if (Array.isArray(val)) {
        out += collectInlineTtmlText(val);
      }
    }
  }
  return out;
}

function parseTtmlXml(text: string): SubtitleCue[] {
  // Defense-in-depth against XXE/Billion-Laughs alongside `processEntities: false`.
  if (/<!(?:DOCTYPE|ENTITY)\b/i.test(text)) {
    throw new Error("Unsafe XML DOCTYPE/ENTITY declaration rejected");
  }
  if (!/<(?:\w+:)?tt\b/i.test(text)) {
    throw new Error("Invalid TTML document: missing <tt> root element");
  }

  const parsed = ttmlParser.parse(text) as OrderedXmlNode[];
  const cues: SubtitleCue[] = [];
  let frameRate = 25;
  let tickRate = 1;

  const visit = (nodes: unknown, parentBeginMs: number, parentEndMs: number | null): void => {
    if (!Array.isArray(nodes)) return;
    for (const node of nodes as OrderedXmlNode[]) {
      const attrs = (node[":@"] ?? {}) as Record<string, string>;
      if ("tt" in node) {
        if (attrs["@_frameRate"]) {
          const parsedRate = Number(attrs["@_frameRate"]);
          if (Number.isFinite(parsedRate) && parsedRate > 0 && parsedRate <= 120) {
            frameRate = parsedRate;
          }
        }
        if (attrs["@_tickRate"]) {
          const parsedTick = Number(attrs["@_tickRate"]);
          if (Number.isFinite(parsedTick) && parsedTick > 0 && parsedTick <= 1_000_000_000) {
            tickRate = parsedTick;
          }
        }
      }
      if ("p" in node) {
        const localBegin = parseSubtitleTimestampMs(attrs["@_begin"], frameRate, tickRate);
        const startMs = localBegin !== null ? parentBeginMs + localBegin : null;
        let endMs: number | null = null;
        const localEnd = parseSubtitleTimestampMs(attrs["@_end"], frameRate, tickRate);
        if (localEnd !== null) {
          endMs = parentBeginMs + localEnd;
        } else if (startMs !== null && attrs["@_dur"]) {
          const durMs = parseSubtitleTimestampMs(attrs["@_dur"], frameRate, tickRate);
          if (durMs !== null && durMs > 0) endMs = startMs + durMs;
        } else if (startMs !== null && parentEndMs !== null) {
          endMs = parentEndMs;
        }
        if (endMs !== null && parentEndMs !== null) {
          endMs = Math.min(endMs, parentEndMs);
        }
        const cueText = collectInlineTtmlText(node.p);
        if (startMs !== null && endMs !== null && endMs > startMs && cueText.trim()) {
          cues.push({ startMs, endMs, text: cueText });
        }
        continue;
      }

      let nextBeginMs = parentBeginMs;
      let nextEndMs = parentEndMs;
      if ("body" in node || "div" in node) {
        const containerBegin = parseSubtitleTimestampMs(attrs["@_begin"], frameRate, tickRate);
        if (containerBegin !== null) {
          nextBeginMs = parentBeginMs + containerBegin;
        }
        const containerEnd = parseSubtitleTimestampMs(attrs["@_end"], frameRate, tickRate);
        if (containerEnd !== null) {
          const absEnd = parentBeginMs + containerEnd;
          nextEndMs = nextEndMs !== null ? Math.min(nextEndMs, absEnd) : absEnd;
        } else if (attrs["@_dur"]) {
          const containerDur = parseSubtitleTimestampMs(attrs["@_dur"], frameRate, tickRate);
          if (containerDur !== null && containerDur > 0) {
            const absEnd = nextBeginMs + containerDur;
            nextEndMs = nextEndMs !== null ? Math.min(nextEndMs, absEnd) : absEnd;
          }
        }
      }

      for (const [key, val] of Object.entries(node)) {
        if (key === ":@" || key === "#text") continue;
        if (Array.isArray(val)) visit(val, nextBeginMs, nextEndMs);
      }
    }
  };

  visit(parsed, 0, null);
  return cues;
}

/**
 * Convert TTML/EBU-TT-D XML, WebVTT, or SRT subtitle text into clean UTF-8 SRT.
 * Pure, side-effect-free, XXE-safe, and strictly capped at `MAX_SUBTITLE_BYTES` (10 MiB).
 */
export function convertSubtitleToSrt(
  raw: string | Buffer,
  formatHint?: "vtt" | "ttml" | "xml" | "srt"
): string {
  const byteLength = Buffer.isBuffer(raw) ? raw.byteLength : Buffer.byteLength(raw, "utf8");
  if (byteLength === 0) throw new Error("Empty subtitle payload");
  if (byteLength > MAX_SUBTITLE_BYTES) {
    throw new Error("Subtitle payload exceeds 10 MiB limit");
  }

  const decoded = (Buffer.isBuffer(raw) ? raw.toString("utf8") : raw).replace(/^\uFEFF/, "");
  const trimmed = decoded.trimStart();

  if (formatHint === "vtt" || trimmed.startsWith("WEBVTT")) {
    return renderSrtCues(parseWebVttCues(decoded));
  }
  if (formatHint === "ttml" || formatHint === "xml" || trimmed.startsWith("<")) {
    return renderSrtCues(parseTtmlXml(decoded));
  }
  // Treat plain numbered cue blocks as SRT/VTT-compatible timing blocks.
  return renderSrtCues(parseWebVttCues(decoded));
}

import { z } from "zod";
import { isStreamingUrl } from "./stream-url";
import {
  youtubeSourceReferenceSchema,
  type YoutubeSourceIdentity,
  type YoutubeSourceReference,
} from "./youtube-source";
import {
  mediathekProgrammeIdentitySchema,
  mediathekProgrammePairIdentitySchema,
  type MediathekProgrammeMatch,
} from "./mediathek-programme";

export type JobTransport = "mp4" | "hls" | "youtube";

export type JobProgrammeBinding = MediathekProgrammeMatch & {
  /** Stable hash of the admitted rendition URL for programme revalidation. */
  renditionIdentity?: string;
  /** Admitted source duration in seconds (optional; checked when present). */
  sourceDurationSeconds?: number;
  /** Admitted metadata total duration in seconds (optional; checked when present). */
  metadataDurationSeconds?: number;
  /** Admitted tolerance percentage (optional). */
  tolerancePercent?: number;
};

const programmeBindingSchema = z.union([
  mediathekProgrammeIdentitySchema.extend({
    renditionIdentity: z
      .string()
      .regex(/^[a-f0-9]{64}$/)
      .optional(),
    sourceDurationSeconds: z.number().positive().finite().optional(),
    metadataDurationSeconds: z.number().positive().finite().optional(),
    tolerancePercent: z.number().int().min(0).max(25).optional(),
  }),
  mediathekProgrammePairIdentitySchema.extend({
    renditionIdentity: z
      .string()
      .regex(/^[a-f0-9]{64}$/)
      .optional(),
    sourceDurationSeconds: z.number().positive().finite().optional(),
    metadataDurationSeconds: z.number().positive().finite().optional(),
    tolerancePercent: z.number().int().min(0).max(25).optional(),
  }),
]);

export const jobSpecSchema = z
  .object({
    schema: z.literal("job_spec_v1"),
    transport: z.enum(["mp4", "hls", "youtube"]),
    audioLanguage: z.string().min(2).max(12).nullable().optional(),
    youtubeRef: youtubeSourceReferenceSchema.optional(),
    programmeBinding: programmeBindingSchema.optional(),
  })
  .strict()
  .superRefine((spec, ctx) => {
    if (spec.transport === "youtube" && !spec.youtubeRef) {
      ctx.addIssue({
        code: "custom",
        path: ["youtubeRef"],
        message: "YouTube transport requires youtubeRef",
      });
    }
    if (spec.youtubeRef && spec.transport !== "youtube") {
      ctx.addIssue({
        code: "custom",
        path: ["transport"],
        message: "youtubeRef requires youtube transport",
      });
    }
  });

export type JobSpec = z.infer<typeof jobSpecSchema>;

export class JobSpecError extends Error {
  constructor(message = "Invalid job specification") {
    super(message);
    this.name = "JobSpecError";
  }
}

/** Build a flat job_spec_v1 payload for a release/enqueue. */
export function createJobSpec(input: {
  url: string;
  transport?: JobTransport;
  audioLanguage?: string | null;
  youtubeRef?: YoutubeSourceReference;
  programmeBinding?: JobProgrammeBinding;
}): JobSpec {
  const transport: JobTransport =
    input.transport ?? (input.youtubeRef ? "youtube" : isStreamingUrl(input.url) ? "hls" : "mp4");
  return jobSpecSchema.parse({
    schema: "job_spec_v1",
    transport,
    ...(input.audioLanguage !== undefined ? { audioLanguage: input.audioLanguage } : {}),
    ...(input.youtubeRef ? { youtubeRef: input.youtubeRef } : {}),
    ...(input.programmeBinding ? { programmeBinding: input.programmeBinding } : {}),
  });
}

export function serializeJobSpec(spec: JobSpec): string {
  return JSON.stringify(jobSpecSchema.parse(spec));
}

/**
 * Slim read-only adapter for historical MediaExpectations v1–v7 DB rows so existing
 * queue/history items stay readable and retryable after upgrading to job_spec_v1.
 */
function adaptLegacyExpectations(
  raw: Record<string, unknown>,
  fallbackUrl?: string
): JobSpec | null {
  const version = raw.version;
  if (typeof version !== "number" || !Number.isInteger(version) || version < 1 || version > 7) {
    return null;
  }

  const audioFromDirect =
    typeof raw.audio === "string" && raw.audio.trim() ? raw.audio.trim() : null;
  const sourceAudioObj =
    raw.sourceAudio && typeof raw.sourceAudio === "object"
      ? (raw.sourceAudio as Record<string, unknown>)
      : null;
  const audioFromEvidence =
    sourceAudioObj && typeof sourceAudioObj.language === "string" ? sourceAudioObj.language : null;
  const audioLanguage = audioFromDirect ?? audioFromEvidence;

  // v5: YouTube sourceRef job
  if (version === 5) {
    const parsedRef = youtubeSourceReferenceSchema.safeParse(raw.sourceRef);
    if (!parsedRef.success) return null;
    const candidate = jobSpecSchema.safeParse({
      schema: "job_spec_v1",
      transport: "youtube",
      audioLanguage: audioLanguage ?? parsedRef.data.selection.language,
      youtubeRef: parsedRef.data,
    });
    return candidate.success ? candidate.data : null;
  }

  // v6 / v7: Curated Mediathek programme binding (single or paired episode)
  let programmeBinding: JobProgrammeBinding | undefined;
  if (version === 6 || version === 7) {
    const parsedBinding = programmeBindingSchema.safeParse(raw.sourceProgramme);
    if (!parsedBinding.success) return null;
    const durations =
      raw.durations && typeof raw.durations === "object"
        ? (raw.durations as Record<string, Record<string, unknown> | null>)
        : null;
    const srcSecs =
      typeof durations?.source?.seconds === "number" &&
      Number.isFinite(durations.source.seconds) &&
      durations.source.seconds > 0
        ? durations.source.seconds
        : undefined;
    const metaSecs =
      typeof durations?.metadata?.seconds === "number" &&
      Number.isFinite(durations.metadata.seconds) &&
      durations.metadata.seconds > 0
        ? durations.metadata.seconds
        : undefined;
    const tolPct =
      typeof durations?.metadata?.tolerancePercent === "number" &&
      Number.isInteger(durations.metadata.tolerancePercent) &&
      durations.metadata.tolerancePercent >= 0 &&
      durations.metadata.tolerancePercent <= 25
        ? durations.metadata.tolerancePercent
        : undefined;
    programmeBinding = {
      ...parsedBinding.data,
      ...(srcSecs !== undefined ? { sourceDurationSeconds: srcSecs } : {}),
      ...(metaSecs !== undefined ? { metadataDurationSeconds: metaSecs } : {}),
      ...(tolPct !== undefined ? { tolerancePercent: tolPct } : {}),
    };
  }

  const transport: JobTransport = fallbackUrl && isStreamingUrl(fallbackUrl) ? "hls" : "mp4";
  const candidate = jobSpecSchema.safeParse({
    schema: "job_spec_v1",
    transport,
    ...(audioLanguage !== null ? { audioLanguage } : {}),
    ...(programmeBinding ? { programmeBinding } : {}),
  });
  return candidate.success ? candidate.data : null;
}

/**
 * Parse a flat job_spec_v1 JSON payload (or adapt a historical v1–v7 payload).
 * Fails closed with JobSpecError on malformed/unrecognized payloads.
 */
export function parseJobSpec(value: string | unknown, fallbackUrl?: string): JobSpec {
  let raw: unknown = value;
  if (typeof value === "string") {
    if (value.length > 8192) throw new JobSpecError();
    try {
      raw = JSON.parse(value);
    } catch {
      throw new JobSpecError();
    }
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new JobSpecError();
  }
  const record = raw as Record<string, unknown>;
  if (record.schema === "job_spec_v1") {
    const parsed = jobSpecSchema.safeParse(record);
    if (!parsed.success) throw new JobSpecError();
    return parsed.data;
  }
  const adapted = adaptLegacyExpectations(record, fallbackUrl);
  if (adapted) return adapted;
  throw new JobSpecError();
}

export function readPersistedJobSpec(
  value: string | null | undefined,
  fallbackUrl?: string
): JobSpec | null {
  if (value === null || value === undefined) return null;
  return parseJobSpec(value, fallbackUrl);
}

/** Whether this JobSpec represents a paired double-episode binding (e.g. E04-E05). */
export function isPairedProgrammeJobSpec(spec: JobSpec | null | undefined): boolean {
  return Boolean(spec?.programmeBinding && "targets" in spec.programmeBinding);
}

/**
 * Build a flat job_spec_v1 payload from a matched/browsed ApiResultItem and rendition URL.
 * Freezes transport, proven audioLanguage, optional YouTube ref, and optional curated programme binding.
 */
export function buildReleaseJobSpec(
  item: {
    audioLanguage?: string | null;
    sourceRef?: YoutubeSourceIdentity | YoutubeSourceReference;
    sourceAudioEvidence?: { language: string; mediaIdentity: string };
    duration: number;
  },
  url: string,
  options?: {
    renditionIdentity?: string;
    programmeBinding?: MediathekProgrammeMatch;
    metadataDurationSeconds?: number;
  }
): JobSpec {
  const audioLanguage =
    item.audioLanguage ??
    (item.sourceAudioEvidence &&
    (!options?.renditionIdentity ||
      item.sourceAudioEvidence.mediaIdentity === options.renditionIdentity)
      ? item.sourceAudioEvidence.language
      : null);

  if (item.sourceRef && "selection" in item.sourceRef) {
    return createJobSpec({
      url,
      transport: "youtube",
      audioLanguage: audioLanguage ?? item.sourceRef.selection.language,
      youtubeRef: item.sourceRef,
    });
  }

  return createJobSpec({
    url,
    audioLanguage,
    ...(options?.programmeBinding
      ? {
          programmeBinding: {
            ...options.programmeBinding,
            ...(options.renditionIdentity ? { renditionIdentity: options.renditionIdentity } : {}),
            ...(Number.isFinite(item.duration) && item.duration > 0
              ? { sourceDurationSeconds: item.duration }
              : {}),
            ...(options.metadataDurationSeconds !== undefined
              ? { metadataDurationSeconds: options.metadataDurationSeconds }
              : {}),
          },
        }
      : {}),
  });
}

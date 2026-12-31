import { z } from "zod";

// Prevent Zod v4's browser JIT probe (`new Function`) from triggering strict CSP `script-src: eval` violations.
if (typeof window !== "undefined") {
  z.config({ jitless: true });
}
import { DECISION_REASONS } from "./decision-diagnostics";

const importDiagnosisSchema = z
  .object({
    state: z.enum(["unknown", "unavailable", "blocked", "reported_import", "conflicting"]),
    reason: z.enum([
      "integration_disabled",
      "category_unknown",
      "not_associated",
      "window_limited",
      "request_failed",
      "title_mismatch",
      "language_mismatch",
      "quality_mismatch",
      "path_unavailable",
      "import_blocked",
      "file_mismatch",
      "api_file_associated",
    ]),
  })
  .strip()
  .superRefine((value, ctx) => {
    const allowed = {
      unknown: ["integration_disabled", "category_unknown", "not_associated", "window_limited"],
      unavailable: ["request_failed"],
      blocked: [
        "title_mismatch",
        "language_mismatch",
        "quality_mismatch",
        "path_unavailable",
        "import_blocked",
      ],
      reported_import: ["api_file_associated"],
      conflicting: ["file_mismatch"],
    };
    if (!allowed[value.state].includes(value.reason))
      ctx.addIssue({ code: "custom", message: "Contradictory import evidence" });
  });
export type ImportDiagnosis = z.infer<typeof importDiagnosisSchema>;
export const jobDiagnosisSchema = z
  .object({
    version: z.literal(1),
    job: z.enum([
      "queued",
      "paused",
      "downloading",
      "converting",
      "processing",
      "completed",
      "failed",
    ]),
    file: z.enum(["unverified", "present", "missing", "unsafe", "unavailable"]),
    reason: z.enum(DECISION_REASONS).nullable(),
    import: importDiagnosisSchema,
    checkedAt: z.number().int().positive().safe(),
  })
  .strip()
  .superRefine((value, ctx) => {
    if (value.file === "present" && value.job !== "completed")
      ctx.addIssue({ code: "custom", message: "Present file requires terminal completion" });
  });
export type JobDiagnosis = z.infer<typeof jobDiagnosisSchema>;
export function parseJobDiagnosis(value: unknown): JobDiagnosis | null {
  const result = jobDiagnosisSchema.safeParse(value);
  return result.success ? result.data : null;
}

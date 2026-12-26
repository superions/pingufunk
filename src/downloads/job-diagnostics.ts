import { lstat } from "node:fs/promises";
import { prisma } from "@/lib/db";
import { getDownloadPathMapping } from "@/lib/env";
import {
  getDownloadBasePath,
  localFilePathForRemoval,
  assertLocalFileSafeForRemoval,
  UnsafeDownloadPathError,
} from "@/lib/download-paths";
import { readPersistedJobSpec, isPairedProgrammeJobSpec } from "@/lib/job-spec";
import { jobDiagnosisSchema, type JobDiagnosis } from "@/lib/job-diagnostics";
import { boundedRuntimeRead } from "@/server/runtime-readiness";
import { diagnoseArrImport } from "@/inventory/arr-import-diagnostics";

const pending = new Map<string, Promise<JobDiagnosis | null>>();

async function inspectJob(id: string): Promise<JobDiagnosis | null> {
  const row = await boundedRuntimeRead(
    prisma.download.findUnique({
      where: { id },
      select: {
        id: true,
        title: true,
        category: true,
        status: true,
        size: true,
        filePath: true,
        mediaExpectations: true,
        error: true,
      },
    })
  );
  if (!row) return null;
  const diagnosis: JobDiagnosis = {
    version: 1,
    job: jobDiagnosisSchema.shape.job.parse(row.status),
    file: "unverified",
    reason: row.error?.startsWith("Download failed: ") ? "transfer_failed" : null,
    import: { state: "unknown", reason: "not_associated" },
    checkedAt: Date.now(),
  };
  if (row.status === "completed") {
    if (row.filePath) {
      try {
        const present = await boundedRuntimeRead(
          (async () => {
            const base = await getDownloadBasePath();
            const file = localFilePathForRemoval(
              { ...row, filePath: row.filePath! },
              base,
              getDownloadPathMapping()
            );
            if (!(await assertLocalFileSafeForRemoval(file, base))) return false;
            const stat = await lstat(file, { bigint: true });
            if (
              !stat.isFile() ||
              stat.isSymbolicLink() ||
              stat.size <= BigInt(0) ||
              stat.size !== row.size
            )
              throw new UnsafeDownloadPathError();
            return true;
          })()
        );
        diagnosis.file = present ? "present" : "missing";
      } catch (error) {
        diagnosis.file = error instanceof UnsafeDownloadPathError ? "unsafe" : "unavailable";
      }
    } else diagnosis.file = "missing";
  }
  // Import is independent: a native Arr move can legitimately remove our local file.
  let expected;
  try {
    expected = readPersistedJobSpec(row.mediaExpectations);
  } catch {
    diagnosis.import = { state: "conflicting", reason: "file_mismatch" };
    return jobDiagnosisSchema.parse(diagnosis);
  }
  diagnosis.import = await diagnoseArrImport(
    id,
    row.category,
    isPairedProgrammeJobSpec(expected) &&
      expected?.programmeBinding &&
      "targets" in expected.programmeBinding
      ? expected.programmeBinding
      : undefined
  );
  diagnosis.checkedAt = Date.now();
  return jobDiagnosisSchema.parse(diagnosis);
}

/** Selected job only; coalesce up to eight active read operations, no global reader/cache. */
export function getJobDiagnosis(id: string): Promise<JobDiagnosis | null> {
  const existing = pending.get(id);
  if (existing) return existing;
  if (pending.size >= 8) return Promise.reject(new Error("Diagnosis capacity unavailable"));
  const work = inspectJob(id).finally(() => pending.delete(id));
  pending.set(id, work);
  return work;
}

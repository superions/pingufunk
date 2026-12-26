import { InvalidDownloadInputError } from "@/lib/download-paths";
import { isSafeDownloadUrl } from "@/lib/ip-safety";
import { SourceAdmissionError, type SourceAdmission } from "@/lib/source-admission";
import type { JobSpec } from "@/lib/job-spec";
import { rejectUntypedYoutubeUrl } from "@/lib/youtube-source";

function assertAdmissibleDownloadUrl(url: string): void {
  if (!isSafeDownloadUrl(url)) {
    throw new InvalidDownloadInputError("Unsupported or private download URL");
  }
}

/** Current source policy is checked only for new admission; persisted jobs retain their frozen JobSpec. */
async function prepareSourceAdmission(
  url: string,
  spec?: JobSpec
): Promise<SourceAdmission | undefined> {
  assertAdmissibleDownloadUrl(url);
  if (spec?.programmeBinding) {
    const [{ validateMediathekProgrammeAdmission }, { queryContent }] = await Promise.all([
      import("@/matching/pipeline"),
      import("@/orchestration/content-search"),
    ]);
    await validateMediathekProgrammeAdmission(url, spec, queryContent);
    return;
  }
  if (!spec?.youtubeRef) {
    rejectUntypedYoutubeUrl(url);
    return;
  }
  const { validateYoutubeEnqueue } = await import("@/orchestration/youtube/bindings");
  return validateYoutubeEnqueue(url, spec.youtubeRef);
}

export async function validateReleaseSource(url: string, spec?: JobSpec): Promise<void> {
  await prepareSourceAdmission(url, spec);
}

export function releaseSourceAdmission(
  url: string,
  spec?: JobSpec
): (() => Promise<SourceAdmission | undefined>) | undefined {
  assertAdmissibleDownloadUrl(url);
  if (!spec?.programmeBinding && !spec?.youtubeRef) {
    rejectUntypedYoutubeUrl(url);
    return;
  }
  return async () => {
    try {
      return await prepareSourceAdmission(url, spec);
    } catch (error) {
      if (error instanceof InvalidDownloadInputError) throw error;
      throw new SourceAdmissionError();
    }
  };
}

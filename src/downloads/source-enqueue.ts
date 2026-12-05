import { SourceAdmissionError, type SourceAdmission } from "@/lib/source-admission";
import type { JobSpec } from "@/lib/job-spec";
import { rejectUntypedYoutubeUrl } from "@/lib/youtube-source";

/** Current source policy is checked only for new admission; persisted jobs retain their frozen JobSpec. */
async function prepareSourceAdmission(
  url: string,
  spec?: JobSpec
): Promise<SourceAdmission | undefined> {
  if (spec?.programmeBinding) {
    const { validateMediathekProgrammeAdmission } = await import("@/matching/pipeline");
    await validateMediathekProgrammeAdmission(url, spec);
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
  if (!spec?.programmeBinding && !spec?.youtubeRef) {
    rejectUntypedYoutubeUrl(url);
    return;
  }
  return async () => {
    try {
      return await prepareSourceAdmission(url, spec);
    } catch {
      throw new SourceAdmissionError();
    }
  };
}

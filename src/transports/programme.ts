import type { SourceDownloadContext } from "@/types/provider";
import { SourceDownloadError } from "@/server/download-failure";

/** Preserve programme binding for both direct MP4 and HLS transports. */
export async function verifyProgrammeDownload(
  url: string,
  context: SourceDownloadContext
): Promise<void> {
  if (context.expectations?.programmeBinding) {
    const { revalidateMediathekProgramme } = await import("@/matching/pipeline");
    try {
      await revalidateMediathekProgramme(url, context.expectations, undefined, context.signal);
    } catch {
      throw new SourceDownloadError("Programme source no longer verified");
    }
  }
}

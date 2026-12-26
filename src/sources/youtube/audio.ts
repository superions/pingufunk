import { createHash } from "node:crypto";
import { youtubeRenditionIdentity, type YoutubeSourceReference } from "@/lib/youtube-source";

export function youtubeMediaIdentity(source: YoutubeSourceReference): string {
  return createHash("sha256").update(youtubeRenditionIdentity(source)).digest("hex");
}

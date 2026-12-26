import path from "node:path";
import { getToolBinaryPath } from "@/lib/env";

/** Resolve the configured ffprobe path for the optional capability display. */
export function getFfprobePath(): string {
  return (
    getToolBinaryPath("ffprobe") ||
    path.join(process.cwd(), "ffmpeg", process.platform === "win32" ? "ffprobe.exe" : "ffprobe")
  );
}

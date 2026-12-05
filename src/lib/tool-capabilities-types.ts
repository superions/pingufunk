export type ProcessReadState = "ok" | "missing" | "timeout" | "invalid_response" | "failed";

export interface ToolCapability {
  state: ProcessReadState;
  version: string | null;
}

export type ToolCapabilities = Record<"ffmpeg" | "ffprobe" | "ytdlp", ToolCapability>;

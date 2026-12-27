import { spawn } from "node:child_process";
import { buildSafeChildEnv } from "@/lib/owned-process";

export type ProcessReadState = "ok" | "missing" | "timeout" | "invalid_response" | "failed";

export interface BoundedProcessOptions {
  /**
   * Explicit extra env variables for trusted internal Node scripts (such as
   * `scripts/check-database-schema.mjs`). External media binaries never pass this.
   */
  envOverrides?: Record<string, string | undefined>;
}

/** Read-only capability commands never use a shell or expose their diagnostics. */
export function readBoundedProcess(
  binary: string,
  args: readonly string[],
  timeoutMs = 2000,
  options?: BoundedProcessOptions
): Promise<{ state: ProcessReadState; output: string }> {
  return new Promise((resolve) => {
    const env = buildSafeChildEnv();
    if (options?.envOverrides) {
      for (const [key, value] of Object.entries(options.envOverrides)) {
        if (value !== undefined) env[key] = value;
      }
    }
    const child = spawn(binary, [...args], {
      detached: process.platform !== "win32",
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
      env,
    });
    let settled = false;
    let bytes = 0;
    const chunks: Buffer[] = [];
    const finish = (state: ProcessReadState, terminate = false) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (terminate && child.pid) {
        if (process.platform !== "win32") {
          try {
            process.kill(-child.pid, "SIGKILL");
          } catch {
            child.kill("SIGKILL");
          }
        } else {
          const cleanup = spawn("taskkill", ["/pid", String(child.pid), "/t", "/f"], {
            stdio: "ignore",
            windowsHide: true,
            env: buildSafeChildEnv(),
          });
          cleanup.on("error", () => child.kill("SIGKILL"));
          const cleanupTimer = setTimeout(() => cleanup.kill("SIGKILL"), 1000);
          cleanupTimer.unref();
          cleanup.on("close", () => clearTimeout(cleanupTimer));
        }
      }
      resolve({ state, output: state === "ok" ? Buffer.concat(chunks).toString("utf8") : "" });
    };
    const timer = setTimeout(() => finish("timeout", true), timeoutMs);
    const receive = (chunk: Buffer, stdout: boolean) => {
      if (settled) return;
      bytes += chunk.length;
      if (bytes > 4096 || chunks.length >= 64) return finish("invalid_response", true);
      if (stdout) chunks.push(Buffer.from(chunk));
    };
    child.stdout.on("data", (chunk: Buffer) => receive(chunk, true));
    child.stderr.on("data", (chunk: Buffer) => receive(chunk, false));
    child.on("error", (error: NodeJS.ErrnoException) =>
      finish(error.code === "ENOENT" ? "missing" : "failed")
    );
    child.on("close", (code) => finish(code === 0 ? "ok" : "failed"));
  });
}

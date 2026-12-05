import { spawn } from "node:child_process";

const DEFAULT_KILL_GRACE_MS = 15_000;
const POST_KILL_SETTLE_MS = 100;
const GROUP_POLL_MS = 50;

function isProcessGroupAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0 || process.platform === "win32") return false;
  try {
    process.kill(-pid, 0);
    return true;
  } catch (error) {
    return error?.code !== "ESRCH";
  }
}

function terminateProcessGroup(child, signal) {
  if (!child.pid) return;
  try {
    if (process.platform === "win32") child.kill(signal);
    else process.kill(-child.pid, signal);
  } catch (error) {
    if (error?.code !== "ESRCH") throw error;
  }
}

/**
 * Run a command inside its own POSIX process group with deterministic timeout
 * cleanup. On timeout the full process group receives SIGTERM, then SIGKILL
 * after killGraceMs if any descendant remains alive.
 */
export function runWithProcessTreeTimeout(
  command,
  args,
  {
    timeoutMs,
    killGraceMs = DEFAULT_KILL_GRACE_MS,
    captureOutput = false,
    ...spawnOptions
  }
) {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new Error("timeoutMs must be a positive number");
  }
  if (!Number.isFinite(killGraceMs) || killGraceMs <= 0) {
    throw new Error("killGraceMs must be a positive number");
  }

  return new Promise((resolve) => {
    const startedAt = process.hrtime.bigint();
    const child = spawn(command, args, {
      ...spawnOptions,
      stdio: captureOutput ? ["ignore", "pipe", "pipe"] : spawnOptions.stdio,
      detached: process.platform !== "win32",
    });

    let childError;
    let childStatus = null;
    let childSignal = null;
    let childClosed = false;
    let timedOut = false;
    let settled = false;
    let stdout = "";
    let stderr = "";
    let timeoutTimer;
    let killTimer;
    let pollTimer;
    let settleTimer;

    if (captureOutput) {
      child.stdout?.setEncoding("utf8");
      child.stderr?.setEncoding("utf8");
      child.stdout?.on("data", (chunk) => {
        stdout += chunk;
      });
      child.stderr?.on("data", (chunk) => {
        stderr += chunk;
      });
    }

    const elapsedMs = () => Number((process.hrtime.bigint() - startedAt) / 1_000_000n);

    const cleanup = () => {
      clearTimeout(timeoutTimer);
      clearTimeout(killTimer);
      clearInterval(pollTimer);
      clearTimeout(settleTimer);
      process.off("SIGINT", forwardInterrupt);
      process.off("SIGTERM", forwardTerminate);
    };

    const finish = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve({
        pid: child.pid,
        status: timedOut ? 124 : childStatus,
        signal: childSignal,
        error: childError,
        elapsedMs: elapsedMs(),
        timedOut,
        ...(captureOutput ? { stdout, stderr } : {}),
      });
    };

    const forwardInterrupt = () => terminateProcessGroup(child, "SIGINT");
    const forwardTerminate = () => terminateProcessGroup(child, "SIGTERM");
    process.once("SIGINT", forwardInterrupt);
    process.once("SIGTERM", forwardTerminate);

    child.once("error", (error) => {
      childError = error;
      if (!timedOut) finish();
    });

    child.once("close", (status, signal) => {
      childStatus = status;
      childSignal = signal;
      childClosed = true;
      if (!timedOut) {
        finish();
      } else if (!isProcessGroupAlive(child.pid)) {
        finish();
      }
    });

    timeoutTimer = setTimeout(() => {
      timedOut = true;
      terminateProcessGroup(child, "SIGTERM");
      if (process.platform !== "win32") {
        pollTimer = setInterval(() => {
          if (childClosed && !isProcessGroupAlive(child.pid)) {
            finish();
          }
        }, GROUP_POLL_MS);
        pollTimer.unref();
      }
      killTimer = setTimeout(() => {
        terminateProcessGroup(child, "SIGKILL");
        child.unref();
        settleTimer = setTimeout(finish, POST_KILL_SETTLE_MS);
      }, killGraceMs);
    }, timeoutMs);
  });
}

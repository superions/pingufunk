/** Wait `ms` ms unless aborted; resolves `true` when timer completes, `false` when aborted. */
export function sleepWithAbort(ms: number, signal?: AbortSignal): Promise<boolean> {
  if (signal?.aborted) return Promise.resolve(false);
  if (ms <= 0) return Promise.resolve(true);
  return new Promise<boolean>((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve(false);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve(true);
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/** Wait `ms` ms unless aborted; rejects with `signal.reason` (or Error("Aborted")) when aborted. */
export async function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    throw signal.reason ?? new Error("Aborted");
  }
  const completed = await sleepWithAbort(ms, signal);
  if (!completed) {
    throw signal?.reason ?? new Error("Aborted");
  }
}

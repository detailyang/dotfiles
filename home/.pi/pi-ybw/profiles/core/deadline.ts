/**
 * A cancellable deadline joined with an optional caller signal. Unlike
 * `AbortSignal.timeout()`, the timer is cleared on `dispose()`, so a finished
 * call leaves nothing behind, and `timedOut` tells a timeout from a cancel.
 */
export interface Deadline {
  signal: AbortSignal;
  readonly timedOut: boolean;
  dispose(): void;
}

export function deadline(timeoutMs: number, parent?: AbortSignal): Deadline {
  const controller = new AbortController();
  let timedOut = false;
  const timer = timeoutMs > 0
    ? setTimeout(() => {
      timedOut = true;
      controller.abort(new Error(`timed out after ${timeoutMs}ms`));
    }, timeoutMs)
    : undefined;
  const onAbort = () => controller.abort(parent?.reason);
  if (parent?.aborted) onAbort();
  else parent?.addEventListener("abort", onAbort, { once: true });
  return {
    signal: controller.signal,
    get timedOut() { return timedOut; },
    dispose() {
      if (timer) clearTimeout(timer);
      parent?.removeEventListener("abort", onAbort);
    },
  };
}

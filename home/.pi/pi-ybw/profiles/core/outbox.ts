/**
 * When background executor results reach the coordinator, after pi-subagents'
 * completion-outbox:
 *
 * - Coordinator busy: held until its `turn_end`, after the tool batch and
 *   before the next model call, so it reads them in the next turn.
 * - Coordinator idle: sent after a short hold, so results that finish
 *   together arrive as one message and one turn.
 * - A turn that was aborted or failed keeps them until the run ends.
 * - Print and JSON mode: `take()` hands them to `agent_before_settle`.
 */
export const HOLD_MS = 200;
export const RETRY_BASE_MS = 500;
export const MAX_RETRIES = 5;

export interface OutboxOptions {
  holdMs?: number;
  retryBaseMs?: number;
  maxRetries?: number;
}

export interface OutboxMessage<D> {
  content: string;
  details: D[];
}

export class Outbox<D> {
  private items: Array<{ content: string; details: D }> = [];
  private timer: ReturnType<typeof setTimeout> | undefined;
  private retryTimer: ReturnType<typeof setTimeout> | undefined;
  private retryCount = 0;
  private disposed = false;
  private readonly send: (message: OutboxMessage<D>) => void;
  private readonly busy: () => boolean;
  private readonly holdMs: number;
  private readonly retryBaseMs: number;
  private readonly maxRetries: number;

  constructor(send: (message: OutboxMessage<D>) => void, busy: () => boolean, options: OutboxOptions = {}) {
    this.send = send;
    this.busy = busy;
    this.holdMs = options.holdMs ?? HOLD_MS;
    this.retryBaseMs = options.retryBaseMs ?? RETRY_BASE_MS;
    this.maxRetries = options.maxRetries ?? MAX_RETRIES;
  }

  get size(): number {
    return this.items.length;
  }

  add(content: string, details: D): void {
    if (this.disposed) return;
    this.retryCount = 0;
    this.clearRetry();
    this.items.push({ content, details });
    if (!this.busy()) this.arm();
  }

  onTurnEnd(stopReason: string | undefined): void {
    if (stopReason !== "aborted" && stopReason !== "error") {
      this.retryCount = 0;
      this.clearRetry();
      this.flush();
    }
  }

  /** The coordinator's run ended: deliver what arrived after its last turn. */
  onRunEnd(): void {
    this.retryCount = 0;
    this.clearRetry();
    if (this.items.length > 0) this.arm();
  }

  take(): OutboxMessage<D> | undefined {
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    this.clearRetry();
    if (this.items.length === 0) return undefined;
    const items = this.items;
    this.items = [];
    const content = items.length === 1
      ? items[0]!.content
      : `${items.length} background executors finished.\n\n${items.map((item) => item.content).join("\n\n")}`;
    return { content, details: items.map((item) => item.details) };
  }

  dispose(): void {
    this.disposed = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    this.clearRetry();
    this.retryCount = 0;
    this.items = [];
  }

  private clearRetry(): void {
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = undefined;
  }

  private arm(): void {
    if (this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      // If the coordinator became busy during the hold window, wait for onTurnEnd.
      if (this.busy()) return;
      this.flush();
    }, this.holdMs);
    this.timer.unref?.();
  }

  private scheduleRetry(): void {
    if (this.disposed || this.retryTimer || this.retryCount >= this.maxRetries) return;
    const delayMs = this.retryBaseMs * (2 ** this.retryCount);
    this.retryCount += 1;
    this.retryTimer = setTimeout(() => {
      this.retryTimer = undefined;
      if (this.disposed || this.busy() || this.items.length === 0) return;
      this.flush();
    }, delayMs);
    this.retryTimer.unref?.();
  }

  private flush(): void {
    const items = this.items;
    if (items.length === 0) return;
    const message = this.take();
    if (!message) return;
    try {
      this.send(message);
      this.retryCount = 0;
    } catch {
      // Restore undelivered results if the session is still alive so nothing is silently dropped.
      if (!this.disposed) {
        this.items = [...items, ...this.items];
        this.scheduleRetry();
      }
    }
  }
}

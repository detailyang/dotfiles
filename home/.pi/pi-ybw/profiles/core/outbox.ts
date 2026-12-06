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

export interface OutboxMessage<D> {
  content: string;
  details: D[];
}

export class Outbox<D> {
  private items: Array<{ content: string; details: D }> = [];
  private timer: ReturnType<typeof setTimeout> | undefined;
  private disposed = false;
  private readonly send: (message: OutboxMessage<D>) => void;
  private readonly busy: () => boolean;

  constructor(send: (message: OutboxMessage<D>) => void, busy: () => boolean) {
    this.send = send;
    this.busy = busy;
  }

  get size(): number {
    return this.items.length;
  }

  add(content: string, details: D): void {
    if (this.disposed) return;
    this.items.push({ content, details });
    if (!this.busy()) this.arm();
  }

  onTurnEnd(stopReason: string | undefined): void {
    if (stopReason !== "aborted" && stopReason !== "error") this.flush();
  }

  /** The coordinator's run ended: deliver what arrived after its last turn. */
  onRunEnd(): void {
    if (this.items.length > 0) this.arm();
  }

  take(): OutboxMessage<D> | undefined {
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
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
    this.items = [];
  }

  private arm(): void {
    if (this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      // If the coordinator became busy during the hold window, wait for onTurnEnd.
      if (this.busy()) return;
      this.flush();
    }, HOLD_MS);
    this.timer.unref?.();
  }

  private flush(): void {
    const items = this.items;
    if (items.length === 0) return;
    const message = this.take();
    if (!message) return;
    try {
      this.send(message);
    } catch {
      // Restore undelivered results if the session is still alive so nothing is silently dropped.
      if (!this.disposed) this.items = [...items, ...this.items];
    }
  }
}

/**
 * Executors share one workspace, so the gate orders their access to it:
 *
 * - up to `maxParallel` executors run at once;
 * - checks run alone, after every running executor has finished, so a check
 *   never sees another executor's half-written files;
 * - waiters are served first in, first out, so a waiting check holds back
 *   executors that asked after it.
 *
 * Every run is recorded, so a result can name the files that executors
 * running at the same time also wrote.
 */

export type Lease = { release(): void };

type Waiter = { kind: "executor" | "check"; grant: (lease: Lease) => void };

export interface RunRecord {
  id: number;
  startedAt: number;
  endedAt?: number;
  touchedFiles: string[];
  shellUsed: boolean;
}

export interface Overlap {
  /** Files this run wrote that a concurrent run also wrote. */
  conflicts: string[];
  /** Number of runs that overlapped this one in time. */
  concurrent: number;
  /** A concurrent run used the shell, so it may have changed any file. */
  concurrentShell: boolean;
}

export class WorkspaceGate {
  private executors = 0;
  private checking = false;
  private readonly queue: Waiter[] = [];
  private readonly runs: RunRecord[] = [];
  private nextId = 1;
  maxParallel: number;

  constructor(maxParallel: number) {
    this.maxParallel = maxParallel;
  }

  get running(): number {
    return this.executors;
  }

  get queued(): number {
    return this.queue.filter((waiter) => waiter.kind === "executor").length;
  }

  /** Wait for an executor slot. Resolves undefined if the signal aborts first. */
  executor(signal?: AbortSignal): Promise<Lease | undefined> {
    return this.wait("executor", signal);
  }

  /** Wait until no executor runs, then hold the workspace for checks. */
  quiet(signal?: AbortSignal): Promise<Lease | undefined> {
    return this.wait("check", signal);
  }

  /** Record a run from its start. Call `finish` when it ends. */
  begin(): RunRecord {
    const record: RunRecord = { id: this.nextId++, startedAt: Date.now(), touchedFiles: [], shellUsed: false };
    this.runs.push(record);
    return record;
  }

  finish(record: RunRecord, touchedFiles: string[], shellUsed: boolean): void {
    record.endedAt = Date.now();
    record.touchedFiles = touchedFiles;
    record.shellUsed = shellUsed;
  }

  /** What overlapped `record`. Exact once `quiet()` holds: every overlapping run has finished. */
  overlap(record: RunRecord): Overlap {
    const end = record.endedAt ?? Date.now();
    const others = this.runs.filter((run) => run !== record && run.startedAt <= end && (run.endedAt ?? Infinity) >= record.startedAt);
    const mine = new Set(record.touchedFiles);
    const conflicts = new Set(others.flatMap((run) => run.touchedFiles.filter((file) => mine.has(file))));
    return { conflicts: [...conflicts].sort(), concurrent: others.length, concurrentShell: others.some((run) => run.shellUsed) };
  }

  /** A new user prompt: forget finished runs. */
  reset(): void {
    for (let index = this.runs.length - 1; index >= 0; index -= 1) {
      if (this.runs[index]!.endedAt !== undefined) this.runs.splice(index, 1);
    }
  }

  private wait(kind: Waiter["kind"], signal?: AbortSignal): Promise<Lease | undefined> {
    if (signal?.aborted) return Promise.resolve(undefined);
    return new Promise((resolve) => {
      const waiter: Waiter = {
        kind,
        grant: (lease) => {
          signal?.removeEventListener("abort", onAbort);
          resolve(lease);
        },
      };
      const onAbort = () => {
        const index = this.queue.indexOf(waiter);
        if (index < 0) return;
        this.queue.splice(index, 1);
        resolve(undefined);
        this.pump();
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      this.queue.push(waiter);
      this.pump();
    });
  }

  private pump(): void {
    while (this.queue.length > 0) {
      const head = this.queue[0]!;
      if (head.kind === "executor") {
        if (this.checking || this.executors >= this.maxParallel) return;
        this.executors += 1;
      } else {
        if (this.checking || this.executors > 0) return;
        this.checking = true;
      }
      this.queue.shift();
      head.grant(this.lease(head.kind));
    }
  }

  private lease(kind: Waiter["kind"]): Lease {
    let released = false;
    return {
      release: () => {
        if (released) return;
        released = true;
        if (kind === "executor") this.executors -= 1;
        else this.checking = false;
        this.pump();
      },
    };
  }
}

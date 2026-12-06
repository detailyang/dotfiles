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

import { posix } from "node:path";

export type Lease = { release(): void };

type Waiter = { kind: "executor" | "check"; files?: string[]; grant: (lease: Lease) => void };

function normalizeScope(path: string): string {
  const cleaned = posix.normalize(path.replace(/\\/g, "/").replace(/^@/, "").replace(/^\.\//, "")).replace(/\/+$/, "");
  return cleaned === "." ? "" : cleaned;
}

/** True when two file or directory scopes overlap (identical or one is a prefix of the other). */
export function scopesOverlap(a: readonly string[], b: readonly string[]): boolean {
  for (const rawA of a) {
    const na = normalizeScope(rawA);
    for (const rawB of b) {
      const nb = normalizeScope(rawB);
      if (!na || !nb || na === nb || na.startsWith(`${nb}/`) || nb.startsWith(`${na}/`)) return true;
    }
  }
  return false;
}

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
  private readonly activeScopes = new Map<number, string[]>();
  private nextScopeId = 1;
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

  /** Wait for an executor slot. If `files` are declared, waits while an active executor holds an overlapping scope. */
  executor(signal?: AbortSignal, files?: readonly string[]): Promise<Lease | undefined> {
    const clean = files?.map((f) => f.trim()).filter(Boolean);
    return this.wait("executor", signal, clean?.length ? clean : undefined);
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

  private wait(kind: Waiter["kind"], signal?: AbortSignal, files?: string[]): Promise<Lease | undefined> {
    if (signal?.aborted) return Promise.resolve(undefined);
    return new Promise((resolve) => {
      const waiter: Waiter = {
        kind,
        ...(files ? { files } : {}),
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

  private conflictsActive(files: readonly string[]): boolean {
    for (const active of this.activeScopes.values()) {
      if (scopesOverlap(active, files)) return true;
    }
    return false;
  }

  private pump(): void {
    let index = 0;
    while (index < this.queue.length) {
      const waiter = this.queue[index]!;
      if (waiter.kind === "check") {
        // A waiting check acts as a barrier for executors queued after it.
        if (index > 0 || this.checking || this.executors > 0) return;
        this.checking = true;
        this.queue.shift();
        waiter.grant(this.lease("check"));
        return;
      }
      if (this.checking || this.executors >= this.maxParallel) return;
      if (waiter.files && this.conflictsActive(waiter.files)) {
        // Let a later disjoint executor run while this one waits for its file scope.
        index += 1;
        continue;
      }
      this.executors += 1;
      const scopeId = waiter.files ? this.nextScopeId++ : undefined;
      if (scopeId !== undefined && waiter.files) this.activeScopes.set(scopeId, waiter.files);
      this.queue.splice(index, 1);
      waiter.grant(this.lease("executor", scopeId));
    }
  }

  private lease(kind: Waiter["kind"], scopeId?: number): Lease {
    let released = false;
    return {
      release: () => {
        if (released) return;
        released = true;
        if (kind === "executor") {
          this.executors -= 1;
          if (scopeId !== undefined) this.activeScopes.delete(scopeId);
        } else this.checking = false;
        this.pump();
      },
    };
  }
}

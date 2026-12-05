/** Hard caps, checked before a request starts. */

export interface BudgetLimits {
  maxCallsPerTurn: number;
  maxDelegationsPerTurn: number;
  maxDurationMs: number;
}

export type Reservation = {
  /** Count the call against the run. */
  commit(durationMs?: number): void;
  /** Undo the reservation: the call produced nothing. */
  release(): void;
};

export type Reserve = { ok: true; reservation: Reservation } | { ok: false; reason: string };

export class Budget {
  private advisorCalls = 0;
  private delegations = 0;
  private delegatedMs = 0;
  private executorBusy = false;
  private readonly limits: BudgetLimits;

  constructor(limits: BudgetLimits) {
    this.limits = limits;
  }

  /** A new user prompt: every cap (advisor calls, delegations, delegated time) starts over. */
  startRun(): void {
    this.advisorCalls = 0;
    this.delegations = 0;
    this.delegatedMs = 0;
  }

  /** Remaining delegated wall time in this run. */
  get remainingMs(): number {
    return Math.max(0, this.limits.maxDurationMs - this.delegatedMs);
  }

  snapshot() {
    return {
      advisorCalls: this.advisorCalls, delegations: this.delegations, delegatedMs: this.delegatedMs,
      executorBusy: this.executorBusy, limits: this.limits,
    };
  }

  reserveAdvisor(): Reserve {
    if (this.advisorCalls >= this.limits.maxCallsPerTurn) {
      return { ok: false, reason: `Advisor limit reached: ${this.limits.maxCallsPerTurn} calls in this run. Continue without the advisor.` };
    }
    this.advisorCalls += 1;
    let settled = false;
    return {
      ok: true,
      reservation: {
        commit: () => {
          if (settled) return;
          settled = true;
        },
        release: () => {
          if (settled) return;
          settled = true;
          this.advisorCalls -= 1;
        },
      },
    };
  }

  reserveExecutor(): Reserve {
    if (this.executorBusy) return { ok: false, reason: "Another executor is still running. Wait for its result before delegating again." };
    if (this.delegations >= this.limits.maxDelegationsPerTurn) {
      return { ok: false, reason: `Delegation limit reached: ${this.limits.maxDelegationsPerTurn} in this run. Report progress to the user instead.` };
    }
    if (this.remainingMs <= 0) {
      return { ok: false, reason: `Delegated time limit reached: ${Math.round(this.limits.maxDurationMs / 1000)}s in this run. Report progress to the user instead.` };
    }
    this.delegations += 1;
    this.executorBusy = true;
    let settled = false;
    return {
      ok: true,
      reservation: {
        commit: (durationMs = 0) => {
          if (settled) return;
          settled = true;
          this.executorBusy = false;
          this.delegatedMs += durationMs;
        },
        release: () => {
          if (settled) return;
          settled = true;
          this.executorBusy = false;
          this.delegations -= 1;
        },
      },
    };
  }
}

/**
 * The advisor's per-prompt call cap, checked before a request starts.
 *
 * Executors have no run budget, as in pi-subagents: each one is bounded by its
 * own turn and time limits, and the workspace gate bounds how many run at once.
 */

export interface BudgetLimits {
  maxCallsPerTurn: number;
}

export type Reservation = {
  /** Count the call against the run. */
  commit(): void;
  /** Undo the reservation: the call produced nothing. */
  release(): void;
};

export type Reserve = { ok: true; reservation: Reservation } | { ok: false; reason: string };

export class Budget {
  private advisorCalls = 0;
  private readonly limits: BudgetLimits;

  constructor(limits: BudgetLimits) {
    this.limits = limits;
  }

  /** A new user prompt: the advisor cap starts over. */
  startRun(): void {
    this.advisorCalls = 0;
  }

  snapshot() {
    return { advisorCalls: this.advisorCalls, limits: this.limits };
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
}

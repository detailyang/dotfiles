/**
 * The advisor's per-prompt call cap, checked before a request starts.
 *
 * Executors have no run budget, as in pi-subagents: each one is bounded by its
 * own turn and time limits, and the workspace gate bounds how many run at once.
 */

export interface BudgetLimits {
  maxCallsPerTurn: number;
  /** Optional session-wide advisor cap; 0 or omitted means unlimited. */
  maxCallsPerSession?: number;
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
  private sessionAdvisorCalls = 0;
  private limits: BudgetLimits;

  constructor(limits: BudgetLimits) {
    this.limits = { ...limits };
  }

  /** Update caps in place after `/profile reload`. */
  updateLimits(limits: BudgetLimits): void {
    this.limits = { ...limits };
  }

  /** A new user prompt: the per-turn advisor cap starts over. */
  startRun(): void {
    this.advisorCalls = 0;
  }

  snapshot() {
    return { advisorCalls: this.advisorCalls, sessionAdvisorCalls: this.sessionAdvisorCalls, limits: this.limits };
  }

  reserveAdvisor(): Reserve {
    if (this.advisorCalls >= this.limits.maxCallsPerTurn) {
      return { ok: false, reason: `Advisor limit reached: ${this.limits.maxCallsPerTurn} calls in this run. Continue without the advisor.` };
    }
    const sessionCap = this.limits.maxCallsPerSession ?? 0;
    if (sessionCap > 0 && this.sessionAdvisorCalls >= sessionCap) {
      return { ok: false, reason: `Advisor session limit reached: ${sessionCap} calls in this session. Continue without the advisor.` };
    }
    this.advisorCalls += 1;
    this.sessionAdvisorCalls += 1;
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
          this.advisorCalls = Math.max(0, this.advisorCalls - 1);
          this.sessionAdvisorCalls = Math.max(0, this.sessionAdvisorCalls - 1);
        },
      },
    };
  }
}

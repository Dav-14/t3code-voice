// The quota of the ChatGPT plan that the Codex voice engine draws from (#56). The coding
// agents share it, so voice must leave them enough: the core picks the API engine when
// too little is left.

/** What is left of the plan's quota, in whole percents (0 to 100). */
export interface PlanQuotaReading {
  /** Lowest percentage left across the plan's windows, or null if its quota is unknown. */
  lowestRemainingPercent: number | null;
  /** A limit is reached, or the plan does not say usage is allowed: no session may draw from it. */
  limitReached: boolean;
}

export interface PlanQuota {
  /** Shared Voice startup probe. Never wait for a process on a heartbeat. */
  readyForRecovery?(): boolean;
  /** Throws PlanQuotaError when the quota cannot be read. */
  read(): Promise<PlanQuotaReading>;
}

/** The quota could not be read. The message holds no secret and ends without a period. */
export class PlanQuotaError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PlanQuotaError";
  }
}

// PlanQuota adapter: reads the ChatGPT plan's quota with `account/rateLimits/read`, on a
// short-lived `codex app-server` (#56).

import { type PlanQuota, PlanQuotaError, type PlanQuotaReading } from "../../ports/planQuota.ts";
import {
  ANSWER_TIMEOUT_MS,
  type CodexAppServerOptions,
  type CodexRpc,
  CodexRpcError,
  CodexTimeoutError,
  startPinnedCodex,
  type WireJson,
  withTimeout,
} from "./codexRpc.ts";

// Allow cold startup after a rollout, but keep the retry short so the phone
// still has time to negotiate audio within its 60-second recovery deadline.
const COLD_START_MS = 30_000;

/** Probe the real quota RPC at startup and share its result with the first
 * call. Only a recovery heartbeat retries a failed probe, never a timer. */
export class SharedQuotaProbe implements PlanQuota {
  private readonly quota: PlanQuota;
  private readonly now: () => number;
  private readonly log: (line: string) => void;
  private pending?: Promise<PlanQuotaReading>;
  private snapshot?: { at: number; reading: PlanQuotaReading };
  private retryAt = 0;

  constructor(quota: PlanQuota, now: () => number, log: (line: string) => void) {
    this.quota = quota;
    this.now = now;
    this.log = log;
    this.probe();
  }

  private probe() {
    if (this.pending || this.now() < this.retryAt) return;
    this.pending = this.quota.read();
    this.pending.then(
      (reading) => {
        this.pending = undefined;
        this.snapshot = { at: this.now(), reading };
        this.log("t3-voice: Codex quota probe answered.");
      },
      () => {
        this.pending = undefined;
        this.retryAt = this.now() + 4000;
        this.log("t3-voice: Codex quota probe unavailable.");
      },
    );
  }

  readyForRecovery() {
    if (this.snapshot && this.now() - this.snapshot.at < 10000) return true;
    this.probe();
    return false;
  }

  async read() {
    const snapshot = this.snapshot;
    if (snapshot && this.now() - snapshot.at < 10000) {
      this.snapshot = undefined;
      return snapshot.reading;
    }
    if (!this.pending) return this.quota.read();
    const reading = await this.pending;
    if (this.snapshot?.reading === reading) this.snapshot = undefined;
    return reading;
  }
}

export class CodexPlanQuota implements PlanQuota {
  private readonly options: CodexAppServerOptions;

  constructor(options: CodexAppServerOptions) {
    this.options = options;
  }

  async read(): Promise<PlanQuotaReading> {
    let rpc: CodexRpc | null = null;
    try {
      try {
        rpc = await startPinnedCodex(this.options, undefined, COLD_START_MS);
      } catch (error) {
        // Cold starts can stall during a rollout. The first process is already
        // closed and no quota request or voice turn has been sent yet.
        if (!(error instanceof CodexTimeoutError)) throw error;
        rpc = await startPinnedCodex(this.options);
      }
      const limits = await withTimeout(
        this.options.clock,
        ANSWER_TIMEOUT_MS,
        rpc.request("account/rateLimits/read", { excludeResetCreditDetails: true }),
        "codex did not return the quota in time",
      );
      return readingOf(limits);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      // Codex starts without a login, then refuses the read with a code only.
      const hint = error instanceof CodexRpcError ? "; is `codex login` done for this user?" : "";
      throw new PlanQuotaError(`Codex cannot read the plan's quota: ${message}${hint}`);
    } finally {
      rpc?.close();
    }
  }
}

function readingOf(limits: WireJson): PlanQuotaReading {
  // The `codex` bucket is the one voice and the coding agents draw from.
  const snapshot = limits?.rateLimitsByLimitId?.codex ?? limits?.rateLimits;
  const reachedType = snapshot?.rateLimitReachedType;
  return {
    lowestRemainingPercent: lowestRemainingPercent(snapshot),
    // Codex says null means "unknown": only an explicit true lets voice draw from the plan.
    limitReached:
      limits?.ordinaryUsageAllowed !== true || (reachedType !== null && reachedType !== undefined),
  };
}

function lowestRemainingPercent(snapshot: WireJson): number | null {
  // Primary can be the weekly window on accounts that report only one limit.
  let lowest: number | null = null;
  for (const window of [snapshot?.primary, snapshot?.secondary]) {
    if (window === null || window === undefined) continue;
    const { usedPercent } = window;
    if (!Number.isFinite(usedPercent) || usedPercent < 0 || usedPercent > 100) return null;
    lowest = Math.min(lowest ?? 100, 100 - usedPercent);
  }
  return lowest;
}

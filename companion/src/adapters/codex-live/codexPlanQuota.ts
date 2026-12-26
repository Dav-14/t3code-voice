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

export class CodexPlanQuota implements PlanQuota {
  private readonly options: CodexAppServerOptions;

  constructor(options: CodexAppServerOptions) {
    this.options = options;
  }

  async read(): Promise<PlanQuotaReading> {
    let rpc: CodexRpc | null = null;
    try {
      try {
        rpc = await startPinnedCodex(this.options);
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

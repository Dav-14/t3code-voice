// The plan quota read through a fake Codex app-server, including plans with one window.

import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { CodexPlanQuota } from "../../../../src/adapters/codex-live/codexPlanQuota.ts";
import { CodexRpcError } from "../../../../src/adapters/codex-live/codexRpc.ts";
import { PlanQuotaError } from "../../../../src/ports/planQuota.ts";
import { FakeClock, settle } from "../../fakePorts.ts";
import { FakeCodexRpc, rateLimits } from "./fakes.ts";

function setup() {
  const rpc = new FakeCodexRpc();
  const clock = new FakeClock();
  const quota = new CodexPlanQuota({
    startAppServer: () => rpc,
    clock,
    acceptedVersions: ["0.163.0", "0.167.1"],
  });
  return { rpc, clock, quota };
}

describe("reading the plan's quota from Codex", () => {
  for (const secondAnswers of [true, false]) {
    test(`retries a stalled initialize once, second answers=${secondAnswers}`, async () => {
      const clock = new FakeClock();
      const attempts: FakeCodexRpc[] = [];
      const quota = new CodexPlanQuota({
        startAppServer: () => {
          const rpc = new FakeCodexRpc();
          rpc.answersInitialize = secondAnswers && attempts.length === 1;
          attempts.push(rpc);
          return rpc;
        },
        clock,
        acceptedVersions: ["0.163.0"],
      });
      const reading = quota.read();
      clock.advance(9999);
      await settle();
      assert.equal(attempts.length, 1);
      clock.advance(1);
      await settle();
      assert.equal(attempts.length, 2);
      assert.equal(attempts[0]?.closed, true);
      assert.deepEqual(attempts[0]?.sent("account/rateLimits/read"), []);
      if (secondAnswers) {
        assert.equal((await reading).lowestRemainingPercent, 62);
        assert.equal(attempts[1]?.sent("account/rateLimits/read").length, 1);
      } else {
        clock.advance(10000);
        await assert.rejects(reading, PlanQuotaError);
      }
      assert.equal(attempts.length, 2);
      assert.equal(attempts[1]?.closed, true);
    });
  }

  test("uses the lowest remaining quota across both windows", async () => {
    const { rpc, quota } = setup();
    rpc.limits = rateLimits({ fiveHourUsed: 38, weekUsed: 25 });
    assert.deepEqual(await quota.read(), {
      lowestRemainingPercent: 62,
      limitReached: false,
    });
  });

  test("stops the app-server once the quota is read", async () => {
    const { rpc, quota } = setup();
    await quota.read();
    assert.equal(rpc.closed, true);
  });

  test("says a limit is reached when Codex names one", async () => {
    const { rpc, quota } = setup();
    rpc.limits = rateLimits({ fiveHourUsed: 100, reachedType: "rate_limit_reached" });
    assert.equal((await quota.read()).limitReached, true);
  });

  test("says a limit is reached when the plan no longer allows ordinary usage", async () => {
    const { rpc, quota } = setup();
    rpc.limits = rateLimits({ ordinaryUsageAllowed: false });
    assert.equal((await quota.read()).limitReached, true);
  });

  test("says a limit is reached when Codex does not know whether usage is allowed", async () => {
    const { rpc, quota } = setup();
    rpc.limits = rateLimits({ ordinaryUsageAllowed: null });
    assert.equal((await quota.read()).limitReached, true);
  });

  test("uses the weekly quota when Codex reports it as the only window", async () => {
    const { rpc, quota } = setup();
    rpc.version = "0.167.1";
    const limits = rateLimits({ weekUsed: 25 });
    const snapshot = limits.rateLimitsByLimitId.codex;
    snapshot.primary = snapshot.secondary;
    snapshot.secondary = null;
    rpc.limits = limits;
    assert.deepEqual(await quota.read(), {
      lowestRemainingPercent: 75,
      limitReached: false,
    });
  });

  test("reports unknown quota when Codex returns no windows", async () => {
    const { rpc, quota } = setup();
    const limits = rateLimits();
    limits.rateLimitsByLimitId.codex.primary = null;
    limits.rateLimitsByLimitId.codex.secondary = null;
    rpc.limits = limits;
    assert.equal((await quota.read()).lowestRemainingPercent, null);
  });

  test("reports unknown quota if a reported window lacks usable usage", async () => {
    const { rpc, quota } = setup();
    const limits = rateLimits();
    limits.rateLimitsByLimitId.codex.secondary.usedPercent = null;
    rpc.limits = limits;
    assert.equal((await quota.read()).lowestRemainingPercent, null);
  });

  test("is unreadable on a Codex version that is not pinned", async () => {
    const { rpc, quota } = setup();
    rpc.version = "0.166.0";
    await assert.rejects(quota.read(), PlanQuotaError);
    assert.deepEqual(rpc.sent("account/rateLimits/read"), []);
    assert.equal(rpc.closed, true);
  });

  test("a refused read points the operator to codex login", async () => {
    const { rpc, quota } = setup();
    rpc.limits = new CodexRpcError(-32600);
    await assert.rejects(quota.read(), (error: Error) => {
      assert.match(error.message, /codex answered error -32600/);
      assert.match(error.message, /is `codex login` done for this user\?/);
      return true;
    });
  });

  test("a read that times out does not point to codex login", async () => {
    const { rpc, clock, quota } = setup();
    rpc.limits = new Promise(() => {});
    const reading = quota.read();
    await settle();
    clock.advance(10_000);
    await assert.rejects(reading, (error: Error) => {
      assert.match(error.message, /did not return the quota in time/);
      assert.doesNotMatch(error.message, /codex login/);
      return true;
    });
  });

  test("is unreadable when Codex fails to read it, and stops the app-server", async () => {
    const { rpc, quota } = setup();
    rpc.limits = new Error("the codex app-server exited");
    await assert.rejects(quota.read(), PlanQuotaError);
    assert.equal(rpc.closed, true);
  });
});

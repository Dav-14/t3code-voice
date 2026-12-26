import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { voiceLease } from "../../../../src/adapters/codex-live/voiceContinuity.ts";
import { FakeClock } from "../../fakePorts.ts";

test("a lease survives a restart once and cannot cross devices, sessions or permission modes", (t) => {
  const directory = mkdtempSync(join(tmpdir(), "voice-lease-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const clock = new FakeClock();
  const binding = { thread: "original", codex: "12345678-1234-1234-1234-123456789012" };
  const lease = (recoverFrom?: string, deviceId = "device", access = true) =>
    voiceLease(directory, clock, access, { deviceId, sessionId: "old", recoverFrom });
  const original = lease();
  original.save(binding);
  clock.advance(180000);
  original.end(true);
  clock.advance(90000);
  assert.throws(() => lease("old", "other").claim());
  assert.throws(() => lease("old", "device", false).claim());
  assert.throws(() => lease("incorrect").claim());
  assert.deepEqual(lease("old").claim(), binding);
  assert.throws(() => lease("old").claim());
  original.save(binding);
  original.end(false);
  assert.throws(() => lease("old").claim());
  original.save(binding);
  original.end(true);
  clock.advance(150001);
  assert.throws(() => lease("old").claim());
});

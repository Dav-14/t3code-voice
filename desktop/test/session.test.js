import assert from "node:assert/strict";
import { test } from "node:test";
import { createSession } from "../src/session.js";

test("stopping while opening deletes a late session and only closes once", async () => {
  const opening = Promise.withResolvers();
  const closed = [];
  const call = createSession({
    open: () => opening.promise,
    close: async (id) => {
      closed.push(id);
    },
  });
  const result = call.open("offer", "UTC");
  const stopped = call.end();
  assert.equal(call.end(), stopped);
  await assert.rejects(call.open("another", "UTC"), /déjà en cours/);
  opening.resolve({ id: "late", sdp: "answer" });
  assert.equal(await result, null);
  await stopped;
  assert.deepEqual(closed, ["late"]);
});

test("delivers mute events in order and before DELETE", async () => {
  const firstMute = Promise.withResolvers();
  const events = [];
  const call = createSession({
    open: async () => ({ id: "active", sdp: "answer" }),
    async mute(id, muted) {
      events.push([id, muted]);
      if (muted) await firstMute.promise;
      return true;
    },
    close: async (id) => {
      events.push([id, "close"]);
    },
  });
  assert.equal(await call.open("offer", "UTC"), "answer");
  const mute = call.mute(true);
  const unmute = call.mute(false);
  const stopped = call.end();
  await Promise.resolve();
  assert.deepEqual(events, [["active", true]]);
  firstMute.resolve();
  await Promise.all([mute, unmute, stopped]);
  assert.deepEqual(events, [
    ["active", true],
    ["active", false],
    ["active", "close"],
  ]);
});

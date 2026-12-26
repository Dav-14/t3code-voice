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

test("ending a preview waits for playback dispatch before deleting the preview", async () => {
  const playback = Promise.withResolvers();
  const closed = [];
  const preview = createSession({
    open: async () => ({ id: "preview", sdp: "answer" }),
    play: (id) => {
      assert.equal(id, "preview");
      return playback.promise;
    },
    close: async (id) => closed.push(id),
  });
  await preview.open("offer", "voice");
  const started = preview.play();
  const stopped = preview.end();
  assert.equal(preview.active(), true);
  assert.deepEqual(closed, []);
  playback.resolve();
  await Promise.all([started, stopped]);
  assert.equal(preview.active(), false);
  assert.deepEqual(closed, ["preview"]);
});

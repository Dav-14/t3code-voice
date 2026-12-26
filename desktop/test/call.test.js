import assert from "node:assert/strict";
import { test } from "node:test";
import { createCall } from "../src/call.js";

function fixture(overrides = {}) {
  const track = Object.assign(new EventTarget(), {
    enabled: true,
    stopped: false,
    stop() {
      this.stopped = true;
    },
  });
  const stream = { getTracks: () => [track], getAudioTracks: () => [track] };
  const channel = new EventTarget();
  const peer = Object.assign(new EventTarget(), {
    createDataChannel(label) {
      assert.equal(label, "oai-events");
      return channel;
    },
    addTrack(added) {
      assert.equal(added, track);
      assert.equal(added.enabled, false);
    },
    createOffer: async () => ({ sdp: "offer" }),
    async setLocalDescription(offer) {
      this.localDescription = offer;
    },
    iceGatheringState: "complete",
    async setRemoteDescription(answer) {
      assert.deepEqual(answer, { type: "answer", sdp: "answer" });
    },
    close() {
      this.closed = true;
    },
  });
  const states = [];
  const call = createCall({
    voice: {
      microphone: async () => true,
      open: async () => "answer",
      mute: async () => true,
      end: async () => {},
      ...overrides.voice,
    },
    openMicrophone: overrides.openMicrophone ?? (async () => stream),
    audio: {},
    createPeer: () => peer,
    update: (state, message) => states.push({ state, message }),
  });
  const send = (type) =>
    channel.dispatchEvent(
      new MessageEvent("message", {
        data: JSON.stringify({ type }),
      }),
    );
  return { call, track, stream, peer, states, send };
}

test("withholds speech until ready and waits for unmute acknowledgement", async () => {
  const unmuting = Promise.withResolvers();
  const f = fixture({
    voice: { mute: async (muted) => muted || unmuting.promise },
  });
  await f.call.start();
  assert.equal(f.track.enabled, false);
  f.send("session.updated");
  assert.equal(f.track.enabled, false);
  f.send("session.started");
  assert.equal(f.track.enabled, true);
  await f.call.toggleMute();
  assert.equal(f.track.enabled, false);
  const unmute = f.call.toggleMute();
  assert.equal(f.track.enabled, false);
  unmuting.resolve(true);
  await unmute;
  assert.equal(f.track.enabled, true);
  f.send("session.closed");
  await f.call.stop();
  assert.equal(f.peer.closed, true);
  assert.equal(f.track.stopped, true);
  assert.equal(f.states.at(-1).state, "idle");
});

test("disposes a microphone stream granted after cancellation", async () => {
  const requesting = Promise.withResolvers();
  const capture = Promise.withResolvers();
  const f = fixture({
    openMicrophone: () => {
      requesting.resolve();
      return capture.promise;
    },
  });
  const starting = f.call.start();
  await requesting.promise;
  await f.call.stop();
  capture.resolve(f.stream);
  await starting;
  assert.equal(f.track.stopped, true);
});

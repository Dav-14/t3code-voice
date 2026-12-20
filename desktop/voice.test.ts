import assert from "node:assert/strict";
import { test } from "node:test";
import { DevicePairing, authorizePairing } from "../companion/src/core/pairing.ts";
import { OpaqueTokenAuth } from "../companion/src/adapters/device-auth/opaqueTokenAuth.ts";
import { startHttpApi } from "../companion/src/adapters/http/httpApi.ts";
import { InMemoryConfigStore } from "../companion/test/unit/fakePorts.ts";
import { VoiceClient } from "./voiceClient.ts";
import { createVoiceCall } from "./voiceCall.ts";

test("Desktop pairs on loopback, rotates its token and handles revocation", async (t) => {
  const store = new InMemoryConfigStore();
  let now = Date.now();
  const auth = new OpaqueTokenAuth(store, { now: () => now });
  const pairing = new DevicePairing({ store, auth, now: () => now });
  const events: string[] = [];
  const server = await startHttpApi({
    host: "127.0.0.1",
    port: 0,
    auth,
    devicePairing: pairing,
    activity: () => null,
    voiceSessions: {
      async open(_, request) {
        assert.equal(request.sdpOffer, "v=0 offer");
        return { status: "opened", sessionId: "s1", sdpAnswer: "v=0 answer" };
      },
      handleEvent(_, id, event) {
        events.push(id + ":" + event);
        return true;
      },
      async close(_, id) {
        events.push(id + ":close");
        return true;
      },
    },
  });
  t.after(() => server.close());
  const client = new VoiceClient();
  const run = (action, extra = {}) =>
    client.run({ environmentId: "env", action, ...extra }, async () =>
      Number(new URL(server.url).port),
    );
  const pending = await run("status");
  assert.equal(pending.state, "authorize");
  assert.deepEqual(await run("pair"), pending);
  await authorizePairing(store, now, pending.fingerprint);
  assert.deepEqual(await run("pair"), { state: "ready" });
  assert.equal(store.devices.length, 1);
  now += 31 * 86400000;
  assert.deepEqual(await run("open", { sdp: "v=0 offer" }), {
    state: "opened",
    sessionId: "s1",
    sdp: "v=0 answer",
  });
  now += 86400000;
  await Promise.all(["mute", "unmute", "close"].map((action) => run(action, { sessionId: "s1" })));
  assert.deepEqual(events, ["s1:mute", "s1:unmute", "s1:close"]);
  assert.equal((await run("close", { sessionId: "../other" })).state, "failed");
  store.devices[0].revokedAt = new Date(now).toISOString();
  const revoked = await run("open", { sdp: "v=0 offer" });
  assert.equal(revoked.state, "authorize");
  assert.notEqual(revoked.fingerprint, pending.fingerprint);
});

function fixture(t, voice) {
  const channel = {};
  const track = {
    enabled: true,
    stopped: false,
    stop() {
      this.stopped = true;
    },
  };
  const stream = { getTracks: () => [track], getAudioTracks: () => [track] };
  const states = [];
  const previous = globalThis.RTCPeerConnection;
  globalThis.RTCPeerConnection = class {
    addTrack() {}
    createDataChannel(name) {
      assert.equal(name, "oai-events");
      return channel;
    }
    async createOffer() {
      return { sdp: "v=0 offer" };
    }
    async setLocalDescription(offer) {
      this.localDescription = offer;
    }
    async setRemoteDescription(answer) {
      assert.equal(answer.sdp, "v=0 answer");
    }
    close() {}
  };
  t.after(() => {
    globalThis.RTCPeerConnection = previous;
  });
  const call = createVoiceCall(
    "env",
    voice,
    async () => stream,
    (state) => states.push(state),
  );
  t.after(() => call.stop());
  return {
    call,
    track,
    states,
    emit: (type) => channel.onmessage({ data: JSON.stringify({ type }) }),
  };
}

test("microphone starts on session.started, stays muted on duplicate start and closes on remote end", async (t) => {
  const commands = [];
  const f = fixture(t, async (request) => {
    commands.push(request.action);
    return request.action === "open"
      ? { state: "opened", sessionId: "s1", sdp: "v=0 answer" }
      : { state: "ready" };
  });
  await f.call.start();
  assert.equal(f.track.enabled, false);
  f.emit("session.started");
  assert.equal(f.track.enabled, true);
  await f.call.mute(true);
  f.emit("session.started");
  assert.equal(f.track.enabled, false);
  await f.call.mute(false);
  f.emit("session.closed");
  f.call.stop();
  assert.ok(f.track.stopped);
  assert.deepEqual(commands, ["open", "mute", "unmute", "close"]);
  assert.deepEqual(f.states, ["connecting", "listening", "muted", "listening", "ended"]);
});

test("cancel while the answer is in flight stops recording and closes the late session", async (t) => {
  const opened = Promise.withResolvers();
  const sent = Promise.withResolvers();
  const commands = [];
  const f = fixture(t, async (request) => {
    commands.push(request.action);
    sent.resolve();
    return opened.promise;
  });
  const started = f.call.start();
  await sent.promise;
  f.call.stop();
  assert.ok(f.track.stopped);
  opened.resolve({ state: "opened", sessionId: "late", sdp: "v=0 answer" });
  await started;
  assert.deepEqual(commands, ["open", "close"]);
  assert.deepEqual(f.states, ["connecting", "ended"]);
});

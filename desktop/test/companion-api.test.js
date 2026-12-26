import assert from "node:assert/strict";
import { test } from "node:test";
import { OpaqueTokenAuth } from "../../companion/src/adapters/device-auth/opaqueTokenAuth.ts";
import { startHttpApi } from "../../companion/src/adapters/http/httpApi.ts";
import {
  DevicePairing,
  openPairingWindow,
} from "../../companion/src/core/pairing.ts";
import { InMemoryConfigStore } from "../../companion/test/unit/fakePorts.ts";
import { createCompanion } from "../src/companion.js";
import { createSession } from "../src/session.js";

test("the desktop client pairs and calls the existing companion HTTP adapter", async (t) => {
  const config = new InMemoryConfigStore();
  const now = () => Date.UTC(2026, 0, 1);
  const auth = new OpaqueTokenAuth(config, { now });
  const pairing = new DevicePairing({ store: config, auth, now });
  const { code } = await openPairingWindow(config, now());
  const actions = [];
  const server = await startHttpApi({
    host: "127.0.0.1",
    port: 0,
    auth,
    devicePairing: pairing,
    now,
    preferences: { current: async () => ({}) },
    repositories: { forSession: async () => ({}) },
    voiceSessions: {
      async open(deviceId, offer) {
        actions.push([deviceId, offer.sdpOffer]);
        return {
          status: "opened",
          sessionId: "fake-call",
          sdpAnswer: "v=0\r\n",
        };
      },
      handleEvent(deviceId, id, type) {
        actions.push([deviceId, id, type]);
        return true;
      },
      async close(deviceId, id) {
        actions.push([deviceId, id, "close"]);
        return true;
      },
    },
  });
  t.after(() => server.close());

  let connection;
  const origin = "https://voice.example.test";
  const prefix = "/voice";
  const baseUrl = origin + prefix;
  const companion = createCompanion({
    // The deployed HTTPS tunnel is outside the adapter. Forward only to the loopback test server.
    fetch: (url, options) => {
      assert.equal(url.origin, origin);
      assert.ok(url.pathname.startsWith(`${prefix}/`));
      return fetch(
        new URL(url.pathname.slice(prefix.length), server.url),
        options,
      );
    },
    store: {
      current: () => connection,
      async save(value) {
        connection = value;
      },
    },
    name: "Desktop contract test",
  });
  const call = createSession(companion);
  const qr = `t3voice://pair?${new URLSearchParams({ url: baseUrl, code })}`;
  assert.equal(await companion.pair(qr), baseUrl);
  await assert.rejects(companion.pair(qr), /déjà été utilisé/);
  assert.equal(await call.open("v=0\r\n", "Europe/Paris"), "v=0\r\n");
  assert.equal(await call.mute(true), true);
  await call.end();

  const [device] = await config.loadDevices();
  assert.equal(device.name, "Desktop contract test");
  assert.deepEqual(actions, [
    [device.id, "v=0\r\n"],
    [device.id, "fake-call", "mute"],
    [device.id, "fake-call", "close"],
  ]);
});

test("desktop repairs only an opted-in call after close, even after restart", async (t) => {
  const events = [];
  const synced = Promise.withResolvers();
  let enabled = false;
  const text = "Vous · Bonjour\n\nAssistant · Salut";
  const server = await startHttpApi({
    host: "127.0.0.1",
    port: 0,
    auth: {
      authenticate: async () => ({
        device: { id: "d1" },
        replacementToken: null,
      }),
    },
    preferences: { current: async () => ({}) },
    repositories: { forSession: async () => ({ archiveVoice: enabled }) },
    voiceSessions: {
      open: async () => ({
        status: "opened",
        sessionId: "current",
        sdpAnswer: "v=0 answer",
      }),
      close: async () => {
        events.push("close");
        return false;
      },
      syncTranscript(device, id, body) {
        events.push([device, id, body]);
        synced.resolve();
        return "saved";
      },
    },
  });
  t.after(() => server.close());
  const call = createSession(
    createCompanion({
      store: {
        current: () => ({
          baseUrl: "https://voice.example.test",
          token: "test",
        }),
      },
      fetch: (url, opts) => fetch(new URL(url.pathname, server.url), opts),
    }),
  );
  for (enabled of [false, true]) {
    await call.open("v=0 offer", "UTC");
    await Promise.all([call.end(text), call.end(text)]);
  }
  await synced.promise;
  assert.deepEqual(events, ["close", "close", ["d1", "current", text]]);
});

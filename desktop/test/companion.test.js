import assert from "node:assert/strict";
import { test } from "node:test";
import {
  createCompanion,
  parsePairingLink,
  storedPairing,
} from "../src/companion.js";

const origin = "https://voice.example.test";
function link(address = origin) {
  return `t3voice://pair?${new URLSearchParams({ url: address, code: "one-time" })}`;
}

test("decodes the existing CLI pairing URI and accepts HTTPS addresses with a proxy prefix", () => {
  assert.deepEqual(parsePairingLink(link()), {
    baseUrl: origin,
    code: "one-time",
  });
  assert.deepEqual(parsePairingLink(link(`${origin}/voice/edge/`)), {
    baseUrl: `${origin}/voice/edge`,
    code: "one-time",
  });
  assert.deepEqual(storedPairing({ origin, token: "legacy" }), {
    baseUrl: origin,
    token: "legacy",
  });
  for (const address of [
    "http://voice.example.test",
    "https://user@voice.example.test",
    `${origin}/prefix%2fother`,
    `${origin}/voice/%2e%2e`,
    `${origin}/voice/../child`,
    `${origin}/voice\\child`,
    `${origin}/voice\n`,
    `${origin}//other`,
    `${origin}?a=1`,
    `${origin}#x`,
    "file:///tmp/config",
  ]) {
    assert.throws(() => parsePairingLink(link(address)), /lien de jumelage/);
  }
  assert.throws(
    () => parsePairingLink(`${link()}&code=duplicate`),
    /lien de jumelage/,
  );
});

test("uses the current server's routes and rotates the token before mute and close", async () => {
  let pairing;
  const requests = [];
  const responses = [
    Response.json({ token: "first" }),
    Response.json(
      { sessionId: "session-1", sdp: "v=0\r\n" },
      {
        status: 201,
        headers: { "t3voice-token": "rotated" },
      },
    ),
    new Response(null, { status: 204 }),
    new Response(null, { status: 404 }),
  ];
  const companion = createCompanion({
    name: "Desktop test fixture",
    fetch: async (url, options) => {
      requests.push({ url: url.toString(), ...options });
      return responses.shift();
    },
    store: {
      current: () => pairing,
      save: async (value) => {
        pairing = value;
      },
    },
  });
  assert.equal(await companion.pair(link()), origin);
  assert.deepEqual(await companion.open("v=0\r\n", "Europe/Paris"), {
    id: "session-1",
    sdp: "v=0\r\n",
  });
  assert.equal(await companion.mute("session-1", true), true);
  await companion.close("session-1");
  assert.equal(pairing.token, "rotated");
  assert.deepEqual(
    requests.map(({ url, method, headers }) => [
      url,
      method,
      headers.authorization,
    ]),
    [
      [`${origin}/pair`, "POST", undefined],
      [`${origin}/sessions`, "POST", "Bearer first"],
      [`${origin}/sessions/session-1/events`, "POST", "Bearer rotated"],
      [`${origin}/sessions/session-1`, "DELETE", "Bearer rotated"],
    ],
  );
  assert.ok(requests.every(({ redirect }) => redirect === "error"));
  assert.deepEqual(JSON.parse(requests[0].body), {
    code: "one-time",
    name: "Desktop test fixture",
  });
  assert.deepEqual(JSON.parse(requests[1].body), {
    sdp: "v=0\r\n",
    timeZone: "Europe/Paris",
  });
  assert.deepEqual(JSON.parse(requests[2].body), { type: "mute" });
});

test("desktop panels use the paired origin and a slow history request does not block call cleanup", async () => {
  const baseUrl = `${origin}/prefix`;
  let pairing = { baseUrl, token: "old" };
  const historyResponse = Promise.withResolvers();
  const requests = [];
  const companion = createCompanion({
    store: {
      current: () => pairing,
      save: async (value) => {
        pairing = value;
      },
    },
    fetch: async (url, options) => {
      requests.push([
        url.pathname,
        options.method,
        options.headers.authorization,
      ]);
      if (url.pathname.endsWith("/activity")) {
        return Response.json(
          { running: [], finished: [] },
          {
            headers: { "t3voice-token": "new" },
          },
        );
      }
      if (options.method === "GET") return historyResponse.promise;
      return new Response(null, {
        status: options.method === "DELETE" ? 404 : 204,
      });
    },
  });
  await companion.activity();
  const history = companion.history();
  await companion.close("call");
  historyResponse.resolve(
    Response.json(
      { transcripts: [] },
      {
        headers: { "t3voice-token": "latest" },
      },
    ),
  );
  await history;
  await companion.exportTranscript("session-1");
  await companion.deleteTranscript("session-1");
  assert.throws(
    () => companion.exportTranscript("../voice-settings"),
    /invalide/,
  );
  assert.deepEqual(requests, [
    ["/prefix/activity", "GET", "Bearer old"],
    ["/prefix/transcripts", "GET", "Bearer new"],
    ["/prefix/sessions/call", "DELETE", "Bearer new"],
    ["/prefix/transcripts/session-1/export", "POST", "Bearer latest"],
    ["/prefix/transcripts/session-1", "DELETE", "Bearer latest"],
  ]);
});

test("failed recovery retries once on the same pairing, never after forgetting", async () => {
  let pairing = { baseUrl: origin, token: "device" };
  const uploads = [];
  const client = createCompanion({
    store: {
      current: () => pairing,
      forget() {
        pairing = undefined;
      },
    },
    fetch: async (url, options) => {
      if (url.pathname === "/sessions")
        return Response.json(
          { sessionId: "next", sdp: "v=0 answer", transcriptSync: true },
          { status: 201 },
        );
      uploads.push([
        url.pathname,
        JSON.parse(options.body),
        options.headers.authorization,
      ]);
      return new Response(null, { status: 503 });
    },
  });
  const text = "Assistant · Bonjour";
  await client.recover("before", text);
  await client.open("v=0 offer", "UTC");
  await client.open("v=0 offer", "UTC");
  assert.deepEqual(
    uploads,
    Array(2).fill(["/transcripts/before/sync", { text }, "Bearer device"]),
  );
  await client.recover("discard", text);
  await client.forget();
  pairing = { baseUrl: origin, token: "other" };
  await client.open("v=0 offer", "UTC");
  assert.equal(uploads.length, 3);
});

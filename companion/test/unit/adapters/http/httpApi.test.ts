// Seam 2: real HTTP requests against the companion's API, built on in-memory fakes.

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { afterEach, describe, test } from "node:test";
import { revokeDevice } from "../../../../src/adapters/cli/devices.ts";
import {
  RepositoryCatalog,
  sidecarPolicy,
} from "../../../../src/adapters/config/repositoryCatalog.ts";
import { OpaqueTokenAuth } from "../../../../src/adapters/device-auth/opaqueTokenAuth.ts";
import { type HttpApiOptions, startHttpApi } from "../../../../src/adapters/http/httpApi.ts";
import { DeviceRepositories } from "../../../../src/core/deviceRepositories.ts";
import { DevicePairing, openPairingWindow } from "../../../../src/core/pairing.ts";
import { VoicePreferences } from "../../../../src/core/voicePreferences.ts";
import { VoiceSessionManager } from "../../../../src/core/voiceSessions.ts";
import { DEFAULT_SESSION_LIMITS, DEFAULT_VOICE } from "../../../../src/ports/configStore.ts";
import type { PairedDevice } from "../../../../src/ports/deviceAuth.ts";
import type { TranscriptArchive } from "../../../../src/ports/transcriptArchive.ts";
import { pairedDevice } from "../../builders.ts";
import {
  FakeClock,
  FakeDeviceAuth,
  FakePlanQuota,
  FakeVoiceEngine,
  InMemoryConfigStore,
  InMemoryTaskRegistry,
  settle,
  unusedAnnouncements,
  unusedVoiceTasks,
} from "../../fakePorts.ts";

// Every route of the spec (#15, "HTTP API"). POST /pair takes a pairing code instead of a
// token, and answers 401 the same way while no pairing window is open.
const ROUTES: Array<[string, string]> = [
  ["POST", "/pair"],
  ["POST", "/voice-preview"],
  ["POST", "/voice-preview/s1/play"],
  ["DELETE", "/voice-preview/s1"],
  ["POST", "/sessions"],
  ["POST", "/sessions/s1/events"],
  ["GET", "/sessions/s1"],
  ["DELETE", "/sessions/s1"],
  ["PUT", "/devices/me/push"],
  ["POST", "/requests/r1/respond"],
  ["GET", "/activity"],
  ["GET", "/transcripts"],
  ["GET", "/transcripts/s1"],
  ["DELETE", "/transcripts/s1"],
  ["POST", "/transcripts/s1/export"],
  ["GET", "/repositories"],
  ["PUT", "/repositories"],
  ["GET", "/voice-settings"],
  ["PUT", "/voice-settings"],
];

let stopServer: (() => Promise<void>) | null = null;

afterEach(async () => {
  await stopServer?.();
  stopServer = null;
});

function legacyRepositories(legacy?: TranscriptArchive) {
  return new DeviceRepositories({
    store: Object.assign(new InMemoryConfigStore(), {
      devices: [pairedDevice(), pairedDevice({ id: "d2" })],
    }),
    skills: new RepositoryCatalog(undefined),
    archive: () => {
      throw new Error("No Brain catalog");
    },
    legacy,
  });
}

async function startApi(options: Partial<HttpApiOptions> = {}): Promise<string> {
  const api = await startHttpApi({
    repositories: legacyRepositories(),
    preferences: new VoicePreferences(
      Object.assign(new InMemoryConfigStore(), {
        devices: [pairedDevice(), pairedDevice({ id: "d2" })],
      }),
      DEFAULT_VOICE,
      async () => [],
      async () => [],
    ),
    host: "127.0.0.1",
    port: 0,
    auth: new FakeDeviceAuth(),
    devicePairing: new DevicePairing({
      store: new InMemoryConfigStore(),
      auth: new FakeDeviceAuth(),
    }),
    activity: () => ({ running: [], finished: [] }),
    voiceSessions: new VoiceSessionManager({
      engine: new FakeVoiceEngine(),
      shell: () => null,
      announcements: unusedAnnouncements(),
      registry: new InMemoryTaskRegistry(),
      limits: DEFAULT_SESSION_LIMITS,
      isRevoked: async () => false,
      tasks: unusedVoiceTasks(),
      clock: new FakeClock(),
      log: () => {},
    }),
    ...options,
  });
  stopServer = api.close;
  return api.url;
}

describe("HTTP API authentication", () => {
  test("every route answers 401 with no detail when the request has no token", async () => {
    const url = await startApi();

    for (const [method, path] of ROUTES) {
      const response = await fetch(`${url}${path}`, { method });
      assert.equal(response.status, 401, `${method} ${path}`);
      assert.equal(await response.text(), "", `${method} ${path}`);
    }
  });

  test("an unknown token and a malformed header are rejected like a missing token", async () => {
    const auth = new FakeDeviceAuth();
    auth.addDevice("good-token");
    const url = await startApi({ auth });

    for (const authorization of [
      "Bearer wrong-token",
      "good-token",
      "Basic good-token",
      "Bearer",
    ]) {
      const response = await fetch(`${url}/activity`, { headers: { authorization } });
      assert.equal(response.status, 401, authorization);
      assert.equal(await response.text(), "", authorization);
    }
  });

  test("a valid token gets past the check", async () => {
    const auth = new FakeDeviceAuth();
    auth.addDevice("good-token");
    const url = await startApi({ auth });

    const response = await fetch(`${url}/activity`, {
      headers: { authorization: "Bearer good-token" },
    });
    assert.equal(response.status, 200);
  });

  test("a revoked token is rejected on the next request", async () => {
    const auth = new FakeDeviceAuth();
    auth.addDevice("good-token");
    const url = await startApi({ auth });
    const request = () =>
      fetch(`${url}/activity`, { headers: { authorization: "Bearer good-token" } });

    assert.equal((await request()).status, 200);
    auth.revoke("good-token");
    assert.equal((await request()).status, 401);
  });
});

describe("HTTP API with opaque device tokens", () => {
  const TOKEN = "kq3V8o2Yc1rJm0bT6wXpZf4hN9sL7dAeGuQiRyEvOtM";

  const storedDevice = (fields: Partial<PairedDevice> = {}) =>
    pairedDevice({ tokenSha256: createHash("sha256").update(TOKEN).digest("hex"), ...fields });

  async function requestWith(devices: PairedDevice[], token: string): Promise<number> {
    const store = new InMemoryConfigStore();
    store.devices = devices;
    const url = await startApi({ auth: new OpaqueTokenAuth(store) });
    const response = await fetch(`${url}/activity`, {
      headers: { authorization: `Bearer ${token}` },
    });
    await response.body?.cancel();
    return response.status;
  }

  test("a token whose hash is in the device list gets past the check", async () => {
    assert.equal(await requestWith([storedDevice()], TOKEN), 200);
  });

  test("the stored hash is not a token", async () => {
    assert.equal(await requestWith([storedDevice()], storedDevice().tokenSha256), 401);
  });

  test("a revoked device is rejected", async () => {
    const revoked = storedDevice({ revokedAt: "2026-10-26T11:00:00.000Z" });
    assert.equal(await requestWith([revoked], TOKEN), 401);
  });

  test("nothing gets past the check while no device is paired", async () => {
    assert.equal(await requestWith([], TOKEN), 401);
  });
});

describe("HTTP API rate limits", () => {
  const generous = { limit: 100, windowMs: 60_000 };

  test("an IP that sends too many requests gets 429, even without a token", async () => {
    const url = await startApi({
      limits: { perIp: { limit: 2, windowMs: 60_000 }, perDevice: generous },
    });

    assert.equal((await fetch(`${url}/activity`)).status, 401);
    assert.equal((await fetch(`${url}/activity`)).status, 401);
    const limited = await fetch(`${url}/activity`);
    assert.equal(limited.status, 429);
    assert.equal(limited.headers.get("retry-after"), "60");
    assert.equal(await limited.text(), "");
  });

  test("the client IP comes from the configured header, so callers behind a tunnel are counted apart", async () => {
    const url = await startApi({
      clientIpHeader: "cf-connecting-ip",
      limits: { perIp: { limit: 1, windowMs: 60_000 }, perDevice: generous },
    });
    const from = (ip: string) => fetch(`${url}/activity`, { headers: { "cf-connecting-ip": ip } });

    assert.equal((await from("203.0.113.1")).status, 401);
    assert.equal((await from("203.0.113.2")).status, 401);
    assert.equal((await from("203.0.113.1")).status, 429);
  });

  test("without a configured header, the header is ignored", async () => {
    const url = await startApi({
      limits: { perIp: { limit: 1, windowMs: 60_000 }, perDevice: generous },
    });
    const from = (ip: string) => fetch(`${url}/activity`, { headers: { "cf-connecting-ip": ip } });

    assert.equal((await from("203.0.113.1")).status, 401);
    assert.equal((await from("203.0.113.2")).status, 429);
  });

  test("IPv6 callers in the same /64 share one count", async () => {
    const url = await startApi({
      clientIpHeader: "cf-connecting-ip",
      limits: { perIp: { limit: 1, windowMs: 60_000 }, perDevice: generous },
    });
    const from = (ip: string) => fetch(`${url}/activity`, { headers: { "cf-connecting-ip": ip } });

    assert.equal((await from("2001:db8:1:2::1")).status, 401);
    assert.equal((await from("2001:db8:1:2:ffff:ffff:ffff:ffff")).status, 429);
    assert.equal((await from("2001:db8:1:3::1")).status, 401);
  });

  test("a header that lists several IPs counts the last one, which the proxy added", async () => {
    const url = await startApi({
      clientIpHeader: "x-forwarded-for",
      limits: { perIp: { limit: 1, windowMs: 60_000 }, perDevice: generous },
    });
    const from = (ip: string) => fetch(`${url}/activity`, { headers: { "x-forwarded-for": ip } });

    assert.equal((await from("198.51.100.1, 203.0.113.9")).status, 401);
    assert.equal((await from("198.51.100.2, 203.0.113.9")).status, 429);
  });

  test("404 diagnostics correlate the response without logging request data", async () => {
    const auth = new FakeDeviceAuth();
    auth.addDevice("phone-1", { id: "d1", name: "Phone" });
    const logs: string[] = [];
    const url = await startApi({ auth, log: (line) => logs.push(line) });
    const headers = { authorization: "Bearer phone-1", "t3voice-error-id": "untrusted" };
    const seen = new Set<string>();
    for (const [path, route] of [
      ["/sessions/private-id/", "sessions-unmatched"],
      ["/t3-voice/sessions/private-id", "unstripped-prefix"],
      ["/transcripts/private-id", "transcripts"],
      ["/private-id", "other"],
    ] as const) {
      const result = await fetch(`${url}${path}?key=private-data`, { headers });
      assert.equal(result.status, 404);
      const id = result.headers.get("t3voice-error-id");
      assert.ok(id && /^[a-f0-9-]{36}$/.test(id));
      assert.ok(!seen.has(id));
      seen.add(id);
      assert.equal(result.headers.get("cache-control"), "no-store");
      assert.deepEqual(logs.splice(0), [`t3-voice: HTTP 404 method=GET route=${route} id=${id}`]);
    }
    const ok = await fetch(`${url}/sessions/private-id`, { headers });
    assert.equal(ok.status, 200);
    assert.equal(ok.headers.get("t3voice-error-id"), null);
    assert.deepEqual(logs, []);
  });

  test("warns once when a proxy forwards requests but no client IP header is configured", async () => {
    const logs: string[] = [];
    const url = await startApi({ log: (line) => logs.push(line) });
    const viaProxy = () =>
      fetch(`${url}/activity`, { headers: { "cf-connecting-ip": "203.0.113.1" } });

    await viaProxy();
    await viaProxy();
    assert.equal(logs.length, 1);
    assert.match(logs[0] ?? "", /server\.clientIpHeader/);
  });

  test("a device that sends too many requests gets 429 from any IP; other devices are not affected", async () => {
    const auth = new FakeDeviceAuth();
    auth.addDevice("token-a", { id: "a", name: "iPhone A" });
    auth.addDevice("token-b", { id: "b", name: "iPhone B" });
    const url = await startApi({
      auth,
      clientIpHeader: "cf-connecting-ip",
      limits: { perIp: generous, perDevice: { limit: 2, windowMs: 60_000 } },
    });
    const request = (token: string, ip: string) =>
      fetch(`${url}/activity`, {
        headers: { authorization: `Bearer ${token}`, "cf-connecting-ip": ip },
      });

    assert.equal((await request("token-a", "203.0.113.1")).status, 200);
    assert.equal((await request("token-a", "203.0.113.2")).status, 200);
    assert.equal((await request("token-a", "203.0.113.3")).status, 429);
    assert.equal((await request("token-b", "203.0.113.1")).status, 200);
  });

  test("the window is measured with the injected clock", async () => {
    const clock = { now: 0 };
    const url = await startApi({
      now: () => clock.now,
      limits: { perIp: { limit: 1, windowMs: 60_000 }, perDevice: generous },
    });

    assert.equal((await fetch(`${url}/activity`)).status, 401);
    clock.now = 59_000;
    const limited = await fetch(`${url}/activity`);
    assert.equal(limited.status, 429);
    assert.equal(limited.headers.get("retry-after"), "1");
    clock.now = 60_000;
    assert.equal((await fetch(`${url}/activity`)).status, 401);
  });
});

interface PairedResponse {
  token: string;
  device: { id: string; name: string };
}

describe("Pairing (POST /pair)", () => {
  async function startPairingApi(options: Partial<HttpApiOptions> = {}) {
    const clock = { now: Date.parse("2026-10-26T12:00:00.000Z") };
    const store = new InMemoryConfigStore();
    const auth = new FakeDeviceAuth(store);
    const devicePairing = new DevicePairing({ store, auth, now: () => clock.now });
    const url = await startApi({ auth, devicePairing, ...options });
    const openWindow = () => openPairingWindow(store, clock.now);
    const pair = (body: unknown) =>
      fetch(`${url}/pair`, { method: "POST", body: JSON.stringify(body) });
    const activity = (token: string) =>
      fetch(`${url}/activity`, { headers: { authorization: `Bearer ${token}` } });
    return { url, clock, store, auth, openWindow, pair, activity };
  }

  test("a valid code during the window gives a device token that passes the check", async () => {
    const api = await startPairingApi();
    const { code } = await api.openWindow();

    const response = await api.pair({ code, name: "iPhone de Thomas" });

    assert.equal(response.status, 200);
    assert.equal(response.headers.get("cache-control"), "no-store");
    const body = (await response.json()) as PairedResponse;
    assert.equal(body.device.name, "iPhone de Thomas");
    assert.equal(typeof body.token, "string");
    assert.equal((await api.activity(body.token)).status, 200);
  });

  test("the window is closed by default: no code is accepted before `t3-voice pair`", async () => {
    const api = await startPairingApi();

    const response = await api.pair({ code: "AAAAAAAAAAAAAAAAAAAAAA", name: "iPhone" });

    assert.equal(response.status, 401);
    assert.equal(await response.text(), "");
  });

  test("a code works once", async () => {
    const api = await startPairingApi();
    const { code } = await api.openWindow();

    assert.equal((await api.pair({ code, name: "iPhone" })).status, 200);
    const second = await api.pair({ code, name: "Another phone" });
    assert.equal(second.status, 401);
    assert.equal(await second.text(), "");
    assert.equal(api.auth.devices.size, 1);
  });

  test("two requests sent at the same time with the same code pair one device", async () => {
    const api = await startPairingApi();
    const { code } = await api.openWindow();
    // A slow disk: both requests read the window before either one uses the code up.
    const load = api.store.loadPairingWindow.bind(api.store);
    api.store.loadPairingWindow = async (codeSha256) => {
      const window = await load(codeSha256);
      await new Promise((resolve) => setTimeout(resolve, 20));
      return window;
    };

    const statuses = await Promise.all([
      api.pair({ code, name: "iPhone" }).then((response) => response.status),
      api.pair({ code, name: "iPhone" }).then((response) => response.status),
    ]);

    assert.deepEqual(statuses.sort(), [200, 401]);
    assert.equal(api.auth.devices.size, 1);
  });

  test("a code still works after the device could not be saved", async () => {
    const api = await startPairingApi({ log: () => {} });
    const { code } = await api.openWindow();
    api.auth.failNextRegister = true;

    assert.equal((await api.pair({ code, name: "iPhone" })).status, 500);
    assert.equal((await api.pair({ code, name: "iPhone" })).status, 200);
  });

  test("a code expires 5 minutes after the window opened", async () => {
    const api = await startPairingApi();
    const { code } = await api.openWindow();

    api.clock.now += 5 * 60_000;
    const response = await api.pair({ code, name: "iPhone" });

    assert.equal(response.status, 401);
    assert.equal(api.auth.devices.size, 0);
  });

  test("a code still works just before the window closes", async () => {
    const api = await startPairingApi();
    const { code } = await api.openWindow();

    api.clock.now += 5 * 60_000 - 1;
    assert.equal((await api.pair({ code, name: "iPhone" })).status, 200);
  });

  test("two windows can be open at once, and each code works once", async () => {
    const api = await startPairingApi();
    const first = await api.openWindow();
    const second = await api.openWindow();

    assert.equal((await api.pair({ code: first.code, name: "iPhone" })).status, 200);
    assert.equal((await api.pair({ code: second.code, name: "iPad" })).status, 200);
    assert.equal((await api.pair({ code: first.code, name: "Another" })).status, 401);
  });

  describe("failed attempts are limited for all callers together", () => {
    // Each attempt comes from its own address, so the per-IP limit never applies.
    async function startBehindTunnel() {
      const api = await startPairingApi({ clientIpHeader: "cf-connecting-ip" });
      let caller = 0;
      const pairFromNewIp = (code: string) => {
        caller++;
        return fetch(`${api.url}/pair`, {
          method: "POST",
          headers: { "cf-connecting-ip": `198.51.100.${caller}` },
          body: JSON.stringify({ code, name: "iPhone" }),
        });
      };
      return { ...api, pairFromNewIp };
    }

    test("after 10 wrong codes in 10 minutes, even the right code gets 429", async () => {
      const api = await startBehindTunnel();
      const { code } = await api.openWindow();

      for (let attempt = 1; attempt <= 10; attempt++) {
        assert.equal((await api.pairFromNewIp("wrong-code")).status, 401, `attempt ${attempt}`);
      }
      const limited = await api.pairFromNewIp(code);

      assert.equal(limited.status, 429);
      assert.equal(limited.headers.get("retry-after"), "600");
      assert.equal(await limited.text(), "");
      assert.equal(api.auth.devices.size, 0);
    });

    test("9 wrong codes do not block the right one", async () => {
      const api = await startBehindTunnel();
      const { code } = await api.openWindow();

      for (let attempt = 1; attempt <= 9; attempt++) await api.pairFromNewIp("wrong-code");

      assert.equal((await api.pairFromNewIp(code)).status, 200);
    });

    test("pairing works again once the 10 minutes are over", async () => {
      const api = await startBehindTunnel();
      for (let attempt = 1; attempt <= 10; attempt++) await api.pairFromNewIp("wrong-code");

      api.clock.now += 10 * 60_000;
      const { code } = await api.openWindow();

      assert.equal((await api.pairFromNewIp(code)).status, 200);
    });
  });
});

describe("Device tokens issued by pairing", () => {
  const DAY = 86_400_000;

  async function pairedPhone() {
    const clock = { now: Date.parse("2026-10-26T12:00:00.000Z") };
    const store = new InMemoryConfigStore();
    const auth = new OpaqueTokenAuth(store, { now: () => clock.now });
    const url = await startApi({
      auth,
      devicePairing: new DevicePairing({ store, auth, now: () => clock.now }),
    });
    const { code } = await openPairingWindow(store, clock.now);
    const paired = await fetch(`${url}/pair`, {
      method: "POST",
      body: JSON.stringify({ code, name: "iPhone de Thomas" }),
    });
    const { token } = (await paired.json()) as PairedResponse;
    const activity = (bearer: string) =>
      fetch(`${url}/activity`, { headers: { authorization: `Bearer ${bearer}` } });
    return { clock, store, token, activity };
  }

  test("the device list keeps a hash of the token, never the token", async () => {
    const phone = await pairedPhone();

    assert.equal((await phone.activity(phone.token)).status, 200);
    const saved = JSON.stringify(phone.store.devices);
    assert.ok(!saved.includes(phone.token));
    assert.equal(phone.store.devices[0]?.name, "iPhone de Thomas");
    assert.equal(
      phone.store.devices[0]?.tokenSha256,
      createHash("sha256").update(phone.token).digest("hex"),
    );
  });

  test("a token younger than 30 days is not replaced", async () => {
    const phone = await pairedPhone();

    phone.clock.now += 30 * DAY - 1;
    const response = await phone.activity(phone.token);

    assert.equal(response.status, 200);
    assert.equal(response.headers.get("t3voice-token"), null);
  });

  test("a 30-day-old token gets a replacement; the old one works until the new one is used", async () => {
    const phone = await pairedPhone();
    phone.clock.now += 30 * DAY;

    const rotated = await phone.activity(phone.token);
    const replacement = rotated.headers.get("t3voice-token") ?? "";

    assert.equal(rotated.status, 200);
    assert.equal(rotated.headers.get("cache-control"), "no-store");
    assert.ok(replacement !== "" && replacement !== phone.token);
    const first = await phone.activity(replacement);
    assert.equal(first.status, 200);
    assert.equal(first.headers.get("t3voice-token"), null);
    assert.equal((await phone.activity(phone.token)).status, 401);
    assert.equal((await phone.activity(replacement)).status, 200);
  });

  test("requests sent together with the old token get one replacement", async () => {
    const phone = await pairedPhone();
    phone.clock.now += 30 * DAY;

    const responses = await Promise.all([phone.activity(phone.token), phone.activity(phone.token)]);

    const replacements = responses.map((response) => response.headers.get("t3voice-token"));
    assert.deepEqual(
      responses.map((response) => response.status),
      [200, 200],
    );
    assert.equal(replacements.filter((token) => token !== null).length, 1);
  });

  test("a device that missed its replacement gets a new one a minute later", async () => {
    const phone = await pairedPhone();
    phone.clock.now += 30 * DAY;
    const lost = (await phone.activity(phone.token)).headers.get("t3voice-token") ?? "";

    phone.clock.now += 60_000;
    const again = await phone.activity(phone.token);
    const replacement = again.headers.get("t3voice-token") ?? "";

    assert.equal(again.status, 200);
    assert.ok(replacement !== "" && replacement !== lost);
    assert.equal((await phone.activity(lost)).status, 401, "only the latest replacement counts");
    assert.equal((await phone.activity(replacement)).status, 200);
  });

  test("a phone that starts using its replacement while an old request gets a newer one can use either", async () => {
    const phone = await pairedPhone();
    phone.clock.now += 30 * DAY;
    const first = (await phone.activity(phone.token)).headers.get("t3voice-token") ?? "";
    phone.clock.now += 60_000;
    // A slow disk: both requests read the device list before either one changes it.
    const load = phone.store.loadDevices.bind(phone.store);
    phone.store.loadDevices = async () => {
      const devices = await load();
      await new Promise((resolve) => setTimeout(resolve, 20));
      return devices;
    };

    const [withOld, withFirst] = await Promise.all([
      phone.activity(phone.token),
      phone.activity(first),
    ]);
    const second = withOld.headers.get("t3voice-token") ?? "";

    assert.deepEqual([withOld.status, withFirst.status], [200, 200]);
    assert.ok(second !== "");
    assert.equal((await phone.activity(first)).status, 200, "the token the phone switched to");
    assert.equal((await phone.activity(second)).status, 200, "the token the phone was just sent");
    assert.equal((await phone.activity(phone.token)).status, 401);
  });

  test("`t3-voice devices revoke` rejects the token and its pending replacement at the next request", async () => {
    const phone = await pairedPhone();
    phone.clock.now += 30 * DAY;
    const replacement = (await phone.activity(phone.token)).headers.get("t3voice-token") ?? "";
    const id = phone.store.devices[0]?.id ?? "";

    await revokeDevice({ store: phone.store, id, now: () => phone.clock.now, out: () => {} });

    assert.equal((await phone.activity(phone.token)).status, 401);
    assert.equal((await phone.activity(replacement)).status, 401);
  });
});

describe("Voice sessions (POST /sessions, POST /sessions/:id/events, DELETE /sessions/:id)", () => {
  // A real WebRTC offer is a few kilobytes: bigger than the other routes' body limit.
  const OFFER = `v=0\r\no=- 1 2 IN IP4 127.0.0.1\r\n${"a=candidate:1 1 udp 1 192.0.2.1 9 typ host\r\n".repeat(150)}`;

  function voiceApi(
    limits = DEFAULT_SESSION_LIMITS,
    previewEngine?: FakeVoiceEngine,
    repositories?: DeviceRepositories,
  ) {
    const engine = new FakeVoiceEngine();
    const auth = new FakeDeviceAuth();
    auth.addDevice("phone-1", { id: "d1", name: "iPhone" });
    auth.addDevice("phone-2", { id: "d2", name: "iPad" });
    const voiceSessions = new VoiceSessionManager({
      repositories,
      engine,
      plan: previewEngine
        ? {
            engine: previewEngine,
            listVoices: async () => ["rose"],
            quota: new FakePlanQuota(),
            minPercentLeft: 20,
          }
        : undefined,
      shell: () => null,
      announcements: unusedAnnouncements(),
      registry: new InMemoryTaskRegistry(),
      limits,
      isRevoked: async () => false,
      tasks: unusedVoiceTasks(),
      clock: new FakeClock(),
      log: () => {},
    });
    return { engine, auth, voiceSessions };
  }

  const openSession = (url: string, body: unknown, token = "phone-1") =>
    fetch(`${url}/sessions`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: typeof body === "string" ? body : JSON.stringify(body),
    });

  test("sidecar policy scopes archive changes to the chosen devices", async () => {
    assert.equal(sidecarPolicy(undefined), undefined);
    for (const raw of ["null", "[]", '{"*":"org/all"}', '{"d1":"/path"}', '{"d1":true}'])
      assert.throws(() => sidecarPolicy(raw));
    const store = new InMemoryConfigStore();
    store.devices = [
      pairedDevice({ repositories: { skills: "", brain: "org/brain" } }),
      pairedDevice({ id: "d2" }),
    ];
    const repositories = new DeviceRepositories({
      store,
      sidecar: sidecarPolicy('{"d1":"","d2":"org/brain"}'),
      skills: new RepositoryCatalog(undefined),
      brains: new RepositoryCatalog('{"org/brain":"/private/inbox"}'),
      archive: () => {
        throw new Error("unexpected archive");
      },
    });
    assert.equal((await repositories.forSession("d1"))?.exportTarget, undefined);
    assert.deepEqual(await repositories.forSession("d2"), { archiveVoice: true });
    assert.deepEqual(await repositories.forSession("d1"), { archiveVoice: false });
    assert.equal(await repositories.archive("d2"), undefined);
    assert.equal(await repositories.save("d2", { skills: "", brain: "" }), false);
  });

  test("sidecar ignores old phone skills, preserves archive choices and refuses client changes", async () => {
    const store = new InMemoryConfigStore();
    store.devices = [
      pairedDevice({ repositories: { skills: "org/stale", brain: "org/brain" } }),
      pairedDevice({ id: "d2" }),
    ];
    const repositories = new DeviceRepositories({
      store,
      sidecar: sidecarPolicy("{}"),
      skills: new RepositoryCatalog(undefined),
      brains: new RepositoryCatalog('{"org/brain":"/private/inbox"}'),
      archive: () => {
        throw new Error("unexpected archive");
      },
    });
    const { auth, voiceSessions } = voiceApi(DEFAULT_SESSION_LIMITS, undefined, repositories);
    const url = await startApi({ auth, voiceSessions, repositories });
    for (const method of ["GET", "PUT"]) {
      const result = await fetch(`${url}/repositories`, {
        method,
        headers: { authorization: "Bearer phone-1" },
        body: method === "PUT" ? JSON.stringify({ skills: "", brain: "" }) : undefined,
      });
      assert.equal(result.status, 404);
    }
    const selected = await repositories.forSession("d1");
    assert.equal(selected?.skillsDirectory, undefined);
    assert.deepEqual(selected, { archiveVoice: true });
    assert.equal(await repositories.archive("d1"), undefined);
    assert.equal((await repositories.forSession("d2"))?.exportTarget, undefined);
    assert.equal(await repositories.forSession("unknown"), null);
  });

  test("the phone selects only approved labels, independently for the next Codex session and manual export", async () => {
    const plan = new FakeVoiceEngine({ billing: "plan_quota" });
    const store = new InMemoryConfigStore();
    store.devices = [pairedDevice(), pairedDevice({ id: "d2" })];
    const archived: string[] = [];
    const skills = new Map([["org/skills", "/private/skills"]]);
    const brains = new Map([["org/brain", "/private/spool"]]);
    const catalog = (paths: Map<string, string>) => ({
      names: () => [...paths.keys()],
      configuredPath: (name: string) => paths.get(name) ?? null,
      directory: async (name: string) => paths.get(name) ?? null,
    });
    const repositories = new DeviceRepositories({
      store,
      skills: catalog(skills),
      brains: catalog(brains),
      archive: (directory) => ({
        async save() {
          archived.push(directory);
          return "saved";
        },
      }),
      legacy: {
        async save() {
          archived.push("legacy");
          return "saved";
        },
      },
    });
    const { auth, voiceSessions } = voiceApi(DEFAULT_SESSION_LIMITS, plan, repositories);
    const url = await startApi({ auth, voiceSessions, repositories });
    const api = (path: string, method = "GET", body?: unknown, token = "phone-1") =>
      fetch(url + path, {
        method,
        headers: { authorization: `Bearer ${token}` },
        body: JSON.stringify(body),
      });
    const read = async (token = "phone-1") => {
      const response = await api("/repositories", "GET", undefined, token);
      assert.equal(response.status, 200);
      assert.equal(response.headers.get("cache-control"), "no-store");
      return response.json();
    };
    const save = async (body: unknown) => (await api("/repositories", "PUT", body)).status;
    const none = { skills: "", brain: "" };
    const approved = { skills: "org/skills", brain: "org/brain" };
    const choices = { availableSkills: [approved.skills], availableBrains: [approved.brain] };
    assert.deepEqual(await read(), { ...none, ...choices });
    for (const bad of [
      { ...approved, skills: "/private/skills" },
      { ...approved, brain: "org/skills" },
      { ...approved, credential: "ignored" },
      { brain: "" },
      null,
    ]) {
      assert.equal(await save(bad), 400);
    }
    assert.equal(await save(approved), 204);
    assert.deepEqual(await read(), { ...approved, ...choices });
    assert.deepEqual(await read("phone-2"), { ...none, ...choices });
    assert.deepEqual(store.devices[0]?.repositories, approved);
    const response = await openSession(url, { sdp: OFFER, skillsDirectory: "/other" });
    const { sessionId } = (await response.json()) as { sessionId: string };
    assert.equal(plan.last.request.skillsDirectory, "/private/skills");
    plan.last.emit({ type: "speech", speaker: "assistant", text: "A reply" });
    await voiceSessions.close("d1", sessionId);
    const detail = `/transcripts/${sessionId}`;
    const available = async () =>
      ((await (await api(detail)).json()) as { exportAvailable: boolean }).exportAvailable;
    const archive = async () => (await api(`${detail}/export`, "POST")).status;
    assert.equal(await available(), true);
    await settle();
    assert.deepEqual(archived, ["/private/spool"]);
    assert.equal(await archive(), 204);
    assert.equal(await save({ ...approved, brain: "" }), 204);
    assert.equal(await available(), false);
    assert.equal(await archive(), 503);
    assert.equal(await save(approved), 204);
    brains.clear();
    assert.equal(await available(), false);
    assert.equal(await archive(), 503);
    assert.deepEqual(archived, ["/private/spool", "/private/spool"]);
    skills.clear();
    assert.deepEqual(await read(), { ...approved, availableSkills: [], availableBrains: [] });
    assert.equal(await save(approved), 400);
    assert.equal((await openSession(url, { sdp: OFFER })).status, 503);
    assert.equal(await save(none), 204);
    assert.equal(store.devices[0]?.repositories, undefined);
    assert.equal((await openSession(url, { sdp: OFFER })).status, 201);
    assert.equal(plan.last.request.skillsDirectory, undefined);
    await voiceSessions.closeAll();
  });

  test("malformed server catalogs return a generic error without leaking paths or enabling legacy export", async () => {
    const { auth } = voiceApi();
    const store = Object.assign(new InMemoryConfigStore(), { devices: [pairedDevice()] });
    const repositories = new DeviceRepositories({
      store,
      skills: new RepositoryCatalog(undefined),
      brains: new RepositoryCatalog("bad/private/path"),
      archive: () => {
        throw new Error("unexpected");
      },
      legacy: {
        async save() {
          return "saved";
        },
      },
    });
    const url = await startApi({ auth, repositories });
    const response = await fetch(`${url}/repositories`, {
      headers: { authorization: "Bearer phone-1" },
    });
    assert.equal(response.status, 503);
    assert.deepEqual(await response.json(), { error: "repositories_unavailable" });
    assert.equal(await repositories.archive("d1"), undefined);
  });

  test("preview accepts a single audio track, validates the voice and stays device-scoped", async () => {
    const plan = new FakeVoiceEngine({ billing: "plan_quota" });
    const { auth, voiceSessions } = voiceApi(DEFAULT_SESSION_LIMITS, plan);
    const url = await startApi({ auth, voiceSessions });
    const call = (path: string, method: string, body?: unknown, token = "phone-1") =>
      fetch(`${url}/voice-preview${path}`, {
        method,
        headers: { authorization: `Bearer ${token}` },
        body: JSON.stringify(body),
      });
    const sdp = "v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\na=sendrecv\r\n";
    for (const invalid of [
      "v=0",
      `${sdp}a=sendrecv\r\n`,
      `${sdp}m=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\n`,
      sdp.replace("sendrecv", "sendonly"),
      sdp.replace("sendrecv", "inactive"),
      `${sdp}a=recvonly\r\n`,
      sdp.replace("audio", "video"),
    ]) {
      assert.equal((await call("", "POST", { sdp: invalid, voice: "rose" })).status, 400);
    }
    assert.equal((await call("", "POST", { sdp, voice: "unknown" })).status, 400);
    assert.equal((await call("", "POST", { sdp, voice: "", text: "other" })).status, 400);
    assert.equal(plan.sessions.length, 0);
    const response = await call("", "POST", { sdp, voice: "rose" });
    assert.equal(response.status, 201);
    assert.equal(response.headers.get("cache-control"), "no-store");
    const result = (await response.json()) as { sessionId: string; sdp: string };
    assert.equal(result.sdp, `answer to ${sdp}`);
    const path = `/${result.sessionId}`;
    assert.equal((await call("", "POST", { sdp, voice: "" })).status, 409);
    assert.equal((await call(`${path}/play`, "POST", undefined, "phone-2")).status, 404);
    assert.equal((await call(`${path}/play`, "POST", { text: "other" })).status, 400);
    assert.equal((await call(path, "DELETE", undefined, "phone-2")).status, 404);
    assert.deepEqual(plan.last.spoken, []);
    assert.equal((await call(`${path}/play`, "POST")).status, 204);
    assert.equal((await call(`${path}/play`, "POST")).status, 204);
    assert.equal(plan.last.spoken.length, 1);
    assert.equal((await call(path, "DELETE")).status, 204);
    assert.equal(plan.last.closed, true);
    assert.equal((await call(path, "DELETE")).status, 404);
    plan.failNextOpen = true;
    const legacy = sdp.replace("sendrecv", "recvonly");
    assert.equal((await call("", "POST", { sdp: legacy, voice: "" })).status, 503);
  });

  test("only the paired phone's next conversation uses its saved style and reasoning", async () => {
    const { engine, auth, voiceSessions } = voiceApi();
    const store = new InMemoryConfigStore();
    store.devices = [pairedDevice(), pairedDevice({ id: "d2" })];
    const preferences = new VoicePreferences(
      store,
      DEFAULT_VOICE,
      async () => [{ model: "other", efforts: ["high"] }],
      async () => ["sample"],
    );
    const url = await startApi({ auth, voiceSessions, preferences });
    const path = `${url}/voice-settings`;
    const headers = { authorization: "Bearer phone-1" };
    const get = async () =>
      (await fetch(path, { headers })).json() as Promise<{ settings: object; defaults: object }>;
    const put = async (value: object) =>
      fetch(path, { method: "PUT", headers, body: JSON.stringify(value) });
    const { defaults } = await get();
    await openSession(url, { sdp: OFFER });
    const first = engine.last;
    const custom = {
      verbosity: "detailed",
      instructions: "Appelle-moi Jo.",
      codexModel: "other",
      codexReasoningEffort: "high",
      codexVoice: "sample",
    };
    assert.equal((await put(custom)).status, 204);
    assert.deepEqual((await get()).settings, custom);
    assert.equal((await put({ ...custom, assistantName: "Écho" })).status, 204);
    assert.equal((await put(custom)).status, 204); // A legacy client retains the name.
    assert.deepEqual((await get()).settings, { ...custom, assistantName: "Écho" });
    assert.doesNotMatch(first.request.instructions, /Écho/);
    assert.doesNotMatch(first.request.instructions, /Appelle-moi Jo/);
    await openSession(url, { sdp: OFFER });
    assert.match(engine.last.request.instructions, /Appelle-moi Jo/);
    assert.match(engine.last.request.instructions, /Écho/);
    assert.match(engine.last.request.instructions, /needs_confirmation/);
    assert.match(engine.last.request.instructions, /read_back/);
    assert.equal(engine.last.request.codexModel, "other");
    assert.equal(engine.last.request.codexVoice, "sample");
    assert.equal(engine.last.request.codexReasoningEffort, "high");
    await openSession(url, { sdp: OFFER }, "phone-2");
    assert.doesNotMatch(engine.last.request.instructions, /Écho|Appelle-moi Jo/);
    assert.equal(engine.last.request.codexModel, DEFAULT_VOICE.codexModel);
    assert.equal((await put(defaults)).status, 204);
    assert.deepEqual((await get()).settings, defaults);
  });

  test("only the paired device can list, read and erase its assistant replies", async () => {
    const { auth, voiceSessions, engine } = voiceApi();
    const url = await startApi({ auth, voiceSessions });
    const result = await openSession(url, { sdp: OFFER });
    const { sessionId } = (await result.json()) as { sessionId: string };
    engine.last.emit({ type: "speech", speaker: "user", text: "A question" });
    engine.last.emit({ type: "speech", speaker: "assistant", text: "An answer" });
    await voiceSessions.close("d1", sessionId);
    const history = async (phone: string, suffix = "", method = "GET") => {
      const response = await fetch(`${url}/transcripts${suffix}`, {
        method,
        headers: { authorization: `Bearer ${phone}` },
      });
      assert.equal(response.headers.get("cache-control"), "no-store");
      return response;
    };
    const detail = `/${sessionId}`;
    const item = { id: sessionId, startedAt: "2026-10-26T10:00:00.000Z", truncated: false };
    assert.deepEqual(await (await history("phone-1")).json(), { transcripts: [item] });
    assert.deepEqual(await (await history("phone-2")).json(), { transcripts: [] });
    assert.equal((await history("phone-2", detail)).status, 404);
    assert.equal((await history("phone-2", detail, "DELETE")).status, 404);
    assert.deepEqual(await (await history("phone-1", detail)).json(), {
      ...item,
      exportAvailable: false,
      text: "An answer",
    });
    assert.equal((await history("phone-1", `${detail}/export`, "POST")).status, 503);
    assert.equal((await history("phone-1", detail, "DELETE")).status, 204);
    assert.equal((await history("phone-1", detail)).status, 404);
    assert.deepEqual(await (await history("phone-1")).json(), { transcripts: [] });
  });

  test("phone snapshots only extend opted-in history of the same device, never replay a command or export", async () => {
    const store = new InMemoryConfigStore();
    store.devices = [pairedDevice(), pairedDevice({ id: "d2" })];
    const repositories = new DeviceRepositories({
      store,
      sidecar: sidecarPolicy('{"d1":"org/brain","d2":"org/brain"}'),
      skills: new RepositoryCatalog(undefined),
      brains: new RepositoryCatalog('{"org/brain":"/private/inbox"}'),
      archive: () => {
        throw new Error("unexpected archive");
      },
    });
    const { auth, voiceSessions, engine } = voiceApi(
      DEFAULT_SESSION_LIMITS,
      undefined,
      repositories,
    );
    const url = await startApi({ auth, voiceSessions, repositories });
    const { sessionId, transcriptSync } = (await (
      await openSession(url, { sdp: OFFER })
    ).json()) as { sessionId: string; transcriptSync?: boolean };
    assert.equal(transcriptSync, true);
    const detail = `${url}/transcripts/${sessionId}`;
    const sync = (text: string, token = "phone-1") =>
      fetch(`${detail}/sync`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({ text }),
      });
    const snapshot =
      "Vous · Bonjour\n\nAssistant · Salut\n\nVous · Merci\n\nAssistant · Encore ?\n\nVous · oui\n\nAssistant · Suite Bearer dummy";
    engine.last.emit({ type: "speech", speaker: "assistant", text: "Salut" });
    engine.last.emit({ type: "speech", speaker: "user", text: "oui" });
    engine.last.emit({ type: "speech", speaker: "assistant", text: "Sui" });
    assert.equal((await sync(snapshot)).status, 404);
    await voiceSessions.close("d1", sessionId);
    assert.equal((await sync(snapshot, "phone-2")).status, 404);
    assert.equal((await sync("not a transcript")).status, 400);
    assert.equal((await sync(`Vous · ${"x".repeat(32768)}`)).status, 400);
    assert.equal((await sync("Vous · oui\n\nAssistant · Salut\n\nAssistant · Suite")).status, 409);
    assert.equal((await sync(snapshot)).status, 204);
    assert.equal((await sync(snapshot)).status, 204);
    assert.equal((await sync("Assistant · Salut")).status, 409);
    const item = voiceSessions.transcript("d1", sessionId);
    assert.equal(item?.text, snapshot.replace("dummy", "[redacted]"));
    assert.equal(item?.status, undefined);
    assert.equal(voiceSessions.exportTarget("d1", sessionId), null);
    assert.equal(voiceSessions.deleteTranscript("d1", sessionId), true);
    assert.equal((await sync(snapshot)).status, 404);

    const next = (await (await openSession(url, { sdp: OFFER })).json()) as { sessionId: string };
    engine.last.emit({ type: "speech", speaker: "assistant", text: "Salut" });
    engine.last.emit({ type: "speech", speaker: "assistant", text: "À demain" });
    await voiceSessions.close("d1", next.sessionId);
    const recovered = "Vous · Bonjour\n\nAssistant · Salut\n\nVous · Bye\n\nAssistant · À demain";
    assert.equal(
      voiceSessions.syncTranscript("d1", next.sessionId, recovered.replace("demain", "bientôt")),
      "conflict",
    );
    assert.equal(voiceSessions.syncTranscript("d1", next.sessionId, recovered), "saved");
    assert.equal(voiceSessions.transcript("d1", next.sessionId)?.text, recovered);
  });

  test("two-speaker history cannot be exported after switching to a legacy destination", async () => {
    const { auth, voiceSessions, engine } = voiceApi();
    let saves = 0;
    const url = await startApi({
      auth,
      voiceSessions,
      repositories: legacyRepositories({
        async save() {
          saves++;
          return "saved";
        },
      }),
    });
    const result = await voiceSessions.open("d1", {
      sdpOffer: OFFER,
      timeZone: null,
      archiveVoice: true,
    });
    assert.equal(result.status, "opened");
    engine.last.emit({ type: "speech", speaker: "user", text: "Question" });
    engine.last.emit({ type: "speech", speaker: "assistant", text: "Réponse" });
    await voiceSessions.close("d1", result.sessionId);
    const detail = `${url}/transcripts/${result.sessionId}`;
    const headers = { authorization: "Bearer phone-1" };
    const response = await fetch(detail, { headers });
    assert.deepEqual(await response.json(), {
      id: result.sessionId,
      startedAt: "2026-10-26T10:00:00.000Z",
      truncated: false,
      text: "Vous · Question\n\nAssistant · Réponse",
      exportAvailable: false,
    });
    assert.equal(
      (
        await fetch(`${detail}/sync`, {
          method: "POST",
          headers,
          body: JSON.stringify({ text: "Vous · Question\n\nAssistant · Réponse longue" }),
        })
      ).status,
      404,
    );
    assert.equal((await fetch(`${detail}/export`, { method: "POST", headers })).status, 503);
    assert.equal(saves, 0);
  });

  test("only the owner can explicitly export a closed session and cannot supply the destination", async () => {
    const { auth, voiceSessions, engine } = voiceApi();
    const archived: unknown[] = [];
    const logs: string[] = [];
    const url = await startApi({
      auth,
      voiceSessions,
      log: (line) => logs.push(line),
      repositories: legacyRepositories({
        async save(transcript, stillPresent) {
          archived.push(transcript);
          if (archived.length === 2) return "conflict";
          if (archived.length === 3) throw new Error("this private text must not be logged");
          if (archived.length === 4) voiceSessions.deleteTranscript("d1", transcript.id);
          return (await stillPresent()) ? "saved" : "gone";
        },
      }),
    });
    const { sessionId } = (await (await openSession(url, { sdp: OFFER })).json()) as {
      sessionId: string;
    };
    const detail = `${url}/transcripts/${sessionId}`;
    const archive = async (phone = "phone-1", body?: string) => {
      const result = await fetch(`${detail}/export`, {
        method: "POST",
        headers: { authorization: `Bearer ${phone}` },
        body,
      });
      if (result.status !== 401) assert.equal(result.headers.get("cache-control"), "no-store");
      return result.status;
    };
    engine.last.emit({ type: "speech", speaker: "user", text: "A question" });
    engine.last.emit({ type: "speech", speaker: "assistant", text: "Une réponse." });
    assert.equal(await archive(), 404);
    await voiceSessions.close("d1", sessionId);
    const response = await fetch(detail, { headers: { authorization: "Bearer phone-1" } });
    assert.equal(((await response.json()) as { exportAvailable: boolean }).exportAvailable, true);
    assert.equal(await archive("phone-2"), 404);
    assert.equal(await archive("phone-1", JSON.stringify({ destination: "other" })), 400);
    assert.deepEqual(archived, []);
    assert.equal(await archive(), 204);
    assert.deepEqual(archived, [
      {
        id: sessionId,
        startedAt: "2026-10-26T10:00:00.000Z",
        truncated: false,
        text: "Une réponse.",
      },
    ]);
    assert.equal(await archive(), 409);
    assert.equal(await archive(), 503);
    assert.doesNotMatch(logs.join(" "), /private text|réponse|question/);
    assert.equal(await archive(), 404);
    assert.equal(await archive(), 404);
    auth.revoke("phone-1");
    assert.equal(await archive(), 401);
    assert.equal(archived.length, 4);
  });

  test("session status scopes liveness to the device and identifies server restarts", async () => {
    const { auth, voiceSessions } = voiceApi();
    const url = await startApi({ auth, voiceSessions });
    const { sessionId, serverInstance } = (await (
      await openSession(url, { sdp: OFFER })
    ).json()) as { sessionId: string; serverInstance: string };
    assert.ok(serverInstance);
    assert.equal((await openSession(url, { sdp: OFFER, recoverFrom: "previous" })).status, 409);
    assert.equal((await openSession(url, { sdp: OFFER, recoverFrom: 42 })).status, 400);
    const status = async (base: string, token: string) =>
      (
        await fetch(`${base}/sessions/${sessionId}`, {
          headers: { authorization: `Bearer ${token}` },
        })
      ).json();
    assert.deepEqual(await status(url, "phone-1"), { serverInstance, active: true });
    assert.deepEqual(await status(url, "phone-2"), { serverInstance, active: false });
    await voiceSessions.closeAll();
    const draining = await fetch(`${url}/sessions/${sessionId}`, {
      headers: { authorization: "Bearer phone-1" },
    });
    assert.equal(draining.status, 503);
    assert.equal(draining.headers.get("cache-control"), "no-store");
    await stopServer?.();
    const next = voiceApi();
    const restarted = await startApi({ auth: next.auth, voiceSessions: next.voiceSessions });
    const result = (await status(restarted, "phone-1")) as {
      active: boolean;
      serverInstance: string;
    };
    assert.equal(result.active, false);
    assert.notEqual(result.serverInstance, serverInstance);
  });

  test("an SDP offer gets the engine's SDP answer and a session id, not cached", async () => {
    const { engine, auth, voiceSessions } = voiceApi();
    const url = await startApi({ auth, voiceSessions });

    const response = await openSession(url, { sdp: OFFER, timeZone: "Europe/Paris" });

    assert.equal(response.status, 201);
    assert.equal(response.headers.get("cache-control"), "no-store");
    const body = (await response.json()) as { sdp: string; sessionId: string };
    assert.equal(body.sdp, `answer to ${OFFER}`);
    assert.match(body.sessionId, /^[A-Za-z0-9_-]{16,}$/);
    assert.ok(OFFER.length > 4096);
    assert.equal(engine.last.request.sdpOffer, OFFER);
  });

  test("a body without an SDP offer, not JSON or over 64 KB gets 400 and reaches no engine", async () => {
    const { engine, auth, voiceSessions } = voiceApi();
    const url = await startApi({ auth, voiceSessions });

    for (const body of [
      {},
      { sdp: 42 },
      { sdp: "hello" },
      "not json",
      { sdp: `v=0\r\n${"a".repeat(70_000)}` },
    ]) {
      const response = await openSession(url, body);
      assert.equal(response.status, 400);
      assert.deepEqual(await response.json(), { error: "invalid_offer" });
    }
    assert.equal(engine.sessions.length, 0);
  });

  test("503 when no engine is configured", async () => {
    const { auth } = voiceApi();
    const voiceSessions = new VoiceSessionManager({
      engine: null,
      shell: () => null,
      announcements: unusedAnnouncements(),
      registry: new InMemoryTaskRegistry(),
      limits: DEFAULT_SESSION_LIMITS,
      isRevoked: async () => false,
      tasks: unusedVoiceTasks(),
      clock: new FakeClock(),
      log: () => {},
    });
    const url = await startApi({ auth, voiceSessions });

    const response = await openSession(url, { sdp: OFFER });

    assert.equal(response.status, 503);
    assert.deepEqual(await response.json(), { error: "voice_unavailable" });
  });

  test("502 when the engine refuses the offer", async () => {
    const { engine, auth, voiceSessions } = voiceApi();
    engine.failNextOpen = true;
    const url = await startApi({ auth, voiceSessions });

    const response = await openSession(url, { sdp: OFFER });

    assert.equal(response.status, 502);
    assert.deepEqual(await response.json(), { error: "voice_engine_failed" });
  });

  test("403 once today's sessions cost the daily budget", async () => {
    const { engine, auth, voiceSessions } = voiceApi({
      ...DEFAULT_SESSION_LIMITS,
      dailyBudgetUsd: 0,
    });
    const url = await startApi({ auth, voiceSessions });

    const response = await openSession(url, { sdp: OFFER });

    assert.equal(response.status, 403);
    assert.deepEqual(await response.json(), { error: "budget_reached" });
    assert.equal(engine.sessions.length, 0);
  });

  test("events mute and unmute the device's own session: 204, else 404 or 400", async () => {
    const { auth, voiceSessions } = voiceApi();
    const url = await startApi({ auth, voiceSessions });
    const { sessionId } = (await (await openSession(url, { sdp: OFFER })).json()) as {
      sessionId: string;
    };
    const send = (body: unknown, token = "phone-1", id = sessionId) =>
      fetch(`${url}/sessions/${id}/events`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify(body),
      });

    assert.equal((await send({ type: "mute" })).status, 204);
    assert.equal((await send({ type: "unmute" })).status, 204);
    assert.equal((await send({ type: "mute" }, "phone-2")).status, 404);
    assert.equal((await send({ type: "mute" }, "phone-1", "other")).status, 404);
    const unknown = await send({ type: "dance" });
    assert.equal(unknown.status, 400);
    assert.deepEqual(await unknown.json(), { error: "invalid_event" });
  });

  test("DELETE ends the device's own session and answers 204, then 404", async () => {
    const { engine, auth, voiceSessions } = voiceApi();
    const url = await startApi({ auth, voiceSessions });
    const { sessionId } = (await (await openSession(url, { sdp: OFFER })).json()) as {
      sessionId: string;
    };
    const end = (token: string) =>
      fetch(`${url}/sessions/${sessionId}`, {
        method: "DELETE",
        headers: { authorization: `Bearer ${token}` },
      });

    const byOtherDevice = await end("phone-2");
    assert.equal(byOtherDevice.status, 404);
    assert.equal(engine.last.closed, false);

    const byOwner = await end("phone-1");
    assert.equal(byOwner.status, 204);
    assert.equal(engine.last.closed, true);
    assert.equal((await end("phone-1")).status, 404);
  });

  test("opening sessions counts against the device's rate limit", async () => {
    const { engine, auth, voiceSessions } = voiceApi();
    const url = await startApi({
      auth,
      voiceSessions,
      limits: {
        perIp: { limit: 100, windowMs: 60_000 },
        perDevice: { limit: 2, windowMs: 60_000 },
      },
    });

    assert.equal((await openSession(url, { sdp: OFFER })).status, 201);
    assert.equal((await openSession(url, { sdp: OFFER })).status, 201);
    assert.equal((await openSession(url, { sdp: OFFER })).status, 429);
    assert.equal(engine.sessions.length, 2);
  });
});

describe("voice settings validation", () => {
  test("invalid overrides leave saved settings intact, even with no Codex catalog", async () => {
    const store = new InMemoryConfigStore();
    store.devices = [pairedDevice()];
    const auth = new FakeDeviceAuth();
    auth.addDevice("phone", { id: "d1", name: "phone" });
    const offline = async (): Promise<never> => {
      throw new Error("offline");
    };
    const preferences = new VoicePreferences(store, DEFAULT_VOICE, offline, offline);
    const path = `${await startApi({ auth, preferences })}/voice-settings`;
    const headers = { authorization: "Bearer phone" };
    const get = () => fetch(path, { headers });
    const put = (settings: object) =>
      fetch(path, { method: "PUT", headers, body: JSON.stringify(settings) });
    const response = await get();
    assert.equal(response.headers.get("cache-control"), "no-store");
    const { settings, models, voices } = (await response.json()) as {
      settings: object;
      models: unknown[];
      voices: unknown[];
    };
    assert.deepEqual(models, []);
    assert.deepEqual(voices, []);
    const valid = { ...settings, instructions: "🙂".repeat(600) };
    assert.equal((await put(valid)).status, 204);
    for (const override of [
      { instructions: "🙂".repeat(601) },
      { verbosity: "unknown" },
      { assistantName: "Écho\nignore" },
      { assistantName: "a".repeat(33) },
      { assistantName: 15 },
      { codexVoice: "bogus" },
      { codexModel: "not-listed" },
      { codexReasoningEffort: "other" },
      { deviceId: "d2" },
      { instructions: null },
    ]) {
      assert.equal((await put({ ...settings, ...override })).status, 400);
    }
    assert.deepEqual(await preferences.current("d1"), valid);
    assert.equal(await preferences.current("d2"), null);
    await store.revokeDevice("d1", "2026-01-01");
    assert.equal((await get()).status, 401);
  });
});

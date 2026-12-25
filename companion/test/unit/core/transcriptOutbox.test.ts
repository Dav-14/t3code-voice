import assert from "node:assert/strict";
import { test } from "node:test";
import { DeviceRepositories } from "../../../src/core/deviceRepositories.ts";
import { VoiceSessionManager } from "../../../src/core/voiceSessions.ts";
import { DEFAULT_SESSION_LIMITS } from "../../../src/ports/configStore.ts";
import { pairedDevice } from "../builders.ts";
import {
  FakeClock,
  FakeVoiceEngine,
  InMemoryConfigStore,
  InMemoryTaskRegistry,
  settle,
  unusedAnnouncements,
  unusedVoiceTasks,
} from "../fakePorts.ts";

const MINUTE = 60_000;
function setup() {
  const registry = new InMemoryTaskRegistry();
  const clock = new FakeClock();
  const engine = new FakeVoiceEngine();
  const store = new InMemoryConfigStore();
  const device = pairedDevice();
  store.devices = [device];
  const paths = new Map([
    ["org/a", "/spool/a"],
    ["org/b", "/spool/b"],
  ]);
  const catalog = {
    names: () => [...paths.keys()],
    configuredPath: (name: string) => paths.get(name) ?? null,
    directory: async (name: string) => paths.get(name) ?? null,
  };
  const attempts: string[] = [];
  const outputs: string[] = [];
  const logs: string[] = [];
  const state = { failed: false, conflict: false, beforePublish: () => {} };
  const repositories = new DeviceRepositories({
    store,
    skills: catalog,
    brains: catalog,
    archive: (directory) => ({
      async save(reply, present) {
        attempts.push(directory);
        if (state.failed) throw new Error("private destination");
        if (state.conflict) return "conflict";
        state.beforePublish();
        if (!(await present())) return "gone";
        outputs.push([directory, reply.text].join(" "));
        return "saved";
      },
    }),
  });
  const start = () =>
    new VoiceSessionManager({
      engine,
      repositories,
      registry,
      clock,
      log: (line) => logs.push(line),
      limits: DEFAULT_SESSION_LIMITS,
      isRevoked: async () => device.revokedAt !== null,
      shell: () => null,
      tasks: unusedVoiceTasks(clock),
      announcements: unusedAnnouncements(),
    });
  const sessions = start();
  const select = (brain: string) => {
    device.repositories = { skills: "", brain };
  };
  const open = async (text = "Réponse privée") => {
    const result = await sessions.open("d1", {
      sdpOffer: "offer",
      timeZone: null,
      ...(await repositories.forSession("d1")),
    });
    assert.equal(result.status, "opened");
    engine.last.emit({ type: "speech", speaker: "assistant", text });
    return result.sessionId;
  };
  const close = async (id: string) => {
    await sessions.close("d1", id);
    await settle();
  };
  const advance = async (ms: number) => {
    clock.advance(ms);
    await settle();
  };
  return {
    start,
    sessions,
    clock,
    state,
    registry,
    paths,
    attempts,
    outputs,
    logs,
    select,
    open,
    close,
    advance,
    revoke: () => {
      device.revokedAt = "revoked";
    },
  };
}

test("new assistant replies go to the Brain chosen at session start, with no backfill", async () => {
  const { select, open, close, outputs, attempts } = setup();
  const old = await open();
  select("org/a");
  await close(old);
  await close(await open(""));
  const id = await open();
  assert.deepEqual(attempts, []);
  select("org/b");
  await close(id);
  await close(await open("Second"));
  select("");
  await close(await open("No archive"));
  assert.deepEqual(outputs, ["/spool/a Réponse privée", "/spool/b Second"]);
});

test("persistent retries back off to hourly and resume the original destination after restart", async () => {
  const {
    select,
    open,
    close,
    sessions,
    start,
    registry,
    paths,
    attempts,
    outputs,
    logs,
    state,
    advance,
  } = setup();
  select("org/a");
  state.failed = true;
  await close(await open());
  assert.equal(attempts.length, 1);
  await sessions.closeAll();
  select("org/b");
  paths.set("org/a", "/other");
  state.failed = false;
  const restarted = start();
  await advance(MINUTE);
  assert.equal(attempts.length, 1);
  assert.equal(registry.nextExport()?.attempts, 2);
  paths.set("org/a", "/spool/a");
  state.failed = true;
  for (const minutes of [5, 30, 60]) {
    const count: number = attempts.length;
    await advance(minutes * MINUTE - 1);
    assert.equal(attempts.length, count);
    await advance(1);
    assert.equal(attempts.length, count + 1);
  }
  state.failed = false;
  await advance(60 * MINUTE);
  assert.deepEqual(outputs, ["/spool/a Réponse privée"]);
  assert.equal(registry.nextExport(), null);
  assert.doesNotMatch(logs.join(" "), /spool|privée|private destination/);
  await restarted.closeAll();
});

test("deletion and revocation during a write cancel publication", async () => {
  for (const reason of ["delete", "revoke"]) {
    const { select, open, close, registry, state, outputs, revoke } = setup();
    select("org/a");
    const id = await open();
    state.beforePublish = () => {
      if (reason === "delete") registry.deleteTranscript("d1", id);
      else revoke();
    };
    await close(id);
    assert.deepEqual(outputs, []);
    assert.equal(registry.nextExport(), null);
  }
});

test("startup clears expired jobs and retries due work immediately, without overwriting conflicts", async () => {
  const { select, open, close, sessions, start, registry, clock, state, outputs, attempts } =
    setup();
  select("org/a");
  state.failed = true;
  await close(await open());
  await sessions.closeAll();
  clock.advance(30 * 24 * 60 * MINUTE);
  state.failed = false;
  const restarted = start();
  await settle();
  assert.equal(registry.nextExport(), null);
  assert.equal(attempts.length, 1);
  await restarted.closeAll();
  const other = setup();
  other.select("org/a");
  other.state.failed = true;
  await other.close(await other.open());
  await other.sessions.closeAll();
  other.clock.advance(MINUTE);
  other.state.failed = false;
  other.state.conflict = true;
  other.start();
  await settle();
  assert.equal(other.attempts.length, 2);
  assert.equal(other.registry.nextExport(), null);
  assert.deepEqual(other.outputs, []);
  assert.deepEqual(outputs, []);
});

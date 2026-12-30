import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, readdirSync, rmSync, statSync } from "node:fs";
import { createConnection, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { type TestContext, test } from "node:test";
import { SharedVoiceEngine } from "../../../../src/adapters/codex-live/sharedVoice.ts";
import { voiceInstructions } from "../../../../src/core/voiceConversation.ts";
import {
  VoiceEngineError,
  type VoiceEvent,
  type VoiceSessionRequest,
} from "../../../../src/ports/voiceEngine.ts";
import { FakeClock, FakeVoiceEngine } from "../../fakePorts.ts";

const request: VoiceSessionRequest = {
  sdpOffer: "v=0 offer",
  codexVoice: "rose",
  archiveVoice: true,
  instructions: voiceInstructions(["private-project"]),
  tools: [],
};

function fixture(
  t: TestContext,
  launch: (path: string) => Promise<void>,
  fullAccess = false,
  requestTurn: (codex: string, id: string, signal: AbortSignal) => Promise<void> = async () =>
    assert.fail("unexpected turn"),
  serverInstructions?: string,
) {
  const directory = mkdtempSync(join(tmpdir(), "voice-"));
  const events: VoiceEvent[] = [];
  const clock = new FakeClock();
  const local = Object.assign(new FakeVoiceEngine(), {
    async listVoices() {
      return ["rose"];
    },
    async listModels() {
      return [{ model: "sample", efforts: ["low"] }];
    },
  });
  const engine = new SharedVoiceEngine({
    directory,
    fullAccess,
    serverInstructions,
    clock,
    local,
    async launch(_input, nonce) {
      assert.match(nonce, /^[a-f0-9]{32}$/);
      const path = join(directory, `${nonce}.sock`);
      assert.equal(statSync(path).mode & 0o777, 0o666);
      await launch(path);
      return { thread: "thread", requestTurn };
    },
  });
  t.after(() => {
    clock.advance(120000);
    rmSync(directory, { recursive: true, force: true });
  });
  return {
    clock,
    directory,
    engine,
    events,
    local,
    open: (input = request) => engine.openSession(input, (event) => events.push(event)),
  };
}

async function connect(t: TestContext, path: string, codex?: string) {
  const socket = createConnection(path);
  t.after(() => {
    socket.destroy();
  });
  const lines = createInterface({ input: socket })[Symbol.asyncIterator]();
  await once(socket, "connect");
  socket.write(`${JSON.stringify({ type: "ready", codex })}\n`);
  return {
    socket,
    read: async () => {
      const next = await lines.next();
      assert.ok(!next.done);
      return JSON.parse(next.value);
    },
  };
}

for (const fullAccess of [false, true]) {
  test(`socket prompt respects full access = ${fullAccess}`, async (t) => {
    let peer!: Awaited<ReturnType<typeof connect>>;
    const started = onceSignal();
    const instructions = "Consulte le Brain pour les décisions passées.\nCite la source.";
    const connection = fixture(
      t,
      async (path) => {
        peer = await connect(t, path);
        started.resolve();
      },
      fullAccess,
      undefined,
      fullAccess ? `  ${instructions}\n` : "  \n",
    );
    const opening = connection.open();
    await started.promise;
    const { prompt } = await peer.read();
    peer.socket.write('{"type":"sdp","sdp":"v=0 answer"}\n');
    await opening;
    assert.match(prompt, /autorisations de T3/);
    assert.match(prompt, /Tu n’as pas d’écran et tu ne vois pas celui de l’utilisateur/);
    assert.match(prompt, /compréhensible à l’oreille, avec le résultat en premier/);
    assert.match(prompt, /en parallèle en arrière-plan.*correction.*nom de la tâche/);
    assert.match(prompt, /secret à voix haute/);
    assert.match(prompt, /T3 Approvals si disponible/);
    assert.doesNotMatch(prompt, /utilise la saisie sécurisée/);
    assert.match(prompt, /Sans confirmation réelle du service/);
    assert.equal(prompt.includes("attends un oui explicite"), !fullAccess);
    assert.equal(prompt.includes("sans confirmation vocale supplémentaire"), fullAccess);
    assert.match(prompt, /même courte.*terminal.*MCP.*Brain/);
    assert.equal(
      prompt.split("\n").includes("Consulte le Brain pour les décisions passées."),
      fullAccess,
    );
    assert.equal(prompt.includes(instructions), fullAccess);
    assert.equal(prompt.includes("conserve le Full Access autorisé"), fullAccess);
    if (fullAccess) assert.doesNotMatch(prompt, /confirmations et relectures obligatoires/);
    peer.socket.end();
  });
}

test("a single dedicated connection carries the offer, both voices and the close handshake", async (t) => {
  let peer!: Awaited<ReturnType<typeof connect>>;
  const started = onceSignal();
  const connection = fixture(t, async (path) => {
    connection.clock.advance(1200);
    peer = await connect(t, path);
    started.resolve();
  });
  const opening = connection.open();
  await started.promise;
  const start = await peer.read();
  assert.equal(start.type, "start");
  assert.equal(start.voice, "rose");
  assert.equal(start.archive, true);
  assert.equal(start.sdp, request.sdpOffer);
  assert.match(start.prompt, /T3 Voice/);
  assert.doesNotMatch(start.prompt, /list_mcp_servers|start_task|private-project/);
  assert.deepEqual(readdirSync(connection.directory), []);
  connection.clock.advance(350);
  peer.socket.write(
    '{"type":"sdp","sdp":"v=0 answer"}\n{"type":"speech","speaker":"user","text":"Bon',
  );
  peer.socket.write('jour"}\n{"type":"speech","speaker":"assistant","text":"Salut"}\n');
  const session = await opening;
  assert.deepEqual(session.startup, { providerMs: 1200, negotiationMs: 350 });
  assert.equal(session.sdpAnswer, "v=0 answer");
  assert.equal(session.archivesConversation, true);
  session.speak("Une nouvelle");
  assert.deepEqual(await peer.read(), { type: "speak", text: "Une nouvelle" });
  const closed = session.close();
  const repeated = session.close();
  assert.deepEqual(await peer.read(), { type: "stop" });
  peer.socket.end('{"type":"closed","reason":"closed"}\n');
  await Promise.all([closed, repeated]);
  assert.deepEqual(connection.events, [
    { type: "speech", speaker: "user", text: "Bonjour" },
    { type: "speech", speaker: "assistant", text: "Salut" },
    { type: "closed", reason: "closed" },
  ]);
  assert.equal(connection.clock.pendingTimers(), 0);
});

function onceSignal() {
  let resolve!: () => void;
  const promise = new Promise<void>((ok) => {
    resolve = ok;
  });
  return { promise, resolve };
}

test("preview and catalogue stay local", async (t) => {
  const { engine, open, local, directory } = fixture(t, async () =>
    assert.fail("unexpected launch"),
  );
  assert.deepEqual(await engine.listVoices(), ["rose"]);
  assert.deepEqual(await engine.listModels(), [{ model: "sample", efforts: ["low"] }]);
  const preview = await open({ ...request, preview: true });
  assert.equal(preview, local.last);
  await preview.close();
  assert.deepEqual(readdirSync(directory), []);
});

test("launch rejection releases the listener, redacts the failure and never falls back to local", async (t) => {
  const { open, directory, clock, events, local } = fixture(t, async () => {
    throw Error("sensitive");
  });
  await assert.rejects(
    open(),
    (error: unknown) => error instanceof VoiceEngineError && !error.message.includes("sensitive"),
  );
  assert.deepEqual(readdirSync(directory), []);
  assert.equal(clock.pendingTimers(), 0);
  assert.deepEqual(events, []);
  assert.equal(local.sessions.length, 0);
});

test("a hung launch times out with no listener left", async (t) => {
  const started = onceSignal();
  const { open, clock, directory } = fixture(t, async () => {
    started.resolve();
    await new Promise(() => {});
  });
  const opening = open();
  await started.promise;
  clock.advance(55000);
  await assert.rejects(opening, VoiceEngineError);
  assert.deepEqual(readdirSync(directory), []);
});

test("a missing stop acknowledgement cannot keep the call alive", async (t) => {
  let socket!: Socket;
  const { clock, open, events } = fixture(t, async (path) => {
    const peer = await connect(t, path);
    socket = peer.socket;
    socket.once("data", () => socket.write('{"type":"sdp","sdp":"v=0 answer"}\n'));
  });
  const session = await open({ ...request, archiveVoice: false });
  assert.equal(session.archivesConversation, false);
  const closed = session.close();
  clock.advance(9999);
  assert.deepEqual(events, []);
  clock.advance(1);
  await closed;
  assert.deepEqual(events, [{ type: "closed", reason: "failed" }]);
  assert.equal(clock.pendingTimers(), 0);
});

for (const [label, payload] of [
  ["invalid JSON", "??\n"],
  ["oversized record", "x".repeat(262145)],
  ["unexpected request", '{"type":"tool_call"}\n'],
  ["dropped connection", ""],
] as const) {
  test(`${label} aborts setup`, async (t) => {
    const { open, clock, events } = fixture(t, async (path) => {
      const peer = await connect(t, path);
      peer.socket.on("error", () => {});
      peer.socket.end(payload);
    });
    await assert.rejects(open(), VoiceEngineError);
    assert.deepEqual(events, []);
    assert.equal(clock.pendingTimers(), 0);
  });
}

test("an early connection cannot obtain the offer when launch fails", async (t) => {
  const started = onceSignal();
  const refused = onceSignal();
  let peer!: Socket;
  const { open, clock } = fixture(t, async (path) => {
    peer = createConnection(path);
    peer.on("error", (e: NodeJS.ErrnoException) => assert.equal(e.code, "ECONNRESET"));
    await once(peer, "connect");
    peer.write('{"type":"ready"}\n');
    started.resolve();
    await refused.promise;
    throw Error("failed");
  });
  const opening = open();
  await started.promise;
  const disconnected = new Promise<void>((ok) => peer.once("close", () => ok()));
  refused.resolve();
  await assert.rejects(opening, VoiceEngineError);
  await disconnected;
  assert.equal(peer.bytesRead, 0);
  assert.equal(clock.pendingTimers(), 0);
});

test("an unexpected drop after SDP reports exactly one failure", async (t) => {
  const closed = onceSignal();
  const { engine, clock } = fixture(t, async (path) => {
    const peer = await connect(t, path);
    peer.socket.once("data", () => peer.socket.end('{"type":"sdp","sdp":"v=0 answer"}\n'));
  });
  const seen: VoiceEvent[] = [];
  const session = await engine.openSession(request, (e) => {
    seen.push(e);
    closed.resolve();
  });
  await closed.promise;
  await session.close();
  assert.deepEqual(seen, [{ type: "closed", reason: "failed" }]);
  assert.equal(clock.pendingTimers(), 0);
});

test("forced shutdown flags the call as incomplete on the archive socket", async (t) => {
  let peer!: Awaited<ReturnType<typeof connect>>;
  const connection = fixture(t, async (path) => {
    peer = await connect(t, path);
    peer.socket.once("data", () => peer.socket.write('{"type":"sdp","sdp":"v=0 answer"}\n'));
  });
  const session = await connection.open();
  assert.equal((await peer.read()).type, "start");
  const closed = session.close(true);
  assert.deepEqual(await peer.read(), { type: "stop", incomplete: true });
  peer.socket.end('{"type":"closed","reason":"closed"}\n');
  await closed;
});

test("the replacement socket must confirm the same Codex thread before receiving history", async (t) => {
  const { directory, local, clock } = fixture(t, async () => {});
  const codex = "12345678-1234-1234-1234-123456789012";
  let calls = 0;
  let peer!: Awaited<ReturnType<typeof connect>>;
  let started = onceSignal();
  const engine = () =>
    new SharedVoiceEngine({
      directory,
      continuityDirectory: directory,
      local,
      clock,
      fullAccess: true,
      async launch(_input, nonce, binding) {
        calls++;
        if (calls === 1) assert.equal(binding, undefined);
        else assert.deepEqual(binding, { thread: "original", codex });
        peer = await connect(
          t,
          join(directory, `${nonce}.sock`),
          calls === 3 ? codex.replace("1", "2") : codex,
        );
        started.resolve();
        return {
          thread: "original",
          async requestTurn() {
            assert.fail("unexpected turn");
          },
        };
      },
    });
  const open = (sessionId: string, recoverFrom?: string) =>
    engine().openSession(
      {
        ...request,
        continuity: { deviceId: "phone", sessionId, recoverFrom },
        previousSpeech: "previous",
      },
      () => {},
    );
  for (const [id, old] of [
    ["one", undefined],
    ["two", "one"],
  ] as const) {
    started = onceSignal();
    const opening = open(id, old);
    await started.promise;
    const start = await peer.read();
    assert.equal(start.history, old ? "previous" : undefined);
    peer.socket.write('{"type":"sdp","sdp":"v=0 answer"}\n');
    const session = await opening;
    const closed = session.close(true);
    assert.deepEqual(await peer.read(), { type: "stop", incomplete: true });
    peer.socket.end('{"type":"closed","reason":"closed"}\n');
    await closed;
  }
  await assert.rejects(open("three", "two"), VoiceEngineError);
  await assert.rejects(open("four", "two"), VoiceEngineError);
  assert.equal(calls, 3);
});

const native = "12345678-1234-1234-1234-123456789012";
const workId = "ab".repeat(16);

test("speech stays direct, a handoff is single-use, and hangup aborts even a stalled dispatch", async (t) => {
  let peer!: Awaited<ReturnType<typeof connect>>;
  const pending = onceSignal();
  const admitted = onceSignal();
  let signal!: AbortSignal;
  let count = 0;
  const connection = fixture(
    t,
    async (path) => {
      peer = await connect(t, path, native);
      peer.socket.once("data", () => peer.socket.write('{"type":"sdp","sdp":"v=0 answer"}\n'));
    },
    true,
    async (codex, id, current) => {
      assert.equal(codex, native);
      assert.equal(id, workId);
      count++;
      signal = current;
      admitted.resolve();
      await pending.promise;
    },
  );
  const session = await connection.open();
  assert.equal((await peer.read()).voiceTurns, true);
  peer.socket.write('{"type":"speech","speaker":"user","text":"Bonjour"}\n');
  const ask = `${JSON.stringify({ type: "requestTurn", id: workId })}\n`;
  peer.socket.write(
    `${ask + ask + JSON.stringify({ type: "requestTurn", id: `${"ab".repeat(15)}ff` })}\n`,
  );
  await admitted.promise;
  assert.deepEqual(connection.events, [{ type: "speech", speaker: "user", text: "Bonjour" }]);
  assert.equal((await peer.read()).type, "turnDenied");
  const closed = session.close(true);
  assert.equal(signal.aborted, true);
  assert.equal((await peer.read()).type, "stop");
  peer.socket.end(`${ask}{"type":"closed","reason":"closed"}\n`);
  await closed;
  pending.resolve();
  assert.equal(count, 1);
});

test("spoken requests alone never dispatch, and denied or repeated work stays on the call", async (t) => {
  for (const fullAccess of [false, true]) {
    let calls = 0;
    let peer!: Awaited<ReturnType<typeof connect>>;
    const connection = fixture(
      t,
      async (path) => {
        peer = await connect(t, path, native);
        peer.socket.once("data", () => peer.socket.write('{"type":"sdp","sdp":"v=0 answer"}\n'));
      },
      fullAccess,
      async () => {
        calls++;
        throw Error("private");
      },
    );
    const heard = onceSignal();
    const session = await connection.engine.openSession(request, (e) => {
      if (e.type === "speech") heard.resolve();
    });
    await peer.read();
    peer.socket.write('{"type":"speech","speaker":"user","text":"Ouvre un chat"}\n');
    await heard.promise;
    assert.equal(calls, 0);
    const ask = `${JSON.stringify({ type: "requestTurn", id: workId })}\n`;
    peer.socket.write(ask + ask);
    assert.deepEqual(await peer.read(), { type: "turnDenied", id: workId });
    session.speak("OK");
    assert.equal((await peer.read()).type, "speak");
    peer.socket.end('{"type":"closed","reason":"closed"}\n');
    await once(peer.socket, "close");
    assert.equal(calls, fullAccess ? 1 : 0);
  }
});

test("only unstarted turns time out and completed work is not cancelled on close", async (t) => {
  let peer!: Awaited<ReturnType<typeof connect>>;
  let started = onceSignal();
  const signals: AbortSignal[] = [];
  const connection = fixture(
    t,
    async (path) => {
      peer = await connect(t, path, native);
      peer.socket.once("data", () => peer.socket.write('{"type":"sdp","sdp":"v=0 answer"}\n'));
    },
    true,
    async (_codex, _id, signal) => {
      signals.push(signal);
      started.resolve();
    },
  );
  const session = await connection.open();
  await peer.read();
  const send = (type: string, id: string) => peer.socket.write(`${JSON.stringify({ type, id })}\n`);
  send("requestTurn", workId);
  await started.promise;
  assert.equal(session.workRunning, false);
  connection.clock.advance(55000);
  assert.deepEqual(await peer.read(), { type: "turnDenied", id: workId });
  assert.equal(signals[0]?.aborted, true);
  started = onceSignal();
  const next = "ee".repeat(16);
  send("requestTurn", next);
  await started.promise;
  send("turnStarted", workId);
  send("turnStarted", next);
  send("turnEnded", workId);
  send("requestTurn", "cc".repeat(16));
  assert.equal((await peer.read()).type, "turnDenied");
  assert.equal(session.workRunning, true);
  connection.clock.advance(120000);
  assert.equal(signals[1]?.aborted, false);
  send("turnEnded", next);
  peer.socket.end('{"type":"closed","reason":"closed"}\n');
  await once(peer.socket, "close");
  await session.close();
  assert.equal(session.workRunning, false);
  assert.equal(signals[1]?.aborted, false);
  assert.equal(connection.clock.pendingTimers(), 0);
});

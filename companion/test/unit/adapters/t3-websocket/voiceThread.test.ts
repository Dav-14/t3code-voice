import assert from "node:assert/strict";
import { test } from "node:test";
import { DEFAULT_T3_PIN } from "../../../../src/adapters/t3-websocket/compatibility.ts";
import { WebSocketT3Backend } from "../../../../src/adapters/t3-websocket/webSocketBackend.ts";
import { FakeTransport } from "./fakes.ts";

const input = {
  projectId: "project-1",
  nonce: "0a".repeat(16),
  model: "gpt-6.1-terra",
  effort: "low",
};
const instance = {
  driver: "codex",
  enabled: true,
  displayName: "T3 Voice",
  config: { binaryPath: "/opt/t3-voice/codex", setupMode: "existing" },
};
const settings = { providerInstances: { codex_voice: instance } };
const launched = {
  threadId: "new",
  resumed: false,
  projection: {
    thread: { runtimeMode: "approval-required", modelSelection: { instanceId: "codex_voice" } },
  },
};

async function fixture(version = "0.1.17", voiceFullAccess = false) {
  const transport = new FakeTransport();
  transport.descriptor = { ...transport.descriptor, serverVersion: version };
  const backend = await WebSocketT3Backend.connect({
    transport,
    voiceFullAccess,
    pin: DEFAULT_T3_PIN,
  });
  const connection = transport.lastConnection();
  connection.responses.set("server.getSettings", settings);
  connection.responses.set("orchestration.launchThread", launched);
  return { connection, backend };
}

test("creates the voice provider once without updating other T3 settings", async () => {
  const { connection, backend } = await fixture();
  connection.responses.set("server.getSettings", {
    providerInstances: { codex: { driver: "codex" } },
  });
  connection.responses.set("server.updateSettings", settings);
  await backend.ensureVoiceProvider();
  assert.deepEqual(connection.requests, [
    { tag: "server.getSettings", payload: {} },
    {
      tag: "server.updateSettings",
      payload: {
        patch: {},
        providerInstanceMutation: { operation: "create", instanceId: "codex_voice", instance },
      },
    },
  ]);
});

test("launches a private approval-required thread with a stable command and the selected effort", async () => {
  const { connection, backend } = await fixture();
  await backend.launchVoiceThread(input);
  assert.deepEqual(connection.requests, [
    { tag: "server.getSettings", payload: {} },
    {
      tag: "orchestration.launchThread",
      payload: {
        commandId: `voice-${input.nonce}`,
        projectId: input.projectId,
        title: "T3 Voice",
        generateTitle: false,
        creationSource: "mobile",
        modelSelection: {
          instanceId: "codex_voice",
          model: input.model,
          options: { reasoningEffort: input.effort },
        },
        runtimeMode: "approval-required",
        interactionMode: "default",
        workspaceStrategy: { type: "root" },
        initialMessage: {
          text: `T3VOICE:${input.nonce}\nRespond only with OK. Do not use any tools.`,
          attachments: [],
        },
      },
    },
  ]);
});

test("full access is server-selected and T3 must confirm the same mode", async () => {
  const full = structuredClone(launched);
  full.projection.thread.runtimeMode = "full-access";
  for (const enabled of [true, false]) {
    const { connection, backend } = await fixture("0.1.17", enabled);
    connection.responses.set("orchestration.launchThread", enabled ? launched : full);
    await assert.rejects(backend.launchVoiceThread(input), /requested permissions/);
    if (enabled) {
      connection.responses.set("orchestration.launchThread", full);
      await backend.launchVoiceThread({ ...input, nonce: "bc".repeat(16) });
      assert.equal(
        (connection.requests.at(-1)?.payload as { runtimeMode: string } | undefined)?.runtimeMode,
        "full-access",
      );
    }
  }
});

test("a conflicting or disabled provider is never replaced, and no thread is launched", async () => {
  for (const bad of [
    { ...instance, enabled: false },
    { ...instance, driver: "other" },
    { ...instance, environment: [{ name: "TEST" }] },
    { ...instance, config: { binaryPath: "codex" } },
    { ...instance, config: { ...instance.config, homePath: "/other" } },
    { ...instance, config: { ...instance.config, launchArgs: "--other" } },
  ]) {
    const { connection, backend } = await fixture();
    connection.responses.set("server.getSettings", { providerInstances: { codex_voice: bad } });
    await assert.rejects(backend.launchVoiceThread(input), /conflict/);
    assert.equal(connection.requests.length, 1);
  }
});

test("fails closed on malformed settings, unsupported T3 versions or invalid socket names", async () => {
  const { connection, backend } = await fixture();
  for (const nonce of ["", `../${input.nonce}`, input.nonce.toUpperCase(), `${input.nonce}\n`]) {
    await assert.rejects(backend.launchVoiceThread({ ...input, nonce }));
  }
  assert.equal(connection.requests.length, 0);
  connection.responses.set("server.getSettings", {});
  await assert.rejects(backend.launchVoiceThread(input));
  assert.equal(connection.requests.length, 1);
  const older = await fixture("0.1.9");
  await assert.rejects(older.backend.launchVoiceThread(input));
  assert.equal(older.connection.requests.length, 0);
});

test("rejects a resumed or unexpectedly privileged launch", async () => {
  for (const result of [
    { ...launched, resumed: true },
    { threadId: "other", projection: { thread: { runtimeMode: "full-access" } } },
    null,
  ]) {
    const { connection, backend } = await fixture();
    connection.responses.set("orchestration.launchThread", result);
    await assert.rejects(backend.launchVoiceThread(input));
  }
});

test("a concurrent create can succeed only when the stored provider matches", async () => {
  const { connection, backend } = await fixture();
  let created = false;
  connection.answer = (tag) => {
    if (tag === "server.updateSettings") {
      created = true;
      throw new Error("Already exists");
    }
    return created ? settings : { providerInstances: {} };
  };
  await backend.ensureVoiceProvider();
  assert.deepEqual(
    connection.requests.map((r) => r.tag),
    ["server.getSettings", "server.updateSettings", "server.getSettings"],
  );
});

test("test binaries cannot be selected for remote T3 servers", async () => {
  const transport = Object.assign(new FakeTransport(), { baseUrl: "https://example.test" });
  transport.descriptor = { ...transport.descriptor, serverVersion: "0.1.17" };
  const backend = await WebSocketT3Backend.connect({
    transport,
    pin: DEFAULT_T3_PIN,
    voiceProviderBinary: "/tmp/fake",
  });
  await assert.rejects(backend.ensureVoiceProvider(), /loopback/);
  assert.equal(transport.lastConnection().requests.length, 0);
});

const turn = {
  threadId: "voice",
  projectId: "project",
  codex: "12345678-1234-1234-1234-123456789012",
  nonce: "aa".repeat(16),
  requestId: "bb".repeat(16),
};
const idle = {
  thread: {
    id: turn.threadId,
    projectId: turn.projectId,
    archivedAt: null,
    runtimeMode: "full-access",
    interactionMode: "default",
    providerInstanceId: "codex_voice",
    modelSelection: { instanceId: "codex_voice" },
    activeProviderThreadId: "provider",
  },
  providerThreads: [
    {
      id: "provider",
      driver: "codex",
      providerInstanceId: "codex_voice",
      appThreadId: turn.threadId,
      nativeThreadRef: { nativeId: turn.codex },
      status: "idle",
    },
  ],
  runs: [],
  runtimeRequests: [],
};

test("voice work requires a live matching full-access provider, project and idle thread", async () => {
  for (const [version, access] of [
    ["0.1.9", true],
    ["0.1.17", false],
  ] as const) {
    const { backend, connection } = await fixture(version, access);
    await assert.rejects(
      backend.requestVoiceTurn({ ...turn, signal: new AbortController().signal }),
    );
    assert.equal(connection.requests.length, 0);
  }
  const { backend, connection } = await fixture("0.1.17", true);
  for (const change of [
    ...[
      { id: "other" },
      { projectId: "other" },
      { archivedAt: "today" },
      { runtimeMode: "approval-required" },
      { providerInstanceId: "other" },
      { modelSelection: { instanceId: "other" } },
      { interactionMode: "plan" },
      { activeProviderThreadId: "missing" },
    ].map((patch) => ({ thread: { ...idle.thread, ...patch } })),
    ...[
      { driver: "other" },
      { providerInstanceId: "other" },
      { appThreadId: "other" },
      { nativeThreadRef: { nativeId: "other" } },
      { status: "active" },
    ].map((patch) => ({ providerThreads: [{ ...idle.providerThreads[0], ...patch }] })),
    { runs: [{ status: "running" }] },
    { runs: [{ status: "queued" }] },
    { runtimeRequests: [{ status: "pending" }] },
  ]) {
    connection.responses.set("orchestration.getThreadProjection", { ...idle, ...change });
    await assert.rejects(
      backend.requestVoiceTurn({ ...turn, signal: new AbortController().signal }),
      /safely/,
    );
  }
  const controller = new AbortController();
  connection.answer = () => {
    controller.abort();
    return idle;
  };
  await assert.rejects(backend.requestVoiceTurn({ ...turn, signal: controller.signal }));
  assert.ok(connection.requests.every((r) => r.tag === "orchestration.getThreadProjection"));
});

for (const status of ["running", "queued", "completed"]) {
  test(`voice hangup targets only its own message when ${status}`, async () => {
    const { backend, connection } = await fixture("0.1.17", true);
    const signal = new AbortController();
    connection.responses.set("orchestration.getThreadProjection", idle);
    await backend.requestVoiceTurn({ ...turn, signal: signal.signal });
    const messageId = `voice-work-${turn.nonce}-${turn.requestId}`;
    assert.deepEqual(connection.requests.at(-1), {
      tag: "orchestration.dispatchCommand",
      payload: {
        type: "message.dispatch",
        commandId: messageId,
        messageId,
        threadId: "voice",
        createdBy: "user",
        creationSource: "mobile",
        text: `T3VOICE-WORK:${turn.nonce}:${turn.requestId}`,
        attachments: [],
        dispatchMode: { type: "start_immediately" },
      },
    });
    connection.responses.set("orchestration.getThreadProjection", {
      runs: [
        { id: "other", userMessageId: "other", status: "running" },
        { id: "own", userMessageId: messageId, status },
      ],
    });
    signal.abort();
    await new Promise<void>((resolve) => setImmediate(resolve));
    const commands = connection.requests
      .filter((r) => r.tag === "orchestration.dispatchCommand")
      .slice(1);
    assert.deepEqual(
      commands.map((r) => r.payload),
      status === "completed"
        ? []
        : [
            {
              type: status === "queued" ? "queued-run.cancel" : "run.interrupt",
              threadId: "voice",
              runId: "own",
              commandId: `${messageId}-stop-own`,
            },
          ],
    );
  });
}

import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import { readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { test } from "node:test";
import {
  DEFAULT_T3_PIN,
  SHARED_VOICE_T3_VERSIONS,
} from "../../src/adapters/t3-websocket/compatibility.ts";
import { WebSocketT3Connector } from "../../src/adapters/t3-websocket/connector.ts";
import {
  exchangeVoiceProviderCredential,
  parsePairingCredential,
} from "../../src/adapters/t3-websocket/http.ts";
import {
  makeHttpTransport,
  WebSocketT3Backend,
} from "../../src/adapters/t3-websocket/webSocketBackend.ts";
import { findT3Binary, T3TestServer } from "./t3Server.ts";

// Only the disposable server operator sets up a link. The voice client never holds access:write.
async function linkPeer(local: T3TestServer, peer: T3TestServer) {
  const scopes = ["orchestration:read", "access:write"];
  const credential = parsePairingCredential(await local.createPairingLink(scopes));
  const result = await fetch(new URL("/oauth/token", local.baseUrl), {
    method: "POST",
    redirect: "error",
    body: new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:token-exchange",
      subject_token: credential,
      subject_token_type: "urn:t3:params:oauth:token-type:environment-bootstrap",
      requested_token_type: "urn:ietf:params:oauth:token-type:access_token",
      scope: scopes.join(" "),
      client_label: "Voice test operator",
    }),
  });
  assert.equal(result.status, 200);
  const admin = await WebSocketT3Backend.connect({
    transport: makeHttpTransport(
      local.baseUrl,
      ((await result.json()) as { access_token: string }).access_token,
    ),
    pin: DEFAULT_T3_PIN,
  });
  try {
    const linked = (await (
      await admin.connection()
    ).request("peerLinks.link", {
      url: peer.baseUrl,
      pairingCode: parsePairingCredential(await peer.createPairingLink()),
      access: "auto",
    })) as { environmentId: string; access: string };
    assert.equal(linked.access, "auto");
    assert.ok(linked.environmentId);
    return linked.environmentId;
  } finally {
    admin.close();
  }
}

async function install(server: T3TestServer) {
  await server.addGitProject("Voice");
  const voiceProviderBinary = join(server.root, "codex");
  const fixture = await readFile(new URL("./voiceProviderFixture.mjs", import.meta.url), "utf8");
  await writeFile(voiceProviderBinary, fixture.replace("ISOLATED_T3_ORIGIN", server.baseUrl), {
    mode: 0o700,
  });
  const link = await server.createPairingLink(["orchestration:read", "providers:manage"]);
  const setup = await exchangeVoiceProviderCredential(server.baseUrl, link);
  const installer = await WebSocketT3Backend.connect({
    transport: makeHttpTransport(server.baseUrl, setup.token),
    pin: DEFAULT_T3_PIN,
    voiceProviderBinary,
  });
  try {
    await installer.ensureVoiceProvider();
    const projectId = (await installer.listProjects())[0]?.id;
    assert.ok(projectId);
    return projectId;
  } finally {
    installer.close();
  }
}

const binary = findT3Binary();
test("only a real T3 run can launch, continue and delegate from the shared provider", {
  skip: !binary && "no T3 binary",
  timeout: 120000,
}, async (t) => {
  const server = await T3TestServer.start(binary as string);
  t.after(() => server.stop());
  const pairing = await new WebSocketT3Connector().pair(
    server.baseUrl,
    await server.createPairingLink(),
  );
  const backend = await WebSocketT3Backend.connect({
    transport: makeHttpTransport(server.baseUrl, pairing.token),
    pin: DEFAULT_T3_PIN,
    voiceProviderBinary: join(server.root, "codex"),
    voiceFullAccess: true,
  });
  t.after(() => backend.close());
  if (!SHARED_VOICE_T3_VERSIONS.includes(backend.serverInfo().version))
    return t.skip("requires a supported shared voice T3 version");
  const peer = await T3TestServer.start(binary as string);
  t.after(() => peer.stop());
  const [projectId, peerProjectId] = await Promise.all([install(server), install(peer)]);
  const environmentId = await linkPeer(server, peer);
  const probe = createServer();
  t.after(() => {
    probe.close();
  });
  probe.listen(join(server.root, "probe.sock"));
  await once(probe, "listening");
  const connected = once(probe, "connection");
  const nonce = "ab".repeat(16);
  const model = "gpt-6.1-terra";
  const states = new EventEmitter();
  const localThreads = new Set<string>();
  const activeRuns = new Map<string, string | null>();
  backend.subscribeShell({
    onEvent(event) {
      if (event.type === "thread.updated") {
        const thread = event.thread;
        localThreads.add(thread.id);
        if (thread.activeRunStatus === "running") activeRuns.set(thread.id, thread.latestRunId);
        else activeRuns.delete(thread.id);
        if (thread.status === "failed") states.emit("error", new Error("T3 fixture run failed."));
        states.emit(thread.status, thread.id);
      }
    },
  });
  // This probe uses only the MCP clients T3 supplied at bootstrap.
  const idle = once(states, "completed");
  const threadId = await backend.launchVoiceThread({ nonce, projectId, model, effort: "low" });
  assert.equal((await idle)[0], threadId);
  const [socket] = await connected;
  t.after(() => {
    socket.destroy();
  });
  const reader = createInterface({ input: socket })[Symbol.asyncIterator]();
  const receive = async () => {
    const line = await reader.next();
    assert.ok(!line.done);
    return JSON.parse(line.value);
  };
  const { threadId: codex } = await receive();
  const call = async (name: string, args: object) => {
    socket.write(`${JSON.stringify({ name, args })}\n`);
    return receive();
  };
  const launch = { title: "Task", modelSelection: { instanceId: "codex_voice", model } };
  assert.equal((await call("t3_thread_launch", launch)).code, "parent_not_active");
  const requestId = "bc".repeat(16);
  const running = once(states, "running");
  const start = performance.now();
  const controller = new AbortController();
  await backend.requestVoiceTurn({
    threadId,
    projectId,
    codex,
    nonce,
    requestId,
    signal: controller.signal,
  });
  assert.equal((await running)[0], threadId);
  t.diagnostic(
    `Voice request to running shell event in ${Math.round(performance.now() - start)} ms`,
  );
  const checkAccess = async (target: object, expected: string) => {
    const read = await call("t3_thread_read", target);
    assert.equal(read.runtimeMode, expected);
    assert.equal(read.pendingRequests, 0);
    return read;
  };
  const parentRun = (await checkAccess({ threadId }, "full-access")).activeRunId;
  assert.ok(parentRun);
  const denied = await call("t3_thread_launch", {
    ...launch,
    environmentId: "unlinked-voice-test",
    title: "Unlinked",
  });
  assert.equal(denied.code, "invalid_request");
  const remoteLaunch = { ...launch, environmentId, projectId: peerProjectId, title: "Remote" };
  assert.equal(
    (await call("t3_thread_launch", { ...remoteLaunch, runtimeMode: "full-access" })).code,
    "runtime_mode_escalation_denied",
  );
  const remote = await call("t3_thread_launch", { ...remoteLaunch, runtimeMode: "auto" });
  assert.ok(remote.threadId, remote.code);
  assert.equal(remote.model, model);
  const onPeer = { environmentId, threadId: remote.threadId };
  assert.ok((await call("t3_thread_send", { ...onPeer, message: "go" })).ok);
  assert.ok((await call("t3_thread_wait", onPeer)).ok);
  assert.ok((await checkAccess(onPeer, "auto")).answered);
  const create = { ...launch, clientRequestId: "fixture-launch" };
  const created = await call("t3_thread_launch", create);
  assert.ok(created.threadId);
  assert.equal((await call("t3_thread_launch", create)).threadId, created.threadId);
  assert.equal(created.model, model);
  const target = { threadId: created.threadId };
  assert.ok((await call("t3_thread_send", { ...target, message: "check-full-access" })).ok);
  assert.ok((await call("t3_thread_wait", target)).ok);
  assert.ok((await checkAccess(target, "full-access")).answered);
  // The fake Codex holds both answers until T3 reports both distinct runs as running.
  const delegate = async (job: string) => {
    const gate = createServer();
    t.after(() => {
      gate.close();
    });
    gate.listen(join(server.root, `${job}.sock`));
    await once(gate, "listening");
    const connected = once(gate, "connection");
    const child = await call("delegate_task", {
      task: `check-full-access ${job}`,
      target: { providerInstanceId: "codex_voice", model },
      mode: "async",
      clientRequestId: `fixture-${job}`,
    });
    assert.ok(child.taskId && child.childThreadId && child.childRunId, child.code);
    return {
      job,
      connected,
      taskId: child.taskId,
      threadId: child.childThreadId,
      runId: child.childRunId,
    };
  };
  const alpha = await delegate("alpha");
  const beta = await delegate("beta");
  assert.notEqual(alpha.taskId, beta.taskId);
  assert.notEqual(alpha.threadId, beta.threadId);
  assert.notEqual(alpha.runId, beta.runId);
  for (const child of [alpha, beta]) {
    await child.connected;
    while (!activeRuns.has(child.threadId)) await once(states, "running");
  }
  for (const child of [alpha, beta]) {
    const read = await checkAccess({ threadId: child.threadId }, "full-access");
    assert.equal(read.status, "running");
    assert.equal(read.parentThreadId, threadId);
    assert.equal(read.activeRunId, child.runId);
    assert.equal(read.providerInstanceId, "codex_voice");
    assert.deepEqual(read.results, []);
  }
  assert.equal((await checkAccess({ threadId }, "full-access")).activeRunId, parentRun);
  // Release in reverse order. A result belongs to its thread and run, not to the next waiter.
  for (const { job, threadId: childThreadId, runId, connected } of [beta, alpha]) {
    const [gate] = await connected;
    gate.end("release");
    const wait = await call("t3_thread_wait", { threadId: childThreadId, runId });
    assert.equal(wait.status, "completed");
    const read = await checkAccess({ threadId: childThreadId }, "full-access");
    assert.deepEqual(read.results, [{ runId, text: `fixture ${job}` }]);
  }

  const interrupted = once(states, "interrupted");
  const closedAt = performance.now();
  controller.abort();
  assert.equal((await interrupted)[0], threadId);
  t.diagnostic(
    `Abort to interrupted shell event in ${Math.round(performance.now() - closedAt)} ms`,
  );
  assert.equal((await call("t3_thread_launch", launch)).code, "parent_not_active");
  assert.equal(
    (await call("t3_thread_send", { ...target, message: "go" })).code,
    "parent_not_active",
  );
  assert.equal((await call("delegate_task", { task: "go" })).code, "parent_not_active");
  assert.equal(
    (await call("t3_thread_send", { ...onPeer, message: "go" })).code,
    "parent_not_active",
  );
  // A remote launch must never fall back to another local chat.
  assert.deepEqual(
    localThreads,
    new Set([threadId, created.threadId, alpha.threadId, beta.threadId]),
  );
});

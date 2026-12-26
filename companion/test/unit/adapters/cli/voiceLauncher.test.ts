import assert from "node:assert/strict";
import { test } from "node:test";
import { voiceLauncher } from "../../../../src/adapters/cli/serve.ts";
import { ShellState } from "../../../../src/core/shellState.ts";
import type { VoiceThreadRequest } from "../../../../src/ports/t3Backend.ts";
import { project, thread } from "../../builders.ts";
import { FakeClock, FakeT3Backend } from "../../fakePorts.ts";

const request = { sdpOffer: "offer", instructions: "", tools: [] };

test("voice only opens on the unique configured project of a connected T3", async () => {
  const calls: VoiceThreadRequest[] = [];
  const backend = Object.assign(new FakeT3Backend(), {
    async launchVoiceThread(input: VoiceThreadRequest) {
      calls.push(input);
      return "thread";
    },
  });
  let state: ShellState | null = null;
  const launch = voiceLauncher(backend, () => state, "default-model", "low");
  await assert.rejects(launch("/Voice", request, "a"), /unavailable/);
  state = new ShellState();
  state.projects.set("other", project("other", "Voice", { workspaceRoot: "/other" }));
  await assert.rejects(launch("/Voice", request, "a"), /unavailable/);
  for (const id of ["one", "two"])
    state.projects.set(id, project(id, id, { workspaceRoot: "/Voice" }));
  await assert.rejects(launch("/Voice", request, "a"), /unavailable/);
  state.projects.delete("two");
  await launch("/Voice", request, "a");
  await launch("/Voice", { ...request, codexModel: "selected", codexReasoningEffort: "high" }, "b");
  assert.deepEqual(calls, [
    { projectId: "one", nonce: "a", model: "default-model", effort: "low" },
    { projectId: "one", nonce: "b", model: "selected", effort: "high" },
  ]);
});

test("recovery targets only the original idle project and provider without launching a new agent", async () => {
  const state = new ShellState();
  state.projects.set("p1", project("p1", "Voice", { workspaceRoot: "/Voice" }));
  const backend = Object.assign(new FakeT3Backend(), {
    async launchVoiceThread() {
      throw new Error("new agent");
    },
  });
  const launch = voiceLauncher(backend, () => state, "model", "low");
  const resume = { thread: "original", codex: "12345678-1234-1234-1234-123456789012" };
  const old = thread("original", { providerInstanceId: "codex_voice" });
  for (const patch of [
    { archived: true },
    { projectId: "other" },
    { activeRunStatus: "running" },
    { providerInstanceId: "other" },
  ]) {
    state.threads.set("original", { ...old, ...patch });
    await assert.rejects(launch("/Voice", request, "a", resume), /safely resume/);
  }
  assert.equal(backend.commands.length, 0);
  state.threads.set("original", old);
  assert.equal((await launch("/Voice", request, "a", resume)).thread, "original");
  assert.deepEqual(backend.commands, [
    {
      type: "send",
      commandId: "voice-a",
      messageId: "voice-a",
      threadId: "original",
      mode: "queue",
      text: `T3VOICE-RESUME:a:${resume.codex}\nRespond only with OK. Do not use any tools.`,
    },
  ]);
});

test("call work stays bound to its launch or recovery even when the shell changes", async () => {
  for (const recovery of [false, true]) {
    const state = new ShellState();
    state.projects.set("p1", project("p1", "Voice", { workspaceRoot: "/Voice" }));
    const owner = thread("original", { providerInstanceId: "codex_voice" });
    state.threads.set(owner.id, owner);
    const calls: unknown[] = [];
    const backend = Object.assign(new FakeT3Backend(), {
      async launchVoiceThread() {
        return owner.id;
      },
      async requestVoiceTurn(input: unknown) {
        calls.push(input);
      },
    });
    const launch = voiceLauncher(backend, () => state, "model", "low");
    const codex = "12345678-1234-1234-1234-123456789012";
    const voice = await launch(
      "/Voice",
      request,
      "nonce",
      recovery ? { thread: owner.id, codex } : undefined,
    );
    const { signal } = new AbortController();
    if (recovery) await assert.rejects(voice.requestTurn("other", "id", signal));
    for (const change of [
      { archived: true },
      { isSubagent: true },
      { projectId: "other" },
      { providerInstanceId: "other" },
      { activeRunStatus: "running" },
    ]) {
      state.threads.set(owner.id, { ...owner, ...change });
      await assert.rejects(voice.requestTurn(codex, "id", signal));
    }
    state.threads.set(owner.id, owner);
    await voice.requestTurn(codex, "id", signal);
    state.projects.clear();
    await assert.rejects(voice.requestTurn(codex, "id", signal));
    assert.deepEqual(calls, [
      { threadId: owner.id, projectId: "p1", codex, nonce: "nonce", requestId: "id", signal },
    ]);
  }
});

test("work can follow a finishing wake only on the same thread and run", async () => {
  const state = new ShellState();
  state.projects.set("p1", project("p1", "Voice", { workspaceRoot: "/Voice" }));
  const clock = new FakeClock();
  const active = thread("voice", {
    providerInstanceId: "codex_voice",
    latestRunId: "wake",
    activeRunStatus: "running",
  });
  let sends = 0;
  const backend = Object.assign(new FakeT3Backend(), {
    async launchVoiceThread() {
      return active.id;
    },
    async requestVoiceTurn() {
      sends++;
    },
  });
  const launch = voiceLauncher(backend, () => state, "model", "low", clock);
  const voice = await launch("/Voice", request, "nonce");
  for (const outcome of ["abort", "different", "same"]) {
    state.threads.set(active.id, active);
    const controller = new AbortController();
    const waiting = voice.requestTurn("codex", "id", controller.signal);
    if (outcome === "abort") controller.abort();
    state.threads.set(active.id, {
      ...active,
      activeRunStatus: null,
      latestRunId: outcome === "different" ? "other" : "wake",
    });
    clock.advance(50);
    if (outcome === "same") await waiting;
    else await assert.rejects(waiting);
  }
  assert.equal(sends, 1);
});

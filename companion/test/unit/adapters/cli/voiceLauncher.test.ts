import assert from "node:assert/strict";
import { test } from "node:test";
import { voiceLauncher } from "../../../../src/adapters/cli/serve.ts";
import { ShellState } from "../../../../src/core/shellState.ts";
import type { VoiceThreadRequest } from "../../../../src/ports/t3Backend.ts";
import { project, thread } from "../../builders.ts";
import { FakeT3Backend } from "../../fakePorts.ts";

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
  assert.equal(await launch("/Voice", request, "a", resume), "original");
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

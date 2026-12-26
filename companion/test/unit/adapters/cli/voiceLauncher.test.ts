import assert from "node:assert/strict";
import { test } from "node:test";
import { voiceLauncher } from "../../../../src/adapters/cli/serve.ts";
import { ShellState } from "../../../../src/core/shellState.ts";
import type { VoiceThreadRequest } from "../../../../src/ports/t3Backend.ts";
import { project } from "../../builders.ts";
import { FakeT3Backend } from "../../fakePorts.ts";

const request = { sdpOffer: "offer", instructions: "", tools: [] };

test("voice only opens on the unique configured project of a connected T3", async () => {
  const calls: VoiceThreadRequest[] = [];
  const backend = Object.assign(new FakeT3Backend(), {
    async launchVoiceThread(input: VoiceThreadRequest) {
      calls.push(input);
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

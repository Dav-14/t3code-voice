import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { CodexLiveEngine } from "../../../../src/adapters/codex-live/codexLiveEngine.ts";
import { voiceReviewQueue } from "../../../../src/adapters/codex-live/voiceReview.ts";
import { FakeClock, settle } from "../../fakePorts.ts";
import { FakeCodexRpc, THREAD } from "./fakes.ts";

const request = { sdpOffer: "offer", instructions: "private", tools: [], archiveVoice: true };
function setup() {
  const rpc = new FakeCodexRpc();
  const clock = new FakeClock();
  const original = rpc.request.bind(rpc);
  rpc.request = async (method, params) =>
    method === "thread/read"
      ? { thread: { id: THREAD, path: "/rollout", cwd: "/workspace" } }
      : original(method, params);
  const queued: string[] = [];
  const engine = new CodexLiveEngine({
    clock,
    startAppServer: () => rpc,
    acceptedVersions: ["0.163.0"],
    threadModel: "model",
    threadReasoningEffort: "low",
    review: async ({ id }) => {
      queued.push(id);
    },
  });
  return { rpc, engine, queued, clock };
}
test("a persisted call waits for final closure and only enqueues its own thread once", async () => {
  const { rpc, engine, queued } = setup();
  const session = await engine.openSession(request, () => {});
  assert.equal(session.archivesConversation, true);
  assert.equal(rpc.sent("thread/start")[0].ephemeral, false);
  assert.equal(rpc.sent("thread/realtime/start")[0].flushTranscriptTailOnSessionEnd, true);
  const closing = session.close();
  rpc.notifyClient("thread/realtime/closed", { threadId: "other" });
  await settle();
  assert.equal(rpc.closed, false);
  assert.deepEqual(queued, []);
  rpc.notifyClient("thread/realtime/closed", { threadId: THREAD });
  rpc.notifyClient("thread/realtime/closed", { threadId: THREAD });
  await Promise.all([closing, session.close()]);
  assert.deepEqual(queued, [THREAD]);
  assert.equal(rpc.closed, true);
});
test("no archive for a preview or a device without a route", async () => {
  for (const flags of [{ preview: true }, { archiveVoice: false }]) {
    const { rpc, engine, queued } = setup();
    const session = await engine.openSession({ ...request, ...flags }, () => {});
    assert.equal(rpc.sent("thread/start")[0].ephemeral, true);
    await session.close();
    assert.deepEqual(queued, []);
  }
});
test("a stop timeout still recovers the dedicated thread", async () => {
  const { clock, rpc, engine, queued } = setup();
  const session = await engine.openSession(request, () => {});
  rpc.answersStop = false;
  const closing = session.close();
  clock.advance(10000);
  await closing;
  assert.deepEqual(queued, [THREAD]);
});
test("queue only contains metadata and rejects conflicting or escaped sources", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "review-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const directory = join(root, "queue");
  const enqueue = voiceReviewQueue(directory, root);
  const id = "12345678-1234-1234-1234-123456789abc";
  const file = `rollout-test-${id}.jsonl`;
  await mkdir(join(root, "sessions"));
  const thread = { id, path: join(root, "sessions", file), cwd: "/workspace" };
  await writeFile(thread.path, "private");
  await Promise.all([enqueue(thread), enqueue(thread)]);
  assert.deepEqual(await readdir(directory), [`${id}.json`]);
  assert.deepEqual(JSON.parse(await readFile(join(directory, `${id}.json`), "utf8")), {
    id,
    file,
    cwd: thread.cwd,
  });
  await assert.rejects(enqueue({ ...thread, cwd: "/other" }));
  await assert.rejects(enqueue({ ...thread, path: join(root, file) }));
});

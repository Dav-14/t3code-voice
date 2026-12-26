import assert from "node:assert/strict";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { FileConfigStore } from "../../../../src/adapters/config/fileConfigStore.ts";
import { RepositoryCatalog } from "../../../../src/adapters/config/repositoryCatalog.ts";
import { SqliteTaskRegistry } from "../../../../src/adapters/task-registry/sqliteTaskRegistry.ts";
import { FileTranscriptArchive } from "../../../../src/adapters/transcript-archive/fileTranscriptArchive.ts";
import { DeviceRepositories } from "../../../../src/core/deviceRepositories.ts";
import { TranscriptOutbox } from "../../../../src/core/transcriptOutbox.ts";
import { pairedDevice } from "../../builders.ts";
import { FakeClock } from "../../fakePorts.ts";

test("a private inbox recovers a delivery persisted while the volume had unsafe permissions", async (t) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "t3voice-delivery-")));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const inbox = join(dir, "inbox");
  mkdirSync(inbox, { mode: 0o700 });
  const store = new FileConfigStore(dir);
  await store.updateDevices(() => [pairedDevice()]);
  const repositories = new DeviceRepositories({
    store,
    skills: new RepositoryCatalog(undefined),
    brains: new RepositoryCatalog(
      JSON.stringify({ "demo/brain": inbox }),
      FileTranscriptArchive.checkDirectory,
    ),
    archive: (path) => new FileTranscriptArchive(path),
  });
  assert.equal(await repositories.save("d1", { skills: "", brain: "demo/brain" }), true);
  const target = (await repositories.forSession("d1"))?.exportTarget;
  assert.ok(target);
  const clock = new FakeClock();
  const path = join(dir, "tasks.sqlite");
  const reply = {
    id: "Mixed_CASE-1",
    startedAt: new Date(clock.now()).toISOString(),
    truncated: false,
    text: "Bonjour.",
  };
  const first = SqliteTaskRegistry.open(path);
  first.saveTranscript("d1", reply, target);
  first.close();
  async function recover() {
    const registry = SqliteTaskRegistry.open(path);
    try {
      const outbox = new TranscriptOutbox({
        registry,
        repositories,
        clock,
        log: () => {},
        isRevoked: async () => false,
        read: (device, id) => registry.transcript(device, id),
      });
      outbox.wake();
      await outbox.stop();
      return registry.nextExport();
    } finally {
      registry.close();
    }
  }
  chmodSync(inbox, 0o750);
  assert.equal((await recover())?.due, clock.now() + 60_000);
  assert.deepEqual(readdirSync(inbox), []);
  chmodSync(inbox, 0o700);
  clock.advance(60_000);
  assert.equal(await recover(), null);
  assert.deepEqual(readdirSync(inbox), [`${reply.id}.json`]);
  const saved = JSON.parse(readFileSync(join(inbox, `${reply.id}.json`), "utf8"));
  assert.deepEqual(saved, { ...reply, revision: saved.revision });
  assert.match(saved.revision, /^[a-f0-9]{64}$/);
});

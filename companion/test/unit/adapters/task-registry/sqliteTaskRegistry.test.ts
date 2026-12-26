// The SQLite task registry, on a real file in a temporary directory.

import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, test } from "node:test";
import { SqliteTaskRegistry } from "../../../../src/adapters/task-registry/sqliteTaskRegistry.ts";
import { ConfigError } from "../../../../src/ports/configStore.ts";
import type { UsageRecord } from "../../../../src/ports/taskRegistry.ts";
import { followedTask } from "../../builders.ts";

async function privateDir() {
  const dir = join(await mkdtemp(join(tmpdir(), "t3voice-registry-")), "t3voice");
  await mkdir(dir, { mode: 0o700 });
  return dir;
}

describe("SQLite task registry", () => {
  test("a followed task is still there after the registry is reopened", async () => {
    const path = join(await privateDir(), "tasks.sqlite");
    const first = SqliteTaskRegistry.open(path);
    first.follow(followedTask("t1", { spokenName: "tests Reviews", origin: "voice" }));
    first.follow(followedTask("t2", { spokenName: "page offre", cursor: 42, lastEventKey: "k" }));
    first.close();

    const second = SqliteTaskRegistry.open(path);

    assert.deepEqual(second.followedTasks(), [
      followedTask("t1", { spokenName: "tests Reviews", origin: "voice" }),
      followedTask("t2", { spokenName: "page offre", cursor: 42, lastEventKey: "k" }),
    ]);
    second.close();
  });

  test("unfollow removes the task, and says whether it was followed", async () => {
    const registry = SqliteTaskRegistry.open(join(await privateDir(), "tasks.sqlite"));
    registry.follow(followedTask("t1"));

    assert.equal(registry.unfollow("t1"), true);
    assert.equal(registry.unfollow("t1"), false);
    assert.deepEqual(registry.followedTasks(), []);
    registry.close();
  });

  test("a thread or a spoken name is never followed twice", async () => {
    const registry = SqliteTaskRegistry.open(join(await privateDir(), "tasks.sqlite"));
    registry.follow(followedTask("t1", { spokenName: "tests Reviews" }));

    assert.throws(() => registry.follow(followedTask("t1", { spokenName: "autre nom" })));
    assert.throws(() => registry.follow(followedTask("t2", { spokenName: "tests Reviews" })));
    registry.close();
  });

  test("an announced event is still known after the registry is reopened", async () => {
    const path = join(await privateDir(), "tasks.sqlite");
    const first = SqliteTaskRegistry.open(path);
    first.follow(followedTask("t1"));
    first.markAnnounced("t1", "completed", "completed:run-1");
    // A thread no longer followed is left alone.
    first.markAnnounced("t9", "failed", "failed:run-1");
    first.close();

    const second = SqliteTaskRegistry.open(path);

    assert.deepEqual(second.followedTasks(), [
      followedTask("t1", { lastAnnouncedState: "completed", lastEventKey: "completed:run-1" }),
    ]);
    second.close();
  });

  test("each event of a thread keeps its own summary, until the thread is unfollowed", async () => {
    const path = join(await privateDir(), "tasks.sqlite");
    const first = SqliteTaskRegistry.open(path);
    first.follow(followedTask("t1"));
    assert.equal(first.summaryOf("t1", "completed:run-1"), null);
    first.saveSummary("t1", "completed:run-1", { short: "Court 1." });
    first.saveSummary("t1", "completed:run-2", { short: "Court 2." });
    first.close();

    const second = SqliteTaskRegistry.open(path);
    assert.deepEqual(second.summaryOf("t1", "completed:run-1"), { short: "Court 1." });
    assert.deepEqual(second.summaryOf("t1", "completed:run-2"), { short: "Court 2." });
    second.unfollow("t1");
    assert.equal(second.summaryOf("t1", "completed:run-2"), null);
    second.close();
  });

  test("a database written before the long summary was dropped keeps its short summaries", async () => {
    const path = join(await privateDir(), "tasks.sqlite");
    SqliteTaskRegistry.open(path).close();
    // The schema as it was then: version 3, with a "long" column and no "billing" column.
    const db = new DatabaseSync(path);
    db.exec(`DROP TABLE transcript_checkpoints;
      DROP TABLE assistant_transcripts;
      ALTER TABLE usage_records DROP COLUMN billing;
      DROP TABLE task_summaries;
      CREATE TABLE task_summaries (
        thread_id TEXT NOT NULL,
        event_key TEXT NOT NULL,
        short TEXT NOT NULL,
        long TEXT NOT NULL,
        PRIMARY KEY (thread_id, event_key)
      );
      INSERT INTO task_summaries VALUES ('t1', 'completed:run-1', 'Court.', 'Long.');
      PRAGMA user_version = 3;`);
    db.close();

    const registry = SqliteTaskRegistry.open(path);
    registry.follow(followedTask("t1"));
    assert.deepEqual(registry.summaryOf("t1", "completed:run-1"), { short: "Court." });
    registry.saveSummary("t1", "completed:run-2", { short: "Court 2." });
    assert.deepEqual(registry.summaryOf("t1", "completed:run-2"), { short: "Court 2." });
    registry.close();
  });

  test("the database file is created readable by its owner only", async () => {
    const path = join(await privateDir(), "tasks.sqlite");

    SqliteTaskRegistry.open(path).close();

    assert.equal((await stat(path)).mode & 0o777, 0o600);
  });

  test("a database file other users can read is refused", async () => {
    const path = join(await privateDir(), "tasks.sqlite");
    await writeFile(path, "", { mode: 0o644 });
    await chmod(path, 0o644);

    assert.throws(() => SqliteTaskRegistry.open(path), ConfigError);
  });

  test("a directory other users can open is refused", async () => {
    const dir = await privateDir();
    await chmod(dir, 0o755);

    assert.throws(() => SqliteTaskRegistry.open(join(dir, "tasks.sqlite")), ConfigError);
  });

  test("usage records are kept per day, and saving a session again replaces its record", async () => {
    const path = join(await privateDir(), "tasks.sqlite");
    const first = SqliteTaskRegistry.open(path);
    const record: UsageRecord = {
      sessionId: "s1",
      engine: "gpt-live-1",
      billing: "usd",
      day: "2026-10-26",
      startedAt: "2026-10-26T10:00:00.000Z",
      minutes: 1,
      estimatedCostUsd: 0.05,
    };
    first.saveUsage(record);
    first.saveUsage({ ...record, minutes: 2.5, estimatedCostUsd: 0.125 });
    first.saveUsage({ ...record, sessionId: "s0", day: "2026-10-25" });
    first.close();

    const second = SqliteTaskRegistry.open(path);

    assert.deepEqual(second.usageOn("2026-10-26"), [
      { ...record, minutes: 2.5, estimatedCostUsd: 0.125 },
    ]);
    assert.equal(second.usageOn("2026-10-25").length, 1);
    second.close();
  });

  test("a usage record keeps whether its minutes were billed in dollars or to the plan", async () => {
    const path = join(await privateDir(), "tasks.sqlite");
    const registry = SqliteTaskRegistry.open(path);
    const record: UsageRecord = {
      sessionId: "s1",
      engine: "gpt-live-1-codex",
      billing: "plan_quota",
      day: "2026-10-26",
      startedAt: "2026-10-26T10:00:00.000Z",
      minutes: 3,
      estimatedCostUsd: 0,
    };
    registry.saveUsage(record);
    assert.deepEqual(registry.usageOn("2026-10-26"), [record]);
    registry.close();
  });

  test("usage records saved before plan engines existed were billed in dollars", async () => {
    const path = join(await privateDir(), "tasks.sqlite");
    SqliteTaskRegistry.open(path).close();
    // As the registry of #39 left it: four migrations, no "billing" column.
    const db = new DatabaseSync(path);
    db.exec(`DROP TABLE transcript_checkpoints;
      DROP TABLE assistant_transcripts;
      ALTER TABLE usage_records DROP COLUMN billing;
      INSERT INTO usage_records (session_id, engine, day, started_at, minutes, estimated_cost_usd)
      VALUES ('s0', 'gpt-live-1', '2026-10-25', '2026-10-25T10:00:00.000Z', 2, 0.1);
      PRAGMA user_version = 4;`);
    db.close();

    const registry = SqliteTaskRegistry.open(path);
    assert.equal(registry.usageOn("2026-10-25")[0]?.billing, "usd");
    registry.close();
  });

  test("a registry made before usage records gets their table, and keeps its tasks", async () => {
    const path = join(await privateDir(), "tasks.sqlite");
    const old = SqliteTaskRegistry.open(path);
    old.follow(followedTask("t1"));
    old.close();
    // As the registry of #22 left it: two migrations, and summaries with a "long" column.
    const db = new DatabaseSync(path);
    db.exec(`DROP TABLE transcript_checkpoints;
      DROP TABLE assistant_transcripts;
      DROP TABLE usage_records;
      ALTER TABLE task_summaries ADD COLUMN long TEXT NOT NULL DEFAULT '';
      PRAGMA user_version = 2;`);
    db.close();

    const registry = SqliteTaskRegistry.open(path);

    assert.deepEqual(registry.usageOn("2026-10-26"), []);
    assert.equal(registry.followedTasks().length, 1);
    registry.close();
  });
});

describe("Assistant transcripts", () => {
  test("two-speaker history stays private across restarts", async () => {
    const path = join(await privateDir(), "tasks.sqlite");
    const first = SqliteTaskRegistry.open(path);
    const item = {
      id: "session",
      startedAt: "2026-10-25T10:00:00.000Z",
      truncated: false,
      text: "Vous · Bonjour",
      bothSpeakers: true as const,
    };
    first.saveTranscript("phone", item);
    first.close();
    const registry = SqliteTaskRegistry.open(path);
    assert.deepEqual(registry.transcript("phone", item.id), item);
    assert.throws(() =>
      registry.saveTranscript("phone", { ...item, id: "other" }, { name: "brain", key: "test" }),
    );
    assert.equal(registry.nextExport(), null);
    registry.close();
  });

  test("history sync preserves incomplete status and cannot overwrite a concurrent edit or revive a deleted call", async () => {
    const path = join(await privateDir(), "tasks.sqlite");
    const first = SqliteTaskRegistry.open(path);
    const record = {
      id: "session",
      startedAt: "2026-10-25T10:00:00.000Z",
      truncated: false,
      text: "Vous · Bonjour",
      bothSpeakers: true as const,
    };
    first.checkpointTranscript("phone", record);
    first.close();
    const registry = SqliteTaskRegistry.open(path);
    registry.recoverTranscripts();
    const text = `${record.text}\n\nAssistant · Salut`;
    assert.equal(registry.extendTranscript("other", record.id, record.text, text), false);
    assert.equal(registry.extendTranscript("phone", record.id, record.text, text), true);
    assert.equal(registry.extendTranscript("phone", record.id, record.text, "different"), false);
    assert.deepEqual(registry.transcript("phone", record.id), {
      ...record,
      text,
      status: "incomplete",
    });
    assert.equal(registry.nextExport(), null);
    registry.deleteTranscript("phone", record.id);
    assert.equal(registry.extendTranscript("phone", record.id, text, text), false);
    registry.saveTranscript("phone", { ...record, bothSpeakers: undefined });
    assert.equal(registry.extendTranscript("phone", record.id, record.text, text), false);
    registry.close();
  });

  test("survive restarts, are scoped to one device and expire at the cutoff", async () => {
    const path = join(await privateDir(), "tasks.sqlite");
    const first = SqliteTaskRegistry.open(path);
    const item = { id: "session", startedAt: "2026-10-25T10:00:00.000Z", truncated: true };
    first.saveTranscript("phone", { ...item, text: "Bonjour." });
    first.close();
    const registry = SqliteTaskRegistry.open(path);
    assert.deepEqual(registry.transcripts("phone"), [item]);
    assert.deepEqual(registry.transcript("phone", item.id), { ...item, text: "Bonjour." });
    assert.deepEqual(registry.transcripts("other"), []);
    assert.equal(registry.transcript("other", item.id), null);
    assert.equal(registry.deleteTranscript("other", item.id), false);
    registry.purgeTranscripts("2026-10-25T09:59:59.999Z");
    assert.deepEqual(registry.transcripts("phone"), [item]);
    registry.purgeTranscripts(item.startedAt);
    assert.equal(registry.transcript("phone", item.id), null);
    registry.close();
  });

  test("only the 100 latest sessions of each phone remain, newest first", async () => {
    const registry = SqliteTaskRegistry.open(join(await privateDir(), "tasks.sqlite"));
    const record = { startedAt: "2026-10-26T10:00:00.000Z", truncated: false, text: "OK" };
    registry.saveTranscript("other", { ...record, id: "other" });
    for (let i = 0; i < 101; i++) registry.saveTranscript("phone", { ...record, id: String(i) });
    assert.equal(registry.transcripts("phone").length, 100);
    assert.equal(registry.transcripts("phone")[0]?.id, "100");
    assert.equal(registry.transcript("phone", "0"), null);
    assert.equal(registry.deleteTranscript("phone", "100"), true);
    assert.equal(registry.transcript("phone", "100"), null);
    assert.equal(registry.transcripts("other").length, 1);
    registry.close();
  });
});

test("the transcript and its destination survive restart together, without backfill or redirection", async () => {
  const path = join(await privateDir(), "tasks.sqlite");
  const registry = SqliteTaskRegistry.open(path);
  const old = { id: "old", startedAt: "2026-10-25T10:00:00.000Z", text: "Reply", truncated: false };
  const item = { ...old, id: "new" };
  const target = { name: "org/brain", key: "fingerprint" };
  registry.saveTranscript("phone", old);
  registry.saveTranscript("phone", item, target);
  registry.saveTranscript("phone", item, { name: "other/brain", key: "other" });
  registry.close();
  const next = SqliteTaskRegistry.open(path);
  const job = { id: item.id, deviceId: "phone", target, attempts: 0, due: 0 };
  assert.deepEqual(next.nextExport(), job);
  assert.equal(next.exportTarget("other", item.id), null);
  next.finishExport(item.id, 100);
  next.close();
  const final = SqliteTaskRegistry.open(path);
  assert.deepEqual(final.nextExport(), { ...job, due: 100, attempts: 1 });
  final.finishExport(item.id, null);
  assert.equal(final.nextExport(), null);
  assert.deepEqual(final.exportTarget("phone", item.id), target);
  final.saveTranscript("phone", { ...item, id: "pending" }, target);
  final.deleteTranscript("phone", "pending");
  assert.equal(final.nextExport(), null);
  final.saveTranscript("phone", { ...item, id: "expired" }, target);
  final.purgeTranscripts(item.startedAt);
  assert.equal(final.nextExport(), null);
  final.close();
});

describe("Two-speaker call checkpoints", () => {
  const snapshot = {
    id: "call",
    startedAt: "2026-10-25T10:00:00.000Z",
    truncated: false,
    bothSpeakers: true as const,
    text: "Vous · Bonjour",
  };

  test("only the latest private snapshot becomes incomplete history at startup", async () => {
    const path = join(await privateDir(), "tasks.sqlite");
    const first = SqliteTaskRegistry.open(path);
    assert.throws(() =>
      first.checkpointTranscript("phone", { ...snapshot, bothSpeakers: undefined }),
    );
    first.checkpointTranscript("phone", snapshot);
    const latest = { ...snapshot, text: "Vous · Bonjour\nAssistant · Salut" };
    first.checkpointTranscript("phone", latest);
    first.checkpointTranscript("other", { ...snapshot, text: "Unrelated" });
    first.checkpointTranscript("other", { ...snapshot, id: "second", truncated: true });
    assert.deepEqual(first.transcripts("phone"), []);
    assert.equal(first.transcript("phone", snapshot.id), null);
    assert.equal(first.nextExport(), null);
    first.close();

    const registry = SqliteTaskRegistry.open(path);
    assert.deepEqual(registry.transcripts("phone"), []);
    registry.recoverTranscripts();
    registry.recoverTranscripts();
    assert.deepEqual(registry.transcripts("phone"), [
      { id: snapshot.id, startedAt: snapshot.startedAt, truncated: false, status: "incomplete" },
    ]);
    assert.deepEqual(registry.transcript("phone", snapshot.id), {
      ...latest,
      status: "incomplete",
    });
    assert.equal(registry.transcript("other", snapshot.id), null);
    assert.deepEqual(registry.transcript("other", "second"), {
      ...snapshot,
      id: "second",
      truncated: true,
      status: "incomplete",
    });
    assert.equal(registry.nextExport(), null);
    assert.equal(registry.exportTarget("phone", snapshot.id), null);
    registry.close();
  });

  test("final save clears its snapshot atomically and late snapshots cannot replace it", async () => {
    const path = join(await privateDir(), "tasks.sqlite");
    const registry = SqliteTaskRegistry.open(path);
    registry.checkpointTranscript("phone", snapshot);
    const final = { ...snapshot, text: "Final" };
    registry.saveTranscript("phone", final);
    registry.checkpointTranscript("phone", snapshot);
    const db = new DatabaseSync(path);
    assert.equal(db.prepare("SELECT count(*) AS n FROM transcript_checkpoints").get()?.n, 0);
    db.close();
    registry.recoverTranscripts();
    assert.deepEqual(registry.transcript("phone", snapshot.id), final);
    const failed = { ...snapshot, id: "failed", status: "incomplete" as const };
    registry.checkpointTranscript("phone", failed);
    assert.throws(() => registry.saveTranscript("phone", failed, { name: "brain", key: "test" }));
    registry.saveTranscript("phone", failed);
    registry.recoverTranscripts();
    assert.deepEqual(registry.transcript("phone", failed.id), failed);
    assert.equal(registry.transcripts("phone")[0]?.status, "incomplete");
    assert.equal(registry.nextExport(), null);
    registry.close();
  });

  test("deletion and expiration discard hidden calls only within their scope", async () => {
    const registry = SqliteTaskRegistry.open(join(await privateDir(), "tasks.sqlite"));
    registry.checkpointTranscript("phone", { ...snapshot, startedAt: "2026-10-25T10:00:00.001Z" });
    registry.checkpointTranscript("phone", { ...snapshot, id: "expired" });
    registry.checkpointTranscript("other", {
      ...snapshot,
      id: "active",
      startedAt: "2026-10-25T10:00:00.001Z",
    });
    registry.deleteTranscript("phone", snapshot.id);
    registry.deleteTranscript("phone", "active");
    registry.purgeTranscripts(snapshot.startedAt);
    registry.recoverTranscripts();
    assert.deepEqual(registry.transcripts("phone"), []);
    assert.equal(registry.transcript("other", "active")?.status, "incomplete");
    registry.close();
  });

  test("a failed recovery leaves all snapshots available for retry", async () => {
    const path = join(await privateDir(), "tasks.sqlite");
    const registry = SqliteTaskRegistry.open(path);
    registry.checkpointTranscript("phone", snapshot);
    registry.checkpointTranscript("phone", { ...snapshot, id: "second" });
    const db = new DatabaseSync(path);
    db.exec(`CREATE TRIGGER reject_second BEFORE INSERT ON assistant_transcripts
      WHEN NEW.id = 'second' BEGIN SELECT RAISE(ABORT, 'recovery interrupted'); END`);
    assert.throws(() => registry.recoverTranscripts(), /recovery interrupted/);
    assert.deepEqual(registry.transcripts("phone"), []);
    db.exec("DROP TRIGGER reject_second");
    db.close();
    registry.recoverTranscripts();
    assert.equal(registry.transcripts("phone").length, 2);
    registry.close();
  });

  test("version 8 history migrates without status or changes to pending exports", async () => {
    const path = join(await privateDir(), "tasks.sqlite");
    const first = SqliteTaskRegistry.open(path);
    const old = { id: "legacy", startedAt: snapshot.startedAt, text: "Bonjour", truncated: false };
    const target = { name: "brain", key: "test" };
    first.saveTranscript("phone", old, target);
    first.close();
    const db = new DatabaseSync(path);
    db.exec(`DROP TRIGGER clear_transcript_checkpoint;
      DROP TABLE transcript_checkpoints;
      ALTER TABLE assistant_transcripts DROP COLUMN incomplete;
      PRAGMA user_version=8`);
    db.close();
    const registry = SqliteTaskRegistry.open(path);
    registry.checkpointTranscript("phone", snapshot);
    registry.recoverTranscripts();
    assert.deepEqual(registry.transcript("phone", old.id), old);
    assert.deepEqual(registry.exportTarget("phone", old.id), target);
    assert.equal(registry.nextExport()?.id, old.id);
    registry.close();
  });
});

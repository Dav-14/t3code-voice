import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { FileTranscriptArchive } from "../../../../src/adapters/transcript-archive/fileTranscriptArchive.ts";

const reply = {
  id: "Demo_123-Ab",
  startedAt: "2026-12-25T09:30:45.123Z",
  truncated: true,
  text: "C’est prêt.\n\nLa suite…",
};

function fixture(t: TestContext) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "t3voice-archive-")));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return { dir, archive: new FileTranscriptArchive(dir), file: join(dir, `${reply.id}.json`) };
}

test("a private export binds the session id to the exact assistant reply and UTF-8 revision", async (t) => {
  const { dir, file, archive } = fixture(t);
  const extended = { ...reply, deviceId: "not for export" };
  assert.equal(await archive.save(extended, () => true), "saved");
  const original = readFileSync(file, "utf8");
  assert.deepEqual(JSON.parse(original), {
    ...reply,
    revision: createHash("sha256").update(reply.text).digest("hex"),
  });
  assert.equal(statSync(file).mode & 0o777, 0o600);
  const inode = statSync(file).ino;
  assert.equal(await new FileTranscriptArchive(dir).save(reply, () => true), "saved");
  assert.equal(statSync(file).ino, inode);
  assert.equal(await archive.save({ ...reply, text: "Different" }, () => true), "conflict");
  assert.equal(await archive.save({ ...reply, truncated: false }, () => true), "conflict");
  assert.equal(readFileSync(file, "utf8"), original);
  assert.deepEqual(readdirSync(dir), [`${reply.id}.json`]);
});

test("rejects a non-private directory, a symlink, a relative path or a malformed session id", async (t) => {
  const { dir, archive } = fixture(t);
  const second = fixture(t);
  symlinkSync(dir, second.file);
  await assert.rejects(() => new FileTranscriptArchive(second.file).save(reply, () => true));
  await assert.rejects(() => new FileTranscriptArchive(".").save(reply, () => true));
  await assert.rejects(() => archive.save({ ...reply, id: "../invalid" }, () => true));
  chmodSync(dir, 0o750);
  await assert.rejects(() => archive.save(reply, () => true));
  assert.deepEqual(readdirSync(dir), []);
});

test("refuses a symlink or an exposed existing record", async (t) => {
  const { dir, archive, file } = fixture(t);
  const target = join(dir, "target");
  writeFileSync(target, "private");
  symlinkSync(target, file);
  await assert.rejects(() => archive.save(reply, () => true));
  assert.equal(readFileSync(target, "utf8"), "private");
  rmSync(file);
  await archive.save(reply, () => true);
  chmodSync(file, 0o644);
  await assert.rejects(() => archive.save(reply, () => true));
  assert.equal(readdirSync(dir).length, 2);
});

test("a session deleted or expired during the write leaves no archive", async (t) => {
  const { dir, archive } = fixture(t);
  assert.equal(await archive.save(reply, () => false), "gone");
  assert.deepEqual(readdirSync(dir), []);
});

test("simultaneous deliveries of one session publish a single record", async (t) => {
  const { dir, archive } = fixture(t);
  assert.deepEqual(
    await Promise.all([archive.save(reply, () => true), archive.save(reply, () => true)]),
    ["saved", "saved"],
  );
  assert.deepEqual(readdirSync(dir), [`${reply.id}.json`]);
});

test("rejects a Git checkout or nested worktree before creating any transcript", async (t) => {
  const { dir, archive } = fixture(t);
  mkdirSync(join(dir, ".git"));
  await assert.rejects(archive.save(reply, () => true));
  assert.deepEqual(readdirSync(dir), [".git"]);

  const parent = fixture(t).dir;
  writeFileSync(join(parent, ".git"), "gitdir: ../other");
  const nested = join(parent, "private", "archive");
  mkdirSync(nested, { recursive: true, mode: 0o700 });
  await assert.rejects(new FileTranscriptArchive(nested).save(reply, () => true));
  assert.deepEqual(readdirSync(nested), []);
});

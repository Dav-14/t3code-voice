import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { repositoryMap } from "../../deploy/repositories.mjs";

function fixture(t) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "voice-setup-")));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const root = join(base, "repo");
  const inbox = join(base, "inbox");
  for (const folder of [
    inbox,
    join(root, ".git"),
    join(root, "skills"),
    join(root, "global"),
    join(root, "conversations/raw"),
  ]) {
    mkdirSync(folder, { recursive: true, mode: 0o700 });
  }
  writeFileSync(join(root, "global/INSTRUCTIONS.md"), "");
  function stub({ privateRepo = true, name = "sample/repo", dirty = false } = {}) {
    return (program, args) => {
      if (program === "gh") {
        assert.equal(args[3], "repos/sample/repo");
        return JSON.stringify({ full_name: name, private: privateRepo });
      }
      assert.equal(program, "git");
      assert.equal(args[1], root);
      return {
        "rev-parse": root,
        remote: "git@github.com:sample/repo.git",
        "ls-files": "skills/example/SKILL.md",
        status: dirty ? " M skills/example/SKILL.md" : "",
      }[args[2]];
    };
  }
  return { root, inbox, stub };
}
test("setup identifies the GitHub origin and keeps Brain text outside its checkout", (t) => {
  const { root, inbox, stub } = fixture(t);
  assert.deepEqual(repositoryMap(["skills", root], stub()), {
    "sample/repo": join(root, "skills"),
  });
  assert.deepEqual(repositoryMap(["brain", root, inbox], stub()), { "sample/repo": inbox });
  assert.deepEqual(repositoryMap(["routes", root, inbox], stub()), {
    "sample/repo": { root, spool: inbox },
  });
  assert.throws(() => repositoryMap(["brain", root, join(root, "skills")], stub()));
});
test("setup rejects public Brain, renamed repositories and modified skills", (t) => {
  const { root, inbox, stub } = fixture(t);
  assert.throws(() => repositoryMap(["brain", root, inbox], stub({ privateRepo: false })));
  assert.throws(() => repositoryMap(["skills", root], stub({ name: "other/repo" })));
  assert.throws(() => repositoryMap(["skills", root], stub({ dirty: true })));
});

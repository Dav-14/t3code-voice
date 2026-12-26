import assert from "node:assert/strict";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { prepareWorkspace } from "../../../../src/adapters/codex-live/appServer.ts";

test("only the chosen session gets a private copy of skill instructions", (t) => {
  const source = mkdtempSync(join(tmpdir(), "voice-source-"));
  const none = prepareWorkspace();
  t.after(() => rmSync(source, { recursive: true, force: true }));
  t.after(() => rmSync(none, { recursive: true, force: true }));
  assert.deepEqual(readdirSync(none), []);
  writeFileSync(join(source, "AGENTS.md"), "project");
  assert.throws(() => prepareWorkspace(source), /skills unavailable/);
  const target = join(source, "example");
  mkdirSync(target);
  writeFileSync(join(target, "SKILL.md"), "sample");
  writeFileSync(join(target, "script.sh"), "ignored");
  symlinkSync(target, join(source, "alias"));
  mkdirSync(join(source, "other"));
  symlinkSync(join(target, "SKILL.md"), join(source, "other", "SKILL.md"));
  const cwd = prepareWorkspace(source);
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const skills = join(cwd, ".agents", "skills");
  assert.deepEqual(readdirSync(cwd), [".agents"]);
  assert.deepEqual(readdirSync(skills), ["example"]);
  assert.deepEqual(readdirSync(join(skills, "example")), ["SKILL.md"]);
  writeFileSync(join(target, "SKILL.md"), "changed");
  assert.equal(readFileSync(join(skills, "example", "SKILL.md"), "utf8"), "sample");
  assert.deepEqual(readdirSync(none), []);
});

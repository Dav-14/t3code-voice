import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { RepositoryCatalog } from "../../../../src/adapters/config/repositoryCatalog.ts";

test("the operator controls repository labels and absolute paths", async (t) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "t3voice-catalog-")));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const raw of [
    "",
    JSON.stringify({ "org/one": dir, "org/two": `${dir}/` }),
    JSON.stringify({ "org/one": dir, "org/ONE": `${dir}/other` }),
    "null",
    "[1]",
    "{",
    '{"org/repo":"../skills"}',
    '{"org/repo":42}',
    ...["org/..", "../skills", "url/org/repo", "org/repo/", "org/repo\n", "bad@example/repo"].map(
      (label) => JSON.stringify({ [label]: dir }),
    ),
  ]) {
    const catalog = new RepositoryCatalog(raw);
    assert.throws(() => catalog.names());
  }
  assert.deepEqual(new RepositoryCatalog(undefined).names(), []);
  const path = join(dir, "skills");
  mkdirSync(path);
  const catalog = new RepositoryCatalog(JSON.stringify({ "demo/skills": path }));
  assert.deepEqual(catalog.names(), ["demo/skills"]);
  assert.equal(await catalog.directory("demo/skills"), path);
  assert.equal(await catalog.directory("demo/other"), null);
  const rejected = new RepositoryCatalog(JSON.stringify({ "demo/brain": path }), async () => {
    throw new Error("not private");
  });
  assert.equal(await rejected.directory("demo/brain"), null);
  rmSync(path, { recursive: true });
  assert.equal(await catalog.directory("demo/skills"), null);
  symlinkSync(dir, path);
  assert.equal(await catalog.directory("demo/skills"), null);
  assert.deepEqual(readdirSync(dir), ["skills"]);
});

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { fileURLToPath } from "node:url";

const script = fileURLToPath(new URL("../../image/version.sh", import.meta.url));
test("only stable server tags produce a release version", () => {
  for (const tag of ["voice-v0.0.0", "voice-v0.1.0", "voice-v12.30.101"]) {
    const result = spawnSync("bash", [script, tag], { encoding: "utf8" });
    assert.equal(result.status, 0);
    assert.equal(result.stdout.trim(), tag.slice(7));
  }
  for (const tag of [
    "",
    "v1.2.3",
    "ios-v1.2.3",
    "voice-v1.2",
    "voice-v01.2.3",
    "voice-v1.02.3",
    "voice-v1.2.03",
    "voice-v1.2.3-rc.1",
    "voice-v1.2.3+build",
    "voice-v1x2x3",
    "voice-v1.2.3.4",
    "voice-v1.2.3\n",
    `voice-v1.2.${"9".repeat(120)}`,
  ]) {
    const result = spawnSync("bash", [script, tag], { encoding: "utf8" });
    assert.equal(result.status, 1, tag);
    assert.equal(result.stdout, "");
  }
});

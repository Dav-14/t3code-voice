// This adds an unreviewed development overlay, never a release receipt.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const tree = "06114a5e06bafd9ef49622471a593838aec59963";
const root = process.argv[2];
if (!root) throw new Error("Usage: node desktop/apply.mjs <prepared T3 source root>");
const git = (args, input) => execFileSync("git", args, { cwd: resolve(root), input, encoding: "utf8" });
if (git(["write-tree"]).trim() !== tree || git(["diff", "--name-only"]).trim()) {
  throw new Error("Expected the clean Dav-14/agents workspace preview tree " + tree);
}

const read = (file) => readFileSync(new URL(file, import.meta.url), "utf8").replaceAll("\r\n", "\n");
let patch = read("wiring.patch");
for (const path of [
  "apps/desktop/src/ipc/methods/voiceClient.ts",
  "apps/desktop/src/ipc/methods/voiceIpc.ts",
  "apps/desktop/src/ipc/methods/voiceIpc.test.ts",
  "apps/web/src/components/chat/VoicePanel.tsx",
  "apps/web/src/components/chat/voiceCall.ts",
]) {
  const lines = read(path.split("/").at(-1)).trimEnd().split("\n");
  patch += `diff --git a/${path} b/${path}\nnew file mode 100644\n--- /dev/null\n+++ b/${path}\n@@ -0,0 +1,${lines.length} @@\n`;
  patch += lines.map((line) => "+" + line + "\n").join("");
}
git(["apply", "--check", "-"], patch);
git(["apply", "-"], patch);
console.log("Applied T3 Voice for development. The reviewed preview receipt does not cover this build.");

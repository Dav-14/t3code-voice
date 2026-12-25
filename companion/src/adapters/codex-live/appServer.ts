// The real Codex app-server: `codex app-server` spawned as a child process, spoken to in
// JSON-RPC over stdio. It uses the Codex login of the user the companion runs as (a ChatGPT
// login draws voice from the plan's quota, not from an API key).

import { spawn } from "node:child_process";
import {
  copyFileSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { type CodexRpc, CodexRpcError, type WireJson } from "./codexRpc.ts";

// Keep the project, Git metadata and executable helpers out of Codex's session.
// Copy only bounded skill documents from the operator's reviewed, read-only snapshot.
export function prepareWorkspace(source?: string): string {
  const cwd = mkdtempSync(join(tmpdir(), "t3voice-codex-"));
  if (source === undefined) return cwd;
  try {
    if (realpathSync(source) !== source) throw new Error();
    let remaining = 2 * 1024 * 1024;
    let count = 0;
    for (const entry of readdirSync(source, { withFileTypes: true })) {
      if (!entry.isDirectory() || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(entry.name)) continue;
      const file = join(source, entry.name, "SKILL.md");
      const info = lstatSync(file, { throwIfNoEntry: false });
      if (!info?.isFile() || !info.size) continue;
      remaining -= info.size;
      count++;
      if (remaining < 0 || count > 128) throw new Error();
      const directory = join(cwd, ".agents", "skills", entry.name);
      mkdirSync(directory, { recursive: true, mode: 0o700 });
      copyFileSync(file, join(directory, "SKILL.md"));
    }
    if (!count) throw new Error();
    return cwd;
  } catch {
    rmSync(cwd, { recursive: true, force: true });
    throw new Error("Selected skills unavailable.");
  }
}

export function startCodexAppServer(skillsDirectory?: string): CodexRpc {
  const cwd = prepareWorkspace(skillsDirectory);
  const child = spawn("codex", ["app-server"], { cwd, stdio: ["pipe", "pipe", "ignore"] });
  let nextId = 1;
  let exited = false;
  /** Why the process stopped, for the pending requests. */
  let exitReason = "the codex app-server exited";
  const pending = new Map<number, { resolve: (v: WireJson) => void; reject: (e: Error) => void }>();
  const notificationListeners: Array<(method: string, params: WireJson) => void> = [];
  const requestListeners: Array<
    (method: string, params: WireJson, reply: (result: WireJson) => void) => void
  > = [];
  const exitListeners: Array<() => void> = [];

  const send = (message: WireJson) => {
    if (!exited) child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
  };

  const onExit = () => {
    if (exited) return;
    exited = true;
    rmSync(cwd, { recursive: true, force: true });
    for (const { reject } of pending.values()) reject(new Error(exitReason));
    pending.clear();
    for (const listener of exitListeners) listener();
  };
  child.on("exit", onExit);
  child.on("error", (error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") exitReason = "the codex binary is not installed";
    onExit();
  });
  // A write after Codex exited fails here instead of crashing the companion.
  child.stdin.on("error", () => {});

  createInterface({ input: child.stdout }).on("line", (line) => {
    let message: WireJson;
    try {
      message = JSON.parse(line);
    } catch {
      return;
    }
    if (message.id !== undefined && typeof message.method === "string") {
      const reply = (result: WireJson) => send({ id: message.id, result });
      for (const listener of requestListeners) listener(message.method, message.params, reply);
      return;
    }
    if (message.id !== undefined) {
      const call = pending.get(message.id);
      pending.delete(message.id);
      if (message.error) call?.reject(new CodexRpcError(message.error.code));
      else call?.resolve(message.result);
      return;
    }
    if (typeof message.method === "string") {
      for (const listener of notificationListeners) listener(message.method, message.params);
    }
  });

  return {
    request(method, params) {
      if (exited) return Promise.reject(new Error(exitReason));
      const id = nextId++;
      send({ id, method, params });
      return new Promise((resolve, reject) => pending.set(id, { resolve, reject }));
    },
    notify: (method, params) => send(params === undefined ? { method } : { method, params }),
    onNotification: (listener) => notificationListeners.push(listener),
    onRequest: (listener) => requestListeners.push(listener),
    onExit: (listener) => exitListeners.push(listener),
    close: () => child.kill(),
  };
}

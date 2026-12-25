#!/usr/bin/env node
// Run on the operator's host. The companion needs neither Git nor GitHub credentials.
import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

function run(program, args) {
  return execFileSync(program, args, {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 20000,
    env: { ...process.env, GH_PROMPT_DISABLED: "1", GIT_TERMINAL_PROMPT: "0" },
  }).trim();
}

export function repositoryMap([role, checkout, inbox, ...extra], execute = run) {
  if (
    !checkout ||
    extra.length ||
    !["brain", "skills", "routes"].includes(role) ||
    (role !== "skills") !== Boolean(inbox)
  )
    throw new Error();
  const root = realpathSync(checkout);
  const git = (...args) => execute("git", ["-C", root, ...args]);
  if (git("rev-parse", "--show-toplevel") !== root) throw new Error();
  const match =
    /^(?:https:\/\/github\.com\/|git@github\.com:)([a-zA-Z0-9][a-zA-Z0-9-]*\/[a-zA-Z0-9_.-]+?)(?:\.git)?$/.exec(
      git("remote", "get-url", "origin"),
    );
  if (!match || ["..", "."].includes(match[1].split("/")[1])) throw new Error();
  const repo = JSON.parse(
    execute("gh", [
      "api",
      "--hostname",
      "github.com",
      `repos/${match[1]}`,
      "--jq",
      "{full_name,private}",
    ]),
  );
  if (repo.full_name.toLowerCase() !== match[1].toLowerCase()) throw new Error();
  if (role === "skills") {
    const path = join(root, "skills");
    if (
      realpathSync(path) !== path ||
      !lstatSync(path).isDirectory() ||
      !git("ls-files", "--", "skills/*/SKILL.md") ||
      git("status", "--porcelain", "--", "skills")
    )
      throw new Error();
    return { [repo.full_name]: path };
  }
  if (
    repo.private !== true ||
    !existsSync(join(root, "global/INSTRUCTIONS.md")) ||
    !lstatSync(join(root, "conversations/raw")).isDirectory()
  )
    throw new Error();
  const path = realpathSync(inbox);
  const info = lstatSync(path);
  if (
    resolve(inbox) !== path ||
    !info.isDirectory() ||
    (info.mode & 0o777) !== 0o700 ||
    info.uid !== process.geteuid()
  )
    throw new Error();
  for (let parent = path; ; parent = dirname(parent)) {
    if (existsSync(join(parent, ".git"))) throw new Error();
    if (parent === dirname(parent)) break;
  }
  return { [repo.full_name]: role === "routes" ? { root, spool: path } : path };
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    console.log(JSON.stringify(repositoryMap(process.argv.slice(2))));
  } catch {
    console.error(
      "Expected skills CHECKOUT or brain|routes CHECKOUT PRIVATE_INBOX. Check the GitHub origin, gh login, checkout layout and file permissions.",
    );
    process.exitCode = 1;
  }
}

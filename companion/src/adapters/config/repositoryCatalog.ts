import { lstat, realpath } from "node:fs/promises";
import { isAbsolute, resolve } from "node:path";
import { isRepositoryName } from "../../core/deviceRepositories.ts";
import type { DirectoryCatalog } from "../../ports/repositories.ts";

function parse(raw: string | undefined) {
  const entries = new Map<string, string>();
  if (raw === undefined) return entries;
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  for (const [name, path] of Object.entries(value)) {
    if (
      !isRepositoryName(name) ||
      typeof path !== "string" ||
      !isAbsolute(path) ||
      /\p{Cc}/u.test(path) ||
      resolve(path) === "/"
    )
      return null;
    if (
      [...entries.values()].includes(resolve(path)) ||
      [...entries.keys()].some((current) => current.toLowerCase() === name.toLowerCase())
    )
      return null;
    entries.set(name, resolve(path));
  }
  return entries;
}

/** Never accept a path from the client. A bad catalogue must not silently enable defaults. */
export class RepositoryCatalog implements DirectoryCatalog {
  private readonly entries: Map<string, string> | null;
  private readonly check?: (path: string) => Promise<unknown>;
  constructor(raw: string | undefined, check?: (path: string) => Promise<unknown>) {
    this.check = check;
    this.entries = parse(raw);
  }

  names() {
    if (!this.entries) throw new Error("Invalid server repository catalogue.");
    return [...this.entries.keys()].sort();
  }

  configuredPath(name: string) {
    return this.entries?.get(name) ?? null;
  }

  async directory(name: string) {
    const path = this.entries?.get(name);
    if (!path) return null;
    try {
      if (!(await lstat(path)).isDirectory() || (await realpath(path)) !== path) return null;
      await this.check?.(path);
      return path;
    } catch {
      return null;
    }
  }
}

export function sidecarPolicy(raw?: string): ReadonlyMap<string, string> | undefined {
  if (raw === undefined) return undefined;
  const value: unknown = JSON.parse(raw);
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("Invalid sidecar policy.");
  const policy = new Map<string, string>();
  for (const [id, brain] of Object.entries(value)) {
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(id) || (brain !== "" && !isRepositoryName(brain)))
      throw new Error("Invalid sidecar policy.");
    policy.set(id, brain);
  }
  return policy;
}

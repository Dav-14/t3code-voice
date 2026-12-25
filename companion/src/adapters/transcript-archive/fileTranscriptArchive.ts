import { randomUUID } from "node:crypto";
import { linkSync } from "node:fs";
import { lstat, open, readFile, realpath, unlink } from "node:fs/promises";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { sha256 } from "../../core/secrets.ts";
import type { AssistantTranscript } from "../../ports/taskRegistry.ts";
import type { TranscriptArchive } from "../../ports/transcriptArchive.ts";

async function requireOutsideCheckout(directory: string) {
  let folder = resolve(directory);
  for (;;) {
    // A linked worktree uses a file instead of a directory. Only absence is safe.
    const marker = await lstat(join(folder, ".git")).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return null;
      throw error;
    });
    if (marker) throw new Error("The transcript archive must be outside Git.");
    const parent = dirname(folder);
    if (parent === folder) return;
    folder = parent;
  }
}

/** Publish one bounded record on a local volume. A separate reader handles long-term indexing. */
export class FileTranscriptArchive implements TranscriptArchive {
  private readonly directory: string;

  constructor(directory: string) {
    this.directory = directory;
  }

  static async checkDirectory(dir: string) {
    const info = await lstat(dir);
    if (
      !isAbsolute(dir) ||
      (await realpath(dir)) !== resolve(dir) ||
      !info.isDirectory() ||
      (info.mode & 0o777) !== 0o700 ||
      info.uid !== process.geteuid?.()
    ) {
      throw new Error("The transcript archive must be a private directory.");
    }
    await requireOutsideCheckout(dir);
    return info;
  }

  async save(
    { id, startedAt, truncated, text }: AssistantTranscript,
    stillPresent: () => boolean | Promise<boolean>,
  ): Promise<"saved" | "conflict" | "gone"> {
    const dir = this.directory;
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(id)) throw new Error("Invalid transcript id.");
    const info = await FileTranscriptArchive.checkDirectory(dir);
    const contents = Buffer.from(
      `${JSON.stringify({ id, startedAt, truncated, text, revision: sha256(text) })}\n`,
    );
    const file = join(dir, `${id}.json`);
    const temporary = join(dir, `.${randomUUID()}.tmp`);
    const fd = await open(temporary, "wx", 0o600);
    try {
      try {
        await fd.writeFile(contents);
        await fd.sync();
      } finally {
        await fd.close();
      }
      // Recheck delivery consent and retention after the write, just before publication.
      // The hard link never replaces an existing archive.
      if (!(await stillPresent())) return "gone";
      try {
        linkSync(temporary, file);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        const existing = await lstat(file);
        if (!existing.isFile() || (existing.mode & 0o777) !== 0o600 || existing.uid !== info.uid) {
          throw new Error("The archive entry must be a private file.");
        }
        if (existing.size !== contents.length || !(await readFile(file)).equals(contents))
          return "conflict";
      }
      return "saved";
    } finally {
      await unlink(temporary);
    }
  }
}

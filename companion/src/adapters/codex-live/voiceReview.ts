import { link, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { isAbsolute, join, relative, sep } from "node:path";

export type VoiceReview = (thread: { id: string; path: string; cwd: string }) => Promise<void>;

/** Publish only the native identity and location. The worker verifies the rollout itself. */
export function voiceReviewQueue(directory: string, home: string): VoiceReview {
  if (!isAbsolute(directory) || !isAbsolute(home))
    throw new Error("Invalid voice review configuration.");
  return async ({ id, path, cwd }) => {
    const file = relative(join(home, "sessions"), path);
    if (
      !/^[a-f0-9-]{36}$/.test(id) ||
      !isAbsolute(cwd) ||
      !isAbsolute(path) ||
      file.startsWith(`..${sep}`) ||
      !file.endsWith(`-${id}.jsonl`) ||
      (await realpath(path)) !== path
    ) {
      throw new Error("Invalid voice review source.");
    }
    await mkdir(directory, { recursive: true, mode: 0o700 });
    if ((await realpath(directory)) !== directory) throw new Error("Invalid review directory.");
    const destination = join(directory, `${id}.json`);
    const temporary = await mkdtemp(join(directory, ".publish-"));
    const data = JSON.stringify({ id, file, cwd });
    try {
      const source = join(temporary, "record");
      await writeFile(source, data, { mode: 0o600, flag: "wx" });
      try {
        await link(source, destination);
      } catch (error) {
        if (
          (error as NodeJS.ErrnoException).code !== "EEXIST" ||
          (await readFile(destination, "utf8")) !== data
        )
          throw error;
      }
    } finally {
      await rm(temporary, { recursive: true, force: true });
    }
  };
}

import { createHash, randomUUID } from "node:crypto";
import { readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Clock } from "../../ports/clock.ts";
import type { VoiceSessionRequest } from "../../ports/voiceEngine.ts";

export interface Binding {
  thread: string;
  codex: string;
}

export const validCodexId = (id: unknown): id is string =>
  typeof id === "string" && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(id);

// One short lease per pairing on the private config volume. Only an interrupted
// call can leave a lease. Neither a transcript nor a phone can select a thread.
export function voiceLease(
  directory: string,
  clock: Clock,
  access: boolean,
  identity: NonNullable<VoiceSessionRequest["continuity"]>,
) {
  const key = createHash("sha256").update(identity.deviceId).digest("hex");
  const path = join(directory, `voice-resume-${key}.json`);
  let cancel: (() => void) | undefined;
  function save(binding: Binding) {
    const temp = `${path}.${randomUUID()}`;
    try {
      writeFileSync(
        temp,
        JSON.stringify({ ...binding, session: identity.sessionId, access, at: clock.now() }),
        { flag: "wx", mode: 0o600 },
      );
      renameSync(temp, path);
    } finally {
      rmSync(temp, { force: true });
    }
    cancel = clock.schedule(30000, () => {
      try {
        save(binding);
      } catch {
        /* An expired lease disables recovery only. */
      }
    });
  }
  return {
    claim(): Binding | undefined {
      if (!identity.recoverFrom) {
        rmSync(path, { force: true });
        return;
      }
      const value = JSON.parse(readFileSync(path, "utf8"));
      const age = clock.now() - value.at;
      if (
        value.session !== identity.recoverFrom ||
        value.access !== access ||
        !Number.isFinite(age) ||
        age < 0 ||
        age > 150000 ||
        typeof value.thread !== "string" ||
        !value.thread ||
        !validCodexId(value.codex)
      )
        throw new Error("Voice recovery unavailable.");
      rmSync(path);
      return { thread: value.thread, codex: value.codex };
    },
    save,
    end(interrupted: boolean) {
      cancel?.();
      if (!interrupted && cancel) {
        try {
          rmSync(path, { force: true });
        } catch {
          /* Expires without renewal. */
        }
      }
    },
  };
}

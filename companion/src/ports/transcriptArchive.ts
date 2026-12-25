import type { AssistantTranscript } from "./taskRegistry.ts";

/** An independent copy that the device selected for long-term storage. */
export interface TranscriptArchive {
  /** An identical replay succeeds. Never replace a different record with the same id. */
  save(
    transcript: AssistantTranscript,
    stillPresent: () => boolean | Promise<boolean>,
  ): Promise<"saved" | "conflict" | "gone">;
}

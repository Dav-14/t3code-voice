// The main process owns the session ID and serializes authenticated requests, including rotation.
export function createSession(companion) {
  let call;

  return {
    active: () => Boolean(call),

    async play() {
      const current = call;
      if (!current?.id || current.closing) return;
      const result = current.operations.then(() => companion.play(current.id));
      current.operations = result.catch(() => {});
      await result;
    },

    async open(sdp, timeZone) {
      if (call) throw new Error("Une conversation est déjà en cours.");
      const current = {
        opening: companion.open(sdp, timeZone),
        operations: Promise.resolve(),
      };
      call = current;
      try {
        const answer = await current.opening;
        if (current.closing) return null;
        current.id = answer.id;
        return answer.sdp;
      } catch (error) {
        if (call === current && !current.closing) call = undefined;
        throw error;
      }
    },

    async mute(muted) {
      if (typeof muted !== "boolean")
        throw new Error("État du microphone invalide.");
      const current = call;
      if (!current?.id || current.closing) return false;
      const result = current.operations.then(() =>
        companion.mute(current.id, muted),
      );
      current.operations = result.catch(() => {});
      return result;
    },

    end(snapshot) {
      const current = call;
      if (!current) return Promise.resolve();
      current.closing ??= (async () => {
        // Keep the request alive so a late 201 can still be cleaned up on the companion.
        const answer = await current.opening.catch(() => null);
        await current.operations;
        if (!answer) return;
        // The renderer cannot select the destination or opt a call into recovery.
        const recover =
          answer.transcriptSync === true &&
          typeof snapshot === "string" &&
          snapshot.length > 0 &&
          snapshot.length <= 32768;
        try {
          await companion.close(answer.id);
        } finally {
          if (recover) void companion.recover(answer.id, snapshot);
        }
      })().finally(() => {
        if (call === current) call = undefined;
      });
      return current.closing;
    },
  };
}

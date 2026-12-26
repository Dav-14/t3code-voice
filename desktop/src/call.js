import { createTranscript } from "./transcript.js";

export function waitForIce(peer, signal) {
  if (peer.iceGatheringState === "complete") return Promise.resolve();
  return new Promise((resolve) => {
    const timeout = setTimeout(finish, 2500);
    function finish() {
      clearTimeout(timeout);
      peer.removeEventListener("icegatheringstatechange", changed);
      signal.removeEventListener("abort", finish);
      resolve();
    }
    function changed() {
      if (peer.iceGatheringState === "complete") finish();
    }
    peer.addEventListener("icegatheringstatechange", changed);
    signal.addEventListener("abort", finish, { once: true });
    if (signal.aborted) finish();
  });
}

export function createCall({
  voice,
  openMicrophone,
  createPeer,
  audio,
  update,
  showTranscript = () => {},
  showLevel = () => {},
  startupTimeout = 35_000,
}) {
  let active;
  let stopping;
  const microphoneError =
    "Microphone indisponible. Autorise T3 Voice dans les réglages système.";

  function stop(message) {
    if (stopping) return stopping;
    if (!active) return Promise.resolve();
    const current = active;
    active = undefined;
    current.abort.abort();
    clearTimeout(current.timeout);
    clearInterval(current.meter);
    showLevel();
    for (const track of current.stream?.getTracks() ?? []) track.stop();
    current.peer?.close();
    audio.srcObject = null;

    stopping = voice
      .end(current.snapshot)
      .then(
        () => update("idle", message),
        () =>
          update(
            "idle",
            "Microphone coupé. Le serveur vocal n’a pas confirmé la fin.",
          ),
      )
      .finally(() => {
        stopping = undefined;
      });
    update("stopping", message);
    return stopping;
  }

  return {
    async start() {
      if (active || stopping) return;
      const call = {
        abort: new AbortController(),
        live: false,
        muted: false,
        mutePending: false,
        transcript: createTranscript((text) => {
          call.snapshot = text;
        }),
      };
      active = call;
      const isCurrent = () => active === call;
      call.timeout = setTimeout(() => {
        if (isCurrent()) void stop("Le moteur vocal n’a pas répondu à temps.");
      }, startupTimeout);
      showTranscript("");
      update("connecting");

      try {
        if (!(await voice.microphone())) throw new Error(microphoneError);
        if (!isCurrent()) return;
        try {
          call.stream = await openMicrophone();
        } catch {
          throw new Error(microphoneError);
        }
        if (!isCurrent()) {
          for (const track of call.stream.getTracks()) track.stop();
          return;
        }
        const [track] = call.stream.getAudioTracks();
        if (!track) throw new Error(microphoneError);
        call.track = track;
        track.enabled = false;
        track.addEventListener("ended", () => {
          if (isCurrent()) void stop("Le microphone a été déconnecté.");
        });

        const peer = createPeer();
        call.peer = peer;
        peer.addTrack(track, call.stream);
        const channel = peer.createDataChannel("oai-events");
        channel.binaryType = "arraybuffer";
        channel.addEventListener("message", ({ data }) => {
          if (!isCurrent()) return;
          const text =
            data instanceof ArrayBuffer && data.byteLength <= 64 * 1024
              ? new TextDecoder().decode(data)
              : data;
          if (typeof text !== "string" || text.length > 64 * 1024) return;
          let event;
          try {
            event = JSON.parse(text);
          } catch {
            return;
          }
          if (event?.type === "session.started" && !call.live) {
            clearTimeout(call.timeout);
            call.live = true;
            track.enabled = true;
            update("live");
            let measuring = false;
            call.meter = setInterval(async () => {
              if (measuring) return;
              measuring = true;
              try {
                const stats = await peer.getStats();
                if (!isCurrent()) return;
                let local = 0;
                let remote = 0;
                for (const report of stats.values()) {
                  if (
                    report.kind !== "audio" ||
                    !Number.isFinite(report.audioLevel)
                  )
                    continue;
                  if (report.type === "media-source") local = report.audioLevel;
                  if (report.type === "inbound-rtp") remote = report.audioLevel;
                }
                showLevel(track.enabled ? local : 0, remote);
              } catch {
                if (isCurrent()) showLevel();
              } finally {
                measuring = false;
              }
            }, 120);
          }
          const words = call.transcript(event);
          if (words) showTranscript(words);
          if (event?.type === "session.closed")
            void stop("Conversation terminée.");
        });
        channel.addEventListener("close", () => {
          if (isCurrent()) void stop("Le canal vocal a été fermé.");
        });
        peer.addEventListener("connectionstatechange", () => {
          if (isCurrent() && peer.connectionState === "failed") {
            void stop("La connexion audio a été interrompue.");
          }
        });
        peer.addEventListener("track", ({ track: remoteTrack, streams }) => {
          if (!isCurrent()) return;
          audio.srcObject = streams[0] ?? new MediaStream([remoteTrack]);
          void audio.play().catch(() => {
            if (isCurrent())
              void stop("Impossible de lire la voix sur ce poste.");
          });
        });

        const offer = await peer.createOffer();
        if (!isCurrent()) return;
        await peer.setLocalDescription(offer);
        await waitForIce(peer, call.abort.signal);
        if (!isCurrent()) return;
        const answer = await voice.open(
          peer.localDescription.sdp,
          Intl.DateTimeFormat().resolvedOptions().timeZone,
        );
        if (isCurrent() && answer)
          await peer.setRemoteDescription({ type: "answer", sdp: answer });
      } catch (error) {
        if (isCurrent())
          await stop(
            error instanceof Error
              ? error.message
              : "Connexion audio impossible.",
          );
      }
    },

    async toggleMute() {
      const current = active;
      if (!current?.live || current.mutePending) return;
      const muted = !current.muted;
      current.mutePending = true;
      // Cut local capture immediately. Only re-enable it after the server acknowledges unmute.
      current.track.enabled = false;
      current.muted = muted;
      update(muted ? "muted" : "muting");
      try {
        const accepted = await voice.mute(muted);
        if (active !== current) return;
        if (!accepted) {
          await stop("La session vocale est terminée.");
          return;
        }
        current.track.enabled = !muted;
        current.mutePending = false;
        update(muted ? "muted" : "live");
      } catch {
        if (active === current)
          await stop(
            "Impossible de synchroniser le microphone avec le serveur.",
          );
      }
    },

    clearTranscript() {
      active?.transcript.clearDisplay();
      showTranscript("");
    },

    stop,
  };
}

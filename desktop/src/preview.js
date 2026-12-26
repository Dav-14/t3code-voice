import { waitForIce } from "./call.js";

// A silent audio graph drives playback without requesting an input device.
export function createPreview(voice, update) {
  let active;
  let closing;

  function stop(message = "") {
    if (closing) return closing;
    const current = active;
    if (!current) return Promise.resolve();
    active = undefined;
    current.abort.abort();
    clearTimeout(current.timeout);
    current.peer?.close();
    current.audio.srcObject = null;
    current.track?.stop();
    void current.context?.close().catch(() => {});
    closing = voice
      .previewEnd()
      .then(
        () => update(false, message),
        () => update(false, "L’aperçu a été coupé sur ce poste."),
      )
      .finally(() => {
        closing = undefined;
      });
    return closing;
  }

  async function start(name) {
    if (active || closing) return;
    const current = { abort: new AbortController(), audio: new Audio() };
    active = current;
    update(true, "Connexion de l’aperçu…");
    current.timeout = setTimeout(() => {
      if (active === current) void stop("L’aperçu n’a pas répondu.");
    }, 30_000);
    try {
      const context = new AudioContext();
      current.context = context;
      const destination = context.createMediaStreamDestination();
      const silence = context.createConstantSource();
      silence.offset.value = 0;
      silence.connect(destination);
      silence.start();
      [current.track] = destination.stream.getAudioTracks();
      await context.resume();
      if (active !== current) return;
      const peer = new RTCPeerConnection();
      current.peer = peer;
      peer.addTransceiver(current.track, {
        direction: "sendrecv",
        streams: [destination.stream],
      });
      peer.addEventListener("track", ({ track, streams }) => {
        if (active !== current) return;
        current.audio.srcObject = streams[0] ?? new MediaStream([track]);
        void current.audio.play().catch(() => {
          if (active === current) void stop("Impossible de lire l’aperçu.");
        });
      });
      let requestedPlayback = false;
      peer.addEventListener("connectionstatechange", async () => {
        if (active !== current) return;
        if (
          peer.connectionState === "failed" ||
          peer.connectionState === "closed"
        ) {
          void stop("La connexion de l’aperçu a été interrompue.");
          return;
        }
        if (peer.connectionState !== "connected" || requestedPlayback) return;
        requestedPlayback = true;
        try {
          await voice.previewPlay();
          if (active !== current) return;
          clearTimeout(current.timeout);
          update(true, "Écoute de la voix…");
          current.timeout = setTimeout(() => void stop(), 15_000);
        } catch (error) {
          if (active === current) void stop(error.message);
        }
      });
      await peer.setLocalDescription(await peer.createOffer());
      await waitForIce(peer, current.abort.signal);
      if (active !== current) return;
      const answer = await voice.previewOpen(peer.localDescription.sdp, name);
      if (active === current && answer)
        await peer.setRemoteDescription({ type: "answer", sdp: answer });
    } catch (error) {
      if (active === current) await stop(error.message);
    }
  }

  return { start, stop };
}

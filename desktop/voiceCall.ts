import type { DesktopBridge, EnvironmentId } from "@t3tools/contracts";

type Voice = NonNullable<DesktopBridge["voice"]>;
export type CallState = "connecting" | "listening" | "muted" | "ended" | "failed";

// One object per attempt. Stop is synchronous for the microphone, even if an IPC
// request or permission prompt is still pending.
export function createVoiceCall(
  environmentId: EnvironmentId,
  voice: Voice,
  microphone: (signal: AbortSignal) => Promise<MediaStream>,
  update: (state: CallState) => void,
) {
  const abort = new AbortController();
  let stream: MediaStream | undefined;
  let peer: RTCPeerConnection | undefined;
  let audio: HTMLAudioElement | undefined;
  let sessionId: string | undefined;
  let live = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const stopped = () => abort.signal.aborted;
  const closeRemote = (id: string) =>
    voice({ environmentId, action: "close", sessionId: id }).catch(() => undefined);

  function stop(reason: "ended" | "failed" = "ended") {
    if (stopped()) return;
    abort.abort();
    clearTimeout(timer);
    stream?.getTracks().forEach((track) => track.stop());
    peer?.close();
    if (audio) audio.srcObject = null;
    if (sessionId) void closeRemote(sessionId);
    update(reason);
  }

  async function start() {
    update("connecting");
    timer = setTimeout(() => stop("failed"), 45000);
    try {
      stream = await microphone(abort.signal);
      if (stopped()) {
        stream.getTracks().forEach((track) => track.stop());
        return;
      }
      const connection = new RTCPeerConnection();
      peer = connection;
      const track = stream.getAudioTracks()[0];
      if (!track) return stop("failed");
      track.enabled = false;
      track.onended = () => stop("failed");
      connection.addTrack(track, stream);
      connection.onconnectionstatechange = () => {
        if (["failed", "closed", "disconnected"].includes(connection.connectionState))
          stop("failed");
      };
      connection.ontrack = (event) => {
        if (stopped()) return;
        audio = new Audio();
        audio.srcObject = new MediaStream([event.track]);
        void audio.play().catch(() => stop("failed"));
      };
      const channel = connection.createDataChannel("oai-events");
      channel.onclose = () => stop("failed");
      channel.onerror = () => stop("failed");
      channel.onmessage = ({ data }) => {
        if (stopped() || typeof data !== "string") return;
        let type;
        try {
          type = JSON.parse(data)?.type;
        } catch {
          return;
        }
        if (type === "session.closed") stop();
        if (type === "session.started" && !live) {
          clearTimeout(timer);
          live = true;
          track.enabled = true;
          update("listening");
        }
      };
      await connection.setLocalDescription(await connection.createOffer());
      if (stopped()) return;
      const sdp = connection.localDescription?.sdp;
      if (!sdp) return stop("failed");
      const reply = await voice({ environmentId, action: "open", sdp });
      if (reply.state !== "opened") return stop("failed");
      if (stopped()) return void closeRemote(reply.sessionId);
      sessionId = reply.sessionId;
      await connection.setRemoteDescription({ type: "answer", sdp: reply.sdp });
    } catch {
      stop("failed");
    }
  }

  async function mute(muted: boolean) {
    const track = stream?.getAudioTracks()[0];
    if (!live || !track || !sessionId || stopped()) return;
    track.enabled = !muted;
    update(muted ? "muted" : "listening");
    const result = await voice({
      environmentId,
      action: muted ? "mute" : "unmute",
      sessionId,
    }).catch(() => null);
    if (result?.state !== "ready") stop("failed");
  }
  return { start, mute, stop };
}

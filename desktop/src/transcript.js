// Consume only audio transcript events. Engine mirrors are selected per speaker.
const speechTypes = new Map([
  ["input_transcript.added", ["Vous", "codex"]],
  ["output_transcript.added", ["Assistant", "codex"]],
  ["session.input_transcript.delta", ["Vous", "live"]],
  ["session.output_transcript.delta", ["Assistant", "live"]],
  ["conversation.item.input_audio_transcription.delta", ["Vous", "realtime"]],
  ["response.output_audio_transcript.delta", ["Assistant", "realtime"]],
]);
const boundaries = new Set([
  "session.output_transcript.done",
  "response.output_audio_transcript.done",
  "input_audio_buffer.speech_started",
]);

export function createTranscript(onSnapshot) {
  const streams = new Map();
  const recent = new Set();
  let lastSpeaker;
  let boundary = false;
  let text = "";
  let snapshot = "";

  const receive = (event) => {
    if (boundaries.has(event?.type)) boundary = true;
    const format = speechTypes.get(event?.type);
    if (!format) return;
    const [speaker, stream] = format;
    const delta = stream === "codex" ? event.item?.text : event.delta;
    if (
      typeof delta !== "string" ||
      !delta ||
      (streams.has(speaker) && streams.get(speaker) !== stream)
    )
      return;
    const id = (stream === "codex" && event.item?.id) || event.event_id;
    if (typeof id === "string" && id) {
      const key = `${speaker}/${id}`;
      if (recent.has(key)) return;
      recent.add(key);
      if (recent.size > 64) recent.delete(recent.values().next().value);
    }
    streams.set(speaker, stream);
    // Recovery uses the server's speaker boundaries, independent of display paragraphs.
    if (onSnapshot && snapshot !== undefined) {
      const prefix =
        lastSpeaker === speaker ? "" : `${snapshot ? "\n\n" : ""}${speaker} · `;
      const next = snapshot + prefix + delta;
      snapshot = next.length <= 32768 ? next : undefined;
      onSnapshot(snapshot);
    }
    if (boundary || lastSpeaker !== speaker || stream === "codex")
      text += `${text ? "\n\n" : ""}${speaker} · `;
    text = (text + delta).slice(-32_768);
    lastSpeaker = speaker;
    boundary = false;
    return text;
  };
  receive.clearDisplay = () => {
    text = "";
    boundary = true;
  };
  return receive;
}

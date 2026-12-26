import assert from "node:assert/strict";
import { test } from "node:test";
import { createTranscript } from "../src/transcript.js";

test("the live transcript accepts speech, skips mirrors and ignores other events", () => {
  const receive = createTranscript();
  assert.equal(
    receive({
      type: "input_transcript.added",
      item: { id: "1", text: "Salut" },
    }),
    "Vous · Salut",
  );
  assert.equal(
    receive({
      type: "input_transcript.added",
      item: { id: "1", text: "Salut" },
    }),
    undefined,
  );
  assert.equal(
    receive({
      type: "session.input_transcript.delta",
      delta: "Salut",
    }),
    undefined,
  );
  assert.equal(
    receive({
      type: "response.function_call_arguments.delta",
      delta: "private",
    }),
    undefined,
  );
  assert.equal(
    receive({
      type: "response.output_audio_transcript.delta",
      delta: "Bon",
    }),
    "Vous · Salut\n\nAssistant · Bon",
  );
  assert.equal(
    receive({
      type: "response.output_audio_transcript.delta",
      delta: "jour",
    }),
    "Vous · Salut\n\nAssistant · Bonjour",
  );
});

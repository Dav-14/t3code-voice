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

test("repair groups consecutive speech, deduplicates events and drops oversized copies", () => {
  let snapshot;
  const receive = createTranscript((value) => {
    snapshot = value;
  });
  for (const [id, text] of [
    ["a", "Bon"],
    ["a", "Bon"],
    ["b", "jour"],
  ])
    receive({ type: "input_transcript.added", item: { id, text } });
  receive.clearDisplay();
  assert.equal(
    receive({ type: "response.output_audio_transcript.delta", delta: "Salut" }),
    "Assistant · Salut",
  );
  assert.equal(snapshot, "Vous · Bonjour\n\nAssistant · Salut");
  receive({
    type: "response.output_audio_transcript.delta",
    delta: "x".repeat(32768),
  });
  receive({ type: "response.output_audio_transcript.delta", delta: "y" });
  assert.equal(snapshot, undefined);
});

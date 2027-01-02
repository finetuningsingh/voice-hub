// Provider contract tests. No microphone, network or credentials.
import assert from "node:assert/strict";
import test from "node:test";
import { MODEL, OpenAITranscription } from "../voice/openai-stt.cjs";
import { detectSpokenSendCommand, SPOKEN_SEND_COMMANDS, transcriptionKey } from "../voice/lib.mjs";

function sample(ms = 180, hz = 500) {
  const raw = Buffer.alloc(32 * ms);
  for (let i = 0; i < raw.length / 2; i++)
    raw.writeInt16LE(Math.round(18000 * Math.sin((2 * Math.PI * i * hz) / 16000)), 2 * i);
  return raw;
}
function setup(t) {
  const sent = [],
    text = [],
    errors = [];
  let ended = 0;
  const ws = { send: (s) => sent.push(JSON.parse(s)), close() {} };
  const stt = new OpenAITranscription({
    key: "test-only",
    onText: (words, final) => text.push([words, final]),
    onError: (msg) => errors.push(msg),
    onEnd: () => ended++,
    dial(url, headers) {
      assert.equal(url, "wss://api.openai.com/v1/realtime?intent=transcription");
      assert.equal(headers.Authorization, "Bearer test-only");
      return ws;
    },
  });
  t.after(() => stt.close());
  ws.onopen();
  const event = (data) => ws.onmessage({ data: JSON.stringify(data) });
  const emit = (kind, item_id, fields) =>
    event({ type: "conversation.item.input_audio_transcription." + kind, item_id, ...fields });
  return {
    stt,
    sent,
    text,
    errors,
    ws,
    event,
    ended: () => ended,
    ready: (model = MODEL) =>
      event({ type: "session.updated", session: { audio: { input: { transcription: { model } } } } }),
    ack: (item_id) => event({ type: "input_audio_buffer.committed", item_id }),
    preview: (id, delta) => emit("delta", id, { delta }),
    final: (id, transcript) => emit("completed", id, { transcript }),
  };
}

test("OpenAI is explicit, unknown providers and missing keys cannot send audio", () => {
  assert.equal(transcriptionKey("openai"), "OPENAI_API_KEY");
  assert.equal(transcriptionKey("gemini"), "GEMINI_API_KEY");
  assert.equal(transcriptionKey("deepgram"), "DEEPGRAM_API_KEY");
  assert.equal(transcriptionKey("unknown"), null);
  assert.throws(() => new OpenAITranscription({ key: "   " }), /OPENAI_API_KEY/);
});

test("idle PCM never leaves the host and stopping silence does not wait for a transcript", (t) => {
  const r = setup(t);
  const input = r.sent[0].session.audio.input;
  assert.deepEqual(input.format, { type: "audio/pcm", rate: 24000 });
  assert.equal(input.turn_detection, null);
  assert.equal(input.transcription.model, "gpt-live-transcribe");
  r.ready();
  r.stt.push(Buffer.alloc(32 * 6000));
  r.stt.finish();
  assert.equal(r.sent.length, 1);
  assert.deepEqual(r.text, []);
  assert.equal(r.ended(), 1);
});

test("manual finish before setup pads a short burst and waits for a final", (t) => {
  const r = setup(t);
  const raw = sample(80);
  r.stt.push(raw.subarray(0, 13));
  r.stt.push(raw.subarray(13));
  r.stt.finish();
  assert.equal(r.sent.length, 1);
  r.ready();
  assert.deepEqual(
    r.sent.map((x) => x.type),
    ["session.update", "input_audio_buffer.append", "input_audio_buffer.commit"],
  );
  assert.equal(Buffer.from(r.sent[1].audio, "base64").length, 4800);
  r.ack("1");
  r.preview("1", "send bingo");
  assert.equal(r.ended(), 0);
  assert.ok(r.text.every(([, final]) => !final));
  r.final("1", "send zebra");
  assert.deepEqual(r.text.at(-1), ["send zebra", true]);
  assert.equal(r.ended(), 1);
  assert.deepEqual(r.errors, []);
});

test("new speech prevents an older terminal cue from submitting a partial prompt", (t) => {
  const r = setup(t);
  r.ready();
  r.stt.push(sample());
  r.stt.push(Buffer.alloc(32000));
  r.ack("a");
  r.stt.push(sample(180, 600));
  r.final("a", "Review bingo");
  assert.ok(r.text.every(([, final]) => !final));
  r.stt.finish();
  r.ack("b");
  r.final("b", "results");
  assert.deepEqual(r.text.at(-1), ["Review bingo results", true]);
  assert.equal(r.ended(), 1);
});

test("out-of-order finals merge by commit order, late duplicates are ignored", (t) => {
  const r = setup(t);
  r.ready();
  for (const hz of [500, 600]) {
    r.stt.push(sample(180, hz));
    r.stt.push(Buffer.alloc(32000));
  }
  r.ack("a");
  r.ack("b");
  r.final("b", "zebra");
  r.preview("a", "review");
  r.final("b", "stale bingo");
  assert.ok(r.text.every(([, final]) => !final));
  r.final("a", "Check");
  r.final("a", "again");
  assert.deepEqual(
    r.text.filter(([, f]) => f),
    [["Check zebra", true]],
  );
  r.stt.finish();
  assert.equal(r.ended(), 1);
});

test("cancellation ignores late events and failure cannot elevate a preview to a final", (t) => {
  for (const mode of ["cancel", "disconnect", "quota", "wrong-model"]) {
    const r = setup(t);
    if (mode === "wrong-model") r.ready("other");
    else {
      r.ready();
      r.stt.push(sample());
      r.stt.finish();
      r.ack("a");
      r.preview("a", "review bingo");
      if (mode === "cancel") r.stt.close();
      if (mode === "disconnect") r.ws.onclose();
      if (mode === "quota")
        r.event({ type: "error", error: { code: "insufficient_quota", message: "test-only" } });
    }
    r.final("a", "Review bingo");
    assert.equal(r.ended(), 0);
    assert.ok(r.text.every(([, final]) => !final));
    assert.equal(r.errors.length, mode === "cancel" ? 0 : 1);
    assert.doesNotMatch(r.errors.join(" "), /test-only/);
  }
});

test("only authoritative terminal cues trigger spoken send, once", () => {
  for (const command of SPOKEN_SEND_COMMANDS) {
    const meta = { backend: "openai", isFinal: true, speechFinal: true };
    const words = "Check this. " + command + "!";
    assert.equal(detectSpokenSendCommand(words, meta), null);
    meta.authoritativeFinal = true;
    assert.equal(detectSpokenSendCommand(words, meta)?.prompt, "Check this.");
    meta.spokenSendAlreadyTriggered = true;
    assert.equal(detectSpokenSendCommand(words, meta), null);
  }
  for (const words of [
    "check the bingo results",
    "what Pi sent",
    "what Pi sends",
    "five percent",
    "in Python",
  ]) {
    assert.equal(detectSpokenSendCommand(words, { backend: "openai", authoritativeFinal: true }), null);
  }
});

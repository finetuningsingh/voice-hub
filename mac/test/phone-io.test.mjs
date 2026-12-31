import assert from "node:assert/strict";
import { test } from "node:test";
import { PhoneIO } from "../voice/phone-io.mjs";

const pcm = (bytes, last = false) => ({ op: "pcm", data: Buffer.alloc(bytes, 1).toString("base64"), last });
const cue = { op: "cue", file: "/x/reply-done.wav" };

function make(options) {
  const sent = [];
  return { sent, io: new PhoneIO({ send: (m) => sent.push(m), ...options }) };
}

test("a reply produced while the phone is away plays in order when it attaches", async () => {
  const { io, sent } = make();
  await io.playOutput(pcm(4800));
  const last = io.playOutput(pcm(100, true));
  assert.deepEqual(sent, []);
  io.receive({ op: "attach" });
  assert.deepEqual(sent.map((m) => [m.op, m.id]), [["attached", undefined], ["pcm", 1], ["pcm", 2], ["mic", undefined]]);
  io.receive({ op: "played", id: 2, epoch: "other" }); // from a session the phone has left
  assert.equal(io.queue.length, 2);
  io.receive({ op: "played", id: 2, epoch: io.epoch });
  await last;
  const done = io.playOutput(cue);
  assert.equal(sent.at(-1).name, "reply-done");
  io.receive({ op: "played", id: 3, epoch: io.epoch });
  await done;
});

test("reattaching sends only frames the phone does not have", () => {
  const { io, sent } = make();
  io.receive({ op: "attach" });
  for (let i = 0; i < 4; i++) void io.playOutput(pcm(4800));
  io.receive({ op: "detach" });
  sent.length = 0;
  io.receive({ op: "attach", epoch: io.epoch, have: 3, played: 1 });
  assert.deepEqual(sent.filter((m) => m.op === "pcm").map((m) => m.id), [4]);
  // Frame numbers from another engine mean nothing here.
  io.receive({ op: "detach" });
  sent.length = 0;
  io.receive({ op: "attach", epoch: "other", have: 3, played: 3 });
  assert.deepEqual(sent.filter((m) => m.op === "pcm").map((m) => m.id), [2, 3, 4]);
});

test("a long reply is sent as it is heard, and its next passage can be prepared early", async () => {
  const { io, sent } = make();
  io.receive({ op: "attach" });
  let near = false;
  for (let i = 0; i < 59; i++) void io.playOutput(pcm(4800));
  void io.playOutput(pcm(4800, true)).then(() => { near = true; });
  const ids = () => sent.filter((m) => m.op === "pcm").map((m) => m.id);
  assert.equal(ids().at(-1), 30);
  io.receive({ op: "played", id: 10, epoch: io.epoch });
  assert.deepEqual(ids(), Array.from({ length: 40 }, (_, i) => i + 1));
  await null;
  assert.equal(near, false);
  io.receive({ op: "played", id: 45, epoch: io.epoch });
  await null;
  assert.equal(near, true);
  // The cue at the end waits until it has really been heard.
  let heard = false;
  void io.playOutput(cue).then(() => { heard = true; });
  io.receive({ op: "played", id: 60, epoch: io.epoch });
  await null;
  assert.equal(heard, false);
});

test("stopping speech empties the queue and rejects what was waiting", async () => {
  const { io, sent } = make();
  io.receive({ op: "attach" });
  const last = io.playOutput(cue);
  io.stopSpeech();
  await assert.rejects(last, /Speech stopped/);
  assert.equal(sent.at(-1).op, "stop");
  sent.length = 0;
  io.receive({ op: "attach", epoch: io.epoch, have: 1, played: 0 });
  assert.equal(sent.some((m) => m.op === "pcm"), false);
  // Stopped on the Mac while the phone was away: its player still holds speech.
  io.receive({ op: "detach" });
  io.stopSpeech();
  sent.length = 0;
  io.receive({ op: "attach", epoch: io.epoch, have: 1, played: 0 });
  assert.deepEqual(sent.map((m) => m.op), ["attached", "stop", "mic"]);
});

test("a recording survives a short disconnect and ignores audio from an earlier one", async () => {
  const { io, sent } = make({ micGraceMs: 30 });
  io.receive({ op: "attach" });
  const first = io.startRecording();
  first.kill();
  const rec = io.startRecording();
  const heard = [];
  rec.stdout.on("data", (d) => heard.push(d.toString()));
  io.receive({ op: "mic", rec: first.id, data: Buffer.from("old").toString("base64") });
  io.receive({ op: "detach" });
  io.receive({ op: "attach", epoch: io.epoch });
  assert.deepEqual(sent.at(-1), { op: "mic", on: true, rec: rec.id, heard: 0 });
  io.receive({ op: "mic", rec: rec.id, data: Buffer.from("new").toString("base64") });
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(rec.killed, false);
  assert.deepEqual(heard, ["new"]);
  io.receive({ op: "detach" });
  io.receive({ op: "attach", epoch: io.epoch });
  assert.equal(sent.at(-1).heard, 1); // the phone sends again from here
  const failed = new Promise((r) => rec.on("error", r));
  io.receive({ op: "detach" });
  assert.match((await failed).message, /disconnected/);
});

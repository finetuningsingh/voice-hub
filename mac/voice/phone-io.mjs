// Replaces the engine's Mac microphone and speaker helpers with the iPhone.
//
// Everything the phone has not played yet stays queued here. A dropped
// connection, a server restart or a phone that is away only delays the audio:
// attach() sends whatever is still missing.
import { EventEmitter } from "node:events";
import net from "node:net";
import path from "node:path";
import { PassThrough } from "node:stream";

const FRAME_BYTES = 4800; // 100 ms of 24 kHz mono s16le
// Frames sent ahead of what the phone has played. More would survive a longer
// gap in the network, but on a slow one "stop" waits behind them.
const WINDOW = 30;
// The engine may prepare its next passage this many frames before the end of
// the current one, so a long reply has no pause between passages.
const EARLY = 20;
const HEARD_EVERY = 10;   // recorded frames between receipts, about a second

export class PhoneIO {
  constructor({ send, micGraceMs = 60_000 }) {
    this.send = send;
    this.micGraceMs = micGraceMs;
    this.epoch = `${process.pid}-${Date.now()}`; // frame ids restart with each engine
    this.attached = false;
    this.stopMissed = false; // speech was stopped while the phone was away
    this.nextId = 0;
    this.queue = [];   // frames and cues the phone has not finished playing
    this.partial = []; // speech too short for a frame so far
    this.partialBytes = 0;
    this.nextRec = 0;
    this.rec = null;
    this.graceTimer = null;
  }

  playOutput(command) {
    if (command.op === "pcm") {
      this.partial.push(Buffer.from(command.data, "base64"));
      this.partialBytes += this.partial.at(-1).length;
      if (!command.last && this.partialBytes < FRAME_BYTES) return Promise.resolve();
      const data = Buffer.concat(this.partial).toString("base64");
      this.partial = [];
      this.partialBytes = 0;
      // Only the last packet waits. Waiting for each one would add a network
      // round trip every 80 ms.
      return this.enqueue({ op: "pcm", data }, command.last, EARLY);
    }
    if (command.op === "cue") {
      const name = path.basename(command.file).replace(/\.\w+$/, "").toLowerCase();
      // The reply cue ends a reply, so it keeps its place behind the speech.
      // Other cues only mean something at the moment they happen.
      if (name === "reply-done") return this.enqueue({ op: "cue", name }, true);
      if (this.attached) this.send({ op: "cue", name });
      return Promise.resolve();
    }
    return Promise.reject(new Error("Invalid playback command"));
  }

  enqueue(message, wait, early = 0) {
    const item = { message: { ...message, id: ++this.nextId }, early, sent: false };
    this.queue.push(item);
    const done = wait
      ? new Promise((resolve, reject) => Object.assign(item, { resolve, reject }))
      : Promise.resolve();
    this.advance();
    return done;
  }

  // Sends what fits in the window and lets go of what is close enough to played.
  advance() {
    this.queue.forEach((item, position) => {
      if (this.attached && !item.sent && position < WINDOW) {
        item.sent = true;
        this.send(item.message);
      }
      if (position < item.early) item.resolve?.();
    });
  }

  stopSpeech() {
    const dropped = this.queue;
    this.queue = [];
    this.partial = [];
    this.partialBytes = 0;
    if (this.attached) this.send({ op: "stop" });
    else this.stopMissed = true;
    for (const item of dropped) item.reject?.(new Error("Speech stopped"));
  }

  startRecording() {
    const rec = new EventEmitter();
    rec.id = ++this.nextRec;
    rec.heard = 0; // frames received, so the phone knows where to continue
    rec.stdout = new PassThrough();
    rec.stderr = null;
    rec.killed = false;
    const finish = (error) => {
      if (this.rec !== rec) return;
      this.rec = null;
      rec.killed = true;
      clearTimeout(this.graceTimer);
      if (this.attached) this.send({ op: "mic", on: false, rec: rec.id });
      rec.stdout.end();
      if (error) rec.emit("error", error);
      rec.emit("close", error ? 1 : 0);
    };
    rec.finish = finish;
    rec.kill = () => {
      if (rec.killed) return false;
      finish();
      return true;
    };
    this.rec = rec;
    if (this.attached) this.sendMic();
    else this.startGrace();
    return rec;
  }

  sendMic() {
    this.send({ op: "mic", on: Boolean(this.rec), rec: this.rec?.id ?? 0, heard: this.rec?.heard ?? 0 });
  }

  // A phone that stays away must not hold the microphone open. The engine
  // keeps the words it already has as a draft.
  startGrace() {
    clearTimeout(this.graceTimer);
    const rec = this.rec;
    if (!rec) return;
    this.graceTimer = setTimeout(() => rec.finish(new Error("The iPhone disconnected")), this.micGraceMs);
    this.graceTimer.unref?.();
  }

  acknowledge(id) {
    while (this.queue.length && this.queue[0].message.id <= id) this.queue.shift().resolve?.();
    this.advance();
  }

  receive(message) {
    switch (message.op) {
      case "attach": {
        // have: frames in the phone's player. played: frames already heard.
        const same = message.epoch === this.epoch;
        this.attached = true;
        clearTimeout(this.graceTimer);
        this.send({ op: "attached", epoch: this.epoch });
        if (this.stopMissed && same) this.send({ op: "stop" });
        this.stopMissed = false;
        for (const item of this.queue) item.sent = same && item.message.id <= (message.have ?? 0);
        this.acknowledge(same ? message.played ?? 0 : 0);
        this.sendMic();
        return;
      }
      case "detach":
        this.attached = false;
        this.startGrace();
        return;
      case "played":
        if (message.epoch === this.epoch) this.acknowledge(message.id);
        return;
      case "mic":
        if (this.rec?.id !== message.rec) return;
        if (++this.rec.heard % HEARD_EVERY === 0) this.send({ op: "heard", rec: message.rec, heard: this.rec.heard });
        this.rec.stdout.write(Buffer.from(message.data, "base64"));
        return;
      case "micError":
        if (this.rec?.id === message.rec) this.rec.finish(new Error(message.error || "iPhone microphone failed"));
        return;
    }
  }
}

// ─── Connection to the Voice Hub server ────────────────────────────────────

let socket = null;
let closing = false;
const io = new PhoneIO({
  send: (message) => { if (socket?.writable) socket.write(JSON.stringify(message) + "\n"); },
});

function connect() {
  const link = net.connect(process.env.VOICE_HUB_LINK);
  let buffer = "";
  link.setEncoding("utf8");
  link.on("connect", () => {
    socket = link;
    link.write(JSON.stringify({ op: "register", session: process.env.VOICE_HUB_SESSION, engine: process.argv[2] }) + "\n");
  });
  link.on("data", (chunk) => {
    buffer += chunk;
    const lines = buffer.split("\n");
    buffer = lines.pop();
    for (const line of lines) if (line) io.receive(JSON.parse(line));
  });
  link.on("error", () => {}); // close follows
  link.on("close", () => {
    if (socket === link) {
      socket = null;
      io.receive({ op: "detach" });
    }
    if (!closing) setTimeout(connect, 1000).unref();
  });
}
if (process.env.VOICE_HUB_LINK) connect();

export const playOutput = (command) => io.playOutput(command);
export const stopSpeechOutput = () => io.stopSpeech();
export const closeOutput = () => { closing = true; socket?.end(); };
export default { startRecording: () => io.startRecording() };

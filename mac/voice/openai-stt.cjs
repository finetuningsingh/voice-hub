"use strict";

// The recorder sends mono PCM16LE at 16 kHz. The local voice detector uses
// 20 ms frames at that rate before conversion for OpenAI's 24 kHz input.
let wasm;
class VoiceDetector {
  constructor() {
    wasm ??= new WebAssembly.Module(Buffer.from(require("./libfvad.cjs"), "base64"));
    const api = (this.api = new WebAssembly.Instance(wasm).exports);
    this.handle = api.fvad_new();
    this.ptr = api.malloc(frameBytes);
    if (
      !this.handle ||
      !this.ptr ||
      api.fvad_set_mode(this.handle, 2) < 0 ||
      api.fvad_set_sample_rate(this.handle, 16000) < 0
    )
      throw Error("Could not initialize speech detection");
  }
  processFrame(block) {
    new Int16Array(this.api.memory.buffer, this.ptr, samplesPerFrame).set(block);
    return this.api.fvad_process(this.handle, this.ptr, samplesPerFrame);
  }
  destroy() {
    this.api.free(this.ptr);
    this.api.fvad_free(this.handle);
  }
}

const frameMs = 20;
const samplesPerFrame = 16 * frameMs;
const frameBytes = samplesPerFrame * 2;
const packetBytes = 24 * 100 * 2; // Same 100 ms cadence as the existing voice engine.

// 3:2 windowed-sinc interpolation. Precompute three fractional sample positions.
// Retain both filter history and fractional phase until the last audio packet.
const radius = 12;
const phases = [0, 1, 2].map((phase) => {
  const weights = Array.from({ length: 2 * radius }, (_, i) => {
    const distance = Math.PI * (i - radius + 1 - phase / 3);
    const sinc = (x) => (x === 0 ? 1 : Math.sin(x) / x);
    return sinc(distance) * sinc(distance / radius);
  });
  const sum = weights.reduce((a, b) => a + b);
  return weights.map((x) => x / sum);
});

class Resample24k {
  tail = new Int16Array(radius - 1);
  position = 3 * (radius - 1);
  push(samples, final = false) {
    const data = new Int16Array(this.tail.length + samples.length + (final ? radius : 0));
    data.set(this.tail);
    data.set(samples, this.tail.length);
    const until = 3 * (data.length - radius);
    const output = Buffer.alloc(Math.max(0, Math.ceil((until - this.position) / 2)) * 2);
    let offset = 0;
    while (this.position < until) {
      const start = Math.floor(this.position / 3) - radius + 1;
      const weights = phases[this.position % 3];
      let y = 0;
      for (let i = 0; i < weights.length; ++i) y += data[start + i] * weights[i];
      output.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(y))), offset);
      offset += 2;
      this.position += 2;
    }
    const used = Math.max(0, Math.floor(this.position / 3) - radius + 1);
    this.tail = data.slice(used);
    this.position -= used * 3;
    return output;
  }
}

// Only send audio after voice activity. A pause requests a final segment, never a send.
class SpeechInput {
  vad = new VoiceDetector();
  preRoll = [];
  carry = Buffer.alloc(0);
  packet = Buffer.alloc(0);
  quietMs = 0;
  active = false;
  emitted = false;
  closed = false;

  constructor({ append, commit, pauseMs = 300 }) {
    this.append = append;
    this.commit = commit;
    this.pauseMs = pauseMs;
  }
  push(chunk) {
    if (this.closed) return;
    const bytes = Buffer.concat([this.carry, chunk]);
    let pos = 0;
    for (; !this.closed && pos + frameBytes <= bytes.length; pos += frameBytes) {
      this.frame(bytes.subarray(pos, pos + frameBytes));
    }
    this.carry = bytes.subarray(pos);
  }
  frame(bytes) {
    const block = new Int16Array(samplesPerFrame);
    new Uint8Array(block.buffer).set(bytes);
    const decision = this.vad.processFrame(block);
    if (decision === -1) throw Error("speech detection failed");
    if (!this.active) {
      if (decision !== 1) {
        this.preRoll.push(block);
        if (this.preRoll.length > 200 / frameMs) this.preRoll.shift();
        return;
      }
      this.active = true;
      this.emitted = false;
      this.resampler = new Resample24k();
      for (const old of this.preRoll) this.write(old);
      this.preRoll.length = 0;
    }
    this.write(block);
    this.quietMs = decision === 1 ? 0 : this.quietMs + frameMs;
    if (this.quietMs >= this.pauseMs) this.boundary();
  }
  write(block, final = false) {
    this.packet = Buffer.concat([this.packet, this.resampler.push(block, final)]);
    while (this.packet.length >= packetBytes) {
      const next = this.packet.subarray(0, packetBytes);
      this.packet = this.packet.subarray(packetBytes);
      this.emitted = true;
      this.append(next);
    }
  }
  boundary() {
    if (!this.active) return;
    this.write(new Int16Array(), true);
    // A manual stop can come within the first packet. The live service
    // rejected 20 ms and 80 ms commits but accepted one full 100 ms packet.
    if (!this.emitted && this.packet.length) {
      this.packet = Buffer.concat([this.packet], packetBytes);
    }
    if (this.packet.length) this.append(this.packet);
    this.packet = Buffer.alloc(0);
    this.active = false;
    this.quietMs = 0;
    this.commit();
  }
  finish() {
    if (this.closed) return;
    if (this.carry.length % 2) throw Error("incomplete PCM sample");
    if (this.carry.length) this.frame(this.carry);
    this.boundary();
    this.close();
  }
  close() {
    if (this.closed) return;
    this.closed = true;
    this.vad.destroy();
    this.carry = this.packet = Buffer.alloc(0);
    this.preRoll.length = 0;
  }
}

// https://developers.openai.com/api/docs/guides/realtime-transcription
const MODEL = "gpt-live-transcribe";
const endpoint = "wss://api.openai.com/v1/realtime?intent=transcription";
const eventPrefix = "conversation.item.input_audio_transcription.";
// Hint both the cues and the ordinary words that sound like them.
const keywords = [
  "Mira",
  "Voice Hub",
  "Codex",
  "TypeScript",
  "Antigravity",
  "Pi",
  "bingo",
  "green apple",
  "pineapple",
  "zulu",
  "pi send",
  "Pi sends",
  "Pi sent",
  "Python",
  "five percent",
];

// Only forward a final when every committed item has settled and no newer
// speech is in progress. Until then the entire pending suffix is a preview.
class OpenAITranscription {
  ready = false;
  closed = false;
  ending = false;
  waiting = [];
  items = new Map();
  order = [];
  completed = new Set();
  pending = 0;
  timer = null;

  constructor({
    key,
    onText,
    onError,
    onEnd,
    language = "en",
    dial = (url, headers) => new WebSocket(url, { headers }),
  }) {
    if (!key?.trim()) throw Error("OPENAI_API_KEY is required for transcription");
    this.onText = onText;
    this.onError = onError;
    this.onEnd = onEnd;
    this.input = new SpeechInput({
      append: (bytes) =>
        this.enqueue({ type: "input_audio_buffer.append", audio: bytes.toString("base64") }),
      commit: () => {
        this.pending++;
        this.enqueue({ type: "input_audio_buffer.commit" });
      },
    });
    try {
      const socket = (this.ws = dial(endpoint, { Authorization: "Bearer " + key.trim() }));
      socket.binaryType = "arraybuffer";
      const langs = language && language !== "auto" ? [language] : undefined;
      socket.onopen = () =>
        this.send({
          type: "session.update",
          session: {
            type: "transcription",
            audio: {
              input: {
                format: { type: "audio/pcm", rate: 24000 },
                turn_detection: null,
                transcription: { model: MODEL, languages: langs, keywords, delay: "low" },
              },
            },
          },
        });
      socket.onmessage = ({ data }) => {
        if (this.closed) return;
        try {
          this.handle(JSON.parse(typeof data === "string" ? data : Buffer.from(data).toString("utf8")));
        } catch {
          this.fail("invalid response");
        }
      };
      socket.onerror = () => this.fail("connection error");
      socket.onclose = () => this.fail("connection closed");
      this.watch("setup timed out");
    } catch {
      this.close();
      throw Error("Could not open OpenAI transcription");
    }
  }
  get listening() {
    return this.ready && !this.ending && !this.closed;
  }
  watch(reason) {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.fail(reason), 10000);
  }
  send(event) {
    if (this.closed) return;
    try {
      this.ws.send(JSON.stringify(event));
      if (event.type === "input_audio_buffer.commit") this.watch("final transcript timed out");
    } catch {
      this.fail("audio transmission failed");
    }
  }
  enqueue(event) {
    if (this.closed) return;
    if (this.ready) this.send(event);
    else this.waiting.push(event);
  }
  handle(event) {
    const { type, item_id: id } = event;
    if (type === "error" || type === eventPrefix + "failed") {
      // Service messages can contain credentials. Surface only recognized causes.
      const code = event.error?.code;
      return this.fail(
        code === "insufficient_quota"
          ? "quota exceeded"
          : code === "rate_limit_exceeded"
            ? "rate limit exceeded"
            : code === "invalid_api_key"
              ? "key rejected"
              : "transcription failed",
      );
    }
    if (type === "session.updated" && !this.ready) {
      if (event.session?.audio?.input?.transcription?.model !== MODEL)
        return this.fail("unexpected model");
      clearTimeout(this.timer);
      this.ready = true;
      for (const message of this.waiting) this.send(message);
      this.waiting.length = 0;
      this.settle();
      return;
    }
    const ack = type === "input_audio_buffer.committed";
    if (!ack && type !== eventPrefix + "delta" && type !== eventPrefix + "completed") return;
    if (!this.ready || !id) return this.fail("invalid item");
    if (this.completed.has(id)) return;
    let item = this.items.get(id);
    if (!item) {
      item = { text: "", done: false };
      this.items.set(id, item);
    }
    if (ack) {
      if (!this.order.includes(id)) this.order.push(id);
      if (this.order.length > this.pending) return this.fail("unexpected commit");
    } else if (item.done) return;
    else if (type === eventPrefix + "completed") {
      if (typeof event.transcript !== "string") return this.fail("missing final transcript");
      item.text = event.transcript;
      item.done = true;
    } else if (typeof event.delta === "string") {
      item.text += event.delta;
    }
    this.settle(true);
  }
  text(ids) {
    return Array.from(ids, (id) => this.items.get(id).text.trim())
      .filter(Boolean)
      .join(" ")
      .replace(/[\u0000-\u001f\u007f]+/g, " ")
      .trim();
  }
  settle(changed = false) {
    if (this.closed) return;
    const complete =
      this.pending === this.order.length &&
      this.items.size === this.pending &&
      this.order.every((id) => this.items.get(id).done);
    if (!complete || this.input.active) {
      if (complete && this.ready) clearTimeout(this.timer);
      if (changed) this.onText(this.text(new Set([...this.order, ...this.items.keys()])), false);
      return;
    }
    if (this.ready) clearTimeout(this.timer);
    if (this.pending) {
      const words = this.text(this.order);
      for (const id of this.order) this.completed.add(id);
      this.order.length = 0;
      this.items.clear();
      this.pending = 0;
      this.onText(words, true);
    }
    if (this.ending && !this.closed) {
      this.close();
      this.onEnd?.();
    }
  }
  push(bytes) {
    if (this.closed || this.ending) return;
    try {
      this.input.push(bytes);
    } catch {
      this.fail("invalid microphone data");
    }
  }
  finish() {
    if (this.closed) return false;
    if (this.ending) return true;
    this.ending = true;
    try {
      this.input.finish();
      if (this.ready && (this.items.size || this.pending)) this.watch("final transcript timed out");
      this.settle();
    } catch {
      this.fail("could not finish transcription");
    }
    return true;
  }
  fail(reason) {
    if (this.closed) return;
    this.close();
    this.onError(reason);
  }
  close() {
    if (this.closed) return;
    this.closed = true;
    clearTimeout(this.timer);
    this.waiting.length = 0;
    this.input.close();
    this.items.clear();
    this.order.length = 0;
    this.completed.clear();
    try {
      this.ws?.close();
    } catch {}
  }
}
module.exports = { OpenAITranscription, MODEL, Resample24k, SpeechInput };

#!/usr/bin/env node
// One speech engine per Codex session, connected to its terminal and the
// Mac bridge over local sockets. Audio travels through phone-io.mjs.

import input, { playOutput, stopSpeechOutput, closeOutput } from "./phone-io.mjs";
import fs from "node:fs";
import { OpenAITranscription } from "./openai-stt.cjs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import speech from "./speech.cjs";
import { fileURLToPath } from "node:url";
import {
  OPENAI_SPEECH_URL,
  PCM_FRAME,
  PCM_STARTUP_BUFFER_BYTES,
  buildGeminiAudioMessage,
  buildGeminiAudioStreamEndMessage,
  buildGeminiSetupMessage,
  buildGeminiWebSocketUrl,
  chunkTextForSpeech,
  cleanForSpeech,
  detectSpokenSendCommand,
  initialGeminiTranscriptState,
  joinTranscriptParts,
  rechunkPcm,
  redactApiKey,
  reduceGeminiServerMessage,
  sanitizeForPty,
  stripTerminalSpokenSendCommand,
  transcriptionKey,
} from "./lib.mjs";

const stateDir = process.env.VOICE_HUB_HOME || path.join(os.homedir(), ".local", "share", "voice-hub");
const CONFIG_PATH = path.join(stateDir, "voice.json");
const LOG_PATH = path.join(stateDir, "engine.log");
const DRAFT_PATH = path.join(stateDir, "last-draft.txt");

const SOUNDS = {
  start: "/System/Library/Sounds/Tink.aiff",
  pop: "/System/Library/Sounds/Pop.aiff",
  submit: fileURLToPath(new URL("./submit-pop.wav", import.meta.url)),
  reply: fileURLToPath(new URL("./reply-done.wav", import.meta.url)),
  cancel: "/System/Library/Sounds/Tink.aiff",
  error: "/System/Library/Sounds/Basso.aiff",
};

function logEvent(msg) {
  try {
    // Keep log compact (~200KB cap)
    try {
      const st = fs.statSync(LOG_PATH);
      if (st.size > 200 * 1024) fs.truncateSync(LOG_PATH, 0);
    } catch {}
    fs.appendFileSync(LOG_PATH, `[${new Date().toISOString()}] [pid=${process.pid}] ${msg}\n`);
  } catch {}
}

function saveDraftBackup(text) {
  if (!text || !text.trim()) return;
  try {
    fs.writeFileSync(DRAFT_PATH, text + "\n", { mode: 0o600 });
  } catch {}
}

const DEFAULT_CONFIG = {
  sttBackend: "openai",
  geminiModel: "gemini-3.5-transcribe-live",
  geminiMode: "verbatim",
  language: "en",
  micDevice: ":default",
  ttsEnabled: false,
  converse: false,
  ttsModel: "gpt-realtime-2.1-mini",
  ttsVoice: "marin",
  ttsSpeed: 1.10,
  ttsInstructions: "Speak as though you are explaining something interesting to a friend sitting beside you. Use warm, conversational phrasing, varied intonation and natural changes in pace. Let important ideas breathe. Pause briefly before questions and after significant points. Sound genuinely interested and relaxed. Avoid an announcer or customer-service delivery.",
};

function loadConfig() {
  let fileCfg = {};
  try {
    fileCfg = JSON.parse(fs.readFileSync(CONFIG_PATH, "utf8"));
  } catch {}
  return { ...DEFAULT_CONFIG, ...fileCfg };
}

async function playSound(kind) {
  const file = SOUNDS[kind];
  const throughSpeech = kind === "submit" || kind === "reply";
  if (!file || !fs.existsSync(file)) {
    if (throughSpeech) logEvent(`Cue ${kind} missing`);
    return;
  }
  const start = performance.now();
  if (throughSpeech) logEvent(`Cue ${kind} queued`);
  try {
    const route = await playOutput({ op: "cue", file, throughSpeech });
    if (throughSpeech) {
      const timing = route
        ? ` (${route.rate} Hz, latency ${route.latencyMs} ms, restarts ${route.restarts})`
        : "";
      logEvent(`Cue ${kind} drained in ${Math.round(performance.now() - start)} ms${timing}`);
    }
  } catch (err) {
    logEvent(`Cue ${kind} output failed: ${err.message}`);
  }
}

// ─── Argument Parsing ────────────────────────────────────────────────────────

const args = process.argv.slice(2);
const sockPath = args[0];
if (!sockPath) {
  process.stderr.write("Usage: engine.mjs <socket-path> [--converse] [--silent] [--backend openai|gemini|deepgram] [--mic <dev>]\n");
  process.exit(1);
}

const config = loadConfig();
for (let i = 1; i < args.length; i++) {
  if (args[i] === "--converse") {
    config.converse = true;
    config.ttsEnabled = true;
  } else if (args[i] === "--tts") {
    config.ttsEnabled = true;
  } else if (args[i] === "--silent") {
    config.ttsEnabled = false;
    config.converse = false;
  } else if (args[i] === "--backend" && args[i + 1]) {
    config.sttBackend = args[++i];
  } else if (args[i] === "--mic" && args[i + 1]) {
    config.micDevice = args[++i];
  }
}

// ─── Session State ───────────────────────────────────────────────────────────

const subscribers = new Set(); // Persistent wrapper clients
let lastSpokenText = "";
let lastTurnKey = "";
let lastConvId = "";
let converseOnce = false;

function broadcast(obj) {
  const line = JSON.stringify(obj) + "\n";
  for (const sock of subscribers) {
    try {
      if (!sock.destroyed) sock.write(line);
    } catch {}
  }
}

function broadcastState() {
  broadcast({
    event: "state",
    recording: Boolean(activeStt),
    speaking: ttsHasActiveWork(),
    ttsEnabled: config.ttsEnabled,
    converse: config.converse,
    converseOnce,
    backend: config.sttBackend,
  });
}

function showBanner(text, { persist = false, ttlMs = 2200 } = {}) {
  broadcast({ event: "banner", text, persist, ttlMs });
}

function clearBanner() {
  broadcast({ event: "banner", text: "", persist: false, ttlMs: 0 });
}

// ─── Streamed PCM TTS Controller (OpenAI gpt-realtime-2.1-mini -> session output) ──────────

let ttsGeneration = 0;
let ttsController = null;
let converseArmTimer = null;
let deferredConverseGeneration = null;
let hostReady = false;
let hostCanWait = false;
let hostPhase = "starting";
let pendingVoicePrompt = "";

function ttsHasActiveWork() {
  return ttsController !== null;
}

function clearConverseTimer() {
  deferredConverseGeneration = null;
  if (converseArmTimer) {
    clearTimeout(converseArmTimer);
    converseArmTimer = null;
  }
}

function stopTts() {
  ttsGeneration++;
  clearConverseTimer();
  if (ttsController) {
    ttsController.abort();
    ttsController = null;
    stopSpeechOutput();
  }
  broadcastState();
}

function startPcmChunkFetch(text, signal) {
  const state = {
    signal,
    buffers: [],
    bufferedBytes: 0,
    carry: null,
    done: false,
    error: null,
    waiters: [],
  };

  const wake = () => {
    const ws = state.waiters;
    state.waiters = [];
    for (const fn of ws) fn();
  };

  state.waitForData = () => {
    if (state.done || signal.aborted) return Promise.resolve();
    return new Promise((resolve) => state.waiters.push(resolve));
  };

  state.takePacket = (length) => {
    const packet = Buffer.allocUnsafe(length);
    let copied = 0;
    while (copied < length) {
      const head = state.buffers[0];
      const count = Math.min(head.length, length - copied);
      packet.set(head.subarray(0, count), copied);
      if (count === head.length) state.buffers.shift();
      else state.buffers[0] = head.subarray(count);
      copied += count;
    }
    state.bufferedBytes -= length;
    return packet;
  };

  (async () => {
    try {
      const apiKey = (process.env.OPENAI_API_KEY?.trim() || "");
      if (!apiKey) throw new Error("OPENAI_API_KEY is not set");

      const resp = await speech.speechFetch(OPENAI_SPEECH_URL, {
        method: "POST",
        signal,
        headers: {
          Authorization: `Bearer ${apiKey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          model: config.ttsModel,
          voice: config.ttsVoice,
          input: text,
          speed: config.ttsSpeed,
          instructions: config.ttsInstructions,
          response_format: "pcm",
        }),
      });

      if (signal.aborted) return;
      if (!resp.ok) {
        const errBody = await resp.text().catch(() => "");
        throw new Error(`OpenAI TTS HTTP ${resp.status}${errBody ? `: ${errBody.slice(0, 160)}` : ""}`);
      }

      const reader = resp.body.getReader();
      while (true) {
        if (signal.aborted) {
          await reader.cancel().catch(() => {});
          return;
        }
        const { value, done } = await reader.read();
        if (signal.aborted) {
          await reader.cancel().catch(() => {});
          return;
        }
        if (done) break;
        if (!value || value.length === 0) continue;

        let bytes = value instanceof Uint8Array ? value : new Uint8Array(value);
        if (state.carry) {
          const joined = new Uint8Array(state.carry.length + bytes.length);
          joined.set(state.carry, 0);
          joined.set(bytes, state.carry.length);
          bytes = joined;
          state.carry = null;
        }
        const aligned = bytes.length - (bytes.length % PCM_FRAME.bytesPerSample);
        if (aligned < bytes.length) state.carry = bytes.slice(aligned);
        if (aligned > 0) {
          const frames = bytes.slice(0, aligned);
          state.buffers.push(frames);
          state.bufferedBytes += frames.length;
          wake();
        }
      }
    } catch (err) {
      if (!signal.aborted) {
        state.error = err instanceof Error ? err : new Error(String(err));
      }
    } finally {
      state.done = true;
      wake();
    }
  })();

  return state;
}

async function playPcmItem(item) {
  // Startup buffer gate (300ms reserve) before scheduling the first frames
  while (item.bufferedBytes < PCM_STARTUP_BUFFER_BYTES && !item.done && !item.signal.aborted) {
    await item.waitForData();
  }
  if (item.signal.aborted) return;
  if (item.error) throw item.error;
  if (!item.bufferedBytes) throw new Error("Speech request returned no audio");

  // Schedule 20 ms packets independent of HTTP read sizes. Keep the last
  // packet until EOF so only its acknowledgement waits for device latency.
  const packetBytes = PCM_FRAME.sampleRateHz * PCM_FRAME.bytesPerSample / 50;
  const pending = [];
  while (!item.signal.aborted) {
    if (item.error) throw item.error;
    if (!item.done && item.bufferedBytes <= packetBytes) {
      await item.waitForData();
      continue;
    }
    if (!item.bufferedBytes) break;
    const packet = item.takePacket(Math.min(item.bufferedBytes, packetBytes));
    const last = item.done && !item.bufferedBytes;
    // Attach handlers immediately; helper failure rejects every queued packet.
    pending.push(playOutput({ op: "pcm", data: packet.toString("base64"), last }).catch(err => err));
    if (pending.length === 4) {
      const error = await pending.shift();
      if (error) throw error;
    }
  }
  for (const ack of pending) {
    const error = await ack;
    if (error) throw error;
  }
}

async function playSpeech(chunks, armConverseAfter) {
  const controller = new AbortController();
  ttsController = controller;
  broadcastState();
  const startGen = ttsGeneration;
  let guardMs = 350;

  try {
    // Fetch one chunk ahead. Stopping a long reply cancels both requests
    // and leaves all later chunks unrequested.
    let next = startPcmChunkFetch(chunks[0], controller.signal);
    for (let i = 1; next; i++) {
      const current = next;
      next = i < chunks.length ? startPcmChunkFetch(chunks[i], controller.signal) : null;
      await playPcmItem(current);
      if (controller.signal.aborted) return;
    }
    // A Bluetooth drain can outlast the guard. Keep the mic closed until
    // both finish, counting playback toward the existing 350 ms pause.
    const start = performance.now();
    await playSound("reply");
    if (controller.signal.aborted) return;
    guardMs = Math.max(0, guardMs - Math.floor(performance.now() - start));
  } catch (err) {
    if (!controller.signal.aborted) {
      showBanner(`TTS error: ${err.message}`, { ttlMs: 3500 });
      controller.abort();
      stopSpeechOutput();
    }
    return;
  } finally {
    if (ttsController === controller) {
      ttsController = null;
      broadcastState();
    }
  }

  // Full-drain sync: only arm converse mic if speech finished cleanly (not stopped/barged-in)
  if (
    armConverseAfter &&
    startGen === ttsGeneration &&
    (config.converse || converseOnce) &&
    !activeStt
  ) {
    if (converseOnce) converseOnce = false;
    clearConverseTimer();
    converseArmTimer = setTimeout(() => {
      converseArmTimer = null;
      if (startGen === ttsGeneration && !ttsHasActiveWork() && !activeStt) {
        if (!hostReady && hostCanWait) deferredConverseGeneration = startGen;
        else startStt({ source: "converse" });
      }
    }, guardMs);
  }
}

function speakText(rawText, { ignoreEnabled = false, armConverse = true } = {}) {
  if (!ignoreEnabled && !config.ttsEnabled) return;
  // Keep slide-sized passages together for prosody. Longer replies retain
  // the existing bounded prefetch and sentence splitting.
  const cleaned = cleanForSpeech(rawText);
  if (!cleaned) return;
  const chunks = config.ttsModel.startsWith("gpt-realtime") && cleaned.length <= 1500
    ? [cleaned] : chunkTextForSpeech(rawText);
  if (chunks.length === 0) return;

  stopTts();
  void playSpeech(chunks, armConverse);
}

// ─── Live STT Controller (Gemini Transcribe Live / Deepgram Nova-3) ──────────

let activeStt = null;

function formatRecBanner(backend, _text = "") {
  const tag = backend.toUpperCase();
  return ` 🎙️ REC [${tag}]  │  say "green apple"/"bingo" or Enter=send · Ctrl+X=insert · Esc=cancel `;
}

function startStt({ source = "hotkey" } = {}) {
  if (activeStt) return;
  if (!hostReady) {
    if (source === "hotkey") {
      playSound("error");
      showBanner("Codex is busy; start dictation at the idle prompt");
    }
    return;
  }
  pendingVoicePrompt = "";
  // Barge-in: cut off any active TTS immediately before opening the mic
  stopTts();

  const backend = config.sttBackend;
  const keyName = transcriptionKey(backend);
  if (!keyName) {
    playSound("error");
    showBanner("Unknown voice backend. Choose openai, gemini or deepgram.");
    return;
  }
  const apiKey = process.env[keyName]?.trim();
  if (!apiKey) {
    playSound("error");
    showBanner('Missing ' + keyName, { ttlMs: 3500 });
    return;
  }

  let openai = null;
  const openaiParts = [];
  let openaiPreview = "";
  let finished = false;
  let spokenSendTriggered = false;
  let stopRequested = false;
  let pendingFinalizeAction = null; // { submit: boolean, timer }
  let geminiState = initialGeminiTranscriptState();
  let pcmRemainder = new Uint8Array(0);
  const pendingAudio = [];
  // Milliseconds of audio Gemini got faster than it was spoken, after a slow
  // connection. It answers such a burst with several final segments.
  let burstMs = 0, burstAt = 0;
  let flushAudio = () => {};
  let deepgramFinalized = [];
  let deepgramInterim = "";
  let ws = null;
  let reconnectAttempts = 0;
  let reconnectTimer = null;
  const MAX_RECONNECTS = 6;
  const sessionDurationMs = 15 * 60 * 1000;
  const maxPendingFrames = sessionDurationMs / 100;

  const recorder = input.startRecording(config.micDevice || ":default");

  // Generous 15-minute safety cap — on timeout, PRESERVE the draft (never wipe it!)
  const safetyTimer = setTimeout(() => {
    preserveAndStop("Dictation reached 15m cap — draft kept in prompt");
  }, sessionDurationMs);

  const getCurrentTranscript = () => {
    if (backend === "openai") return joinTranscriptParts(openaiParts, openaiPreview);
    if (backend === "gemini") {
      return joinTranscriptParts(geminiState.finalizedParts, geminiState.interimText);
    }
    return joinTranscriptParts(deepgramFinalized, deepgramInterim);
  };

  // Every update is written, so the file matches the prompt if this process dies.
  const maybeBackupDraft = (text) => saveDraftBackup(text);

  const cleanupResources = () => {
    openai?.close();
    clearTimeout(safetyTimer);
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    if (pendingFinalizeAction?.timer) clearTimeout(pendingFinalizeAction.timer);
    try { recorder.kill("SIGKILL"); } catch {}
    try { ws?.close(); } catch {}
    ws = null;
    if (activeStt === session) activeStt = null;
    broadcastState();
  };

  const completeWithText = (rawText, { submit, playPop = true, emptySpokenSend = false } = {}) => {
    if (finished) return;
    finished = true;
    cleanupResources();
    clearBanner();

    let finalText = rawText;
    let wasEmptySpokenSend = emptySpokenSend;
    // Also strip trailing spoken-send keyword if user said it right before hitting Enter
    const stripped = stripTerminalSpokenSendCommand(finalText);
    if (stripped) {
      if (stripped.prompt) {
        finalText = stripped.prompt;
      } else {
        finalText = "";
        wasEmptySpokenSend = true;
      }
    }

    const clean = sanitizeForPty(finalText);
    if (!clean) {
      broadcast({ event: "cancel_live" });
      playSound("error");
      showBanner(
        wasEmptySpokenSend
          ? "Spoken send heard, but no message before it"
          : "No speech detected",
        { ttlMs: 2000 },
      );
      return;
    }
    maybeBackupDraft(clean, true);
    if (submit) pendingVoicePrompt = clean;
    else if (playPop) playSound("pop");
    broadcast({ event: "inject", text: clean, submit });
  };

  /**
   * Non-destructive stop used for unexpected WS errors/closes or session caps:
   * NEVER wipes what the user already spoke! Keeps all text intact in `> ` and
   * backs it up to last-draft.txt in the Voice Hub state directory.
   */
  const preserveAndStop = (bannerMsg) => {
    if (finished) return;
    finished = true;
    const saved = sanitizeForPty(getCurrentTranscript());
    if (saved) maybeBackupDraft(saved, true);
    cleanupResources();
    clearBanner();
    broadcast({ event: "preserve_live", text: saved });
    if (!bannerMsg) return; // the engine itself is stopping
    playSound("error");
    showBanner(bannerMsg, { ttlMs: 4500 });
  };

  /** Explicit user cancel (Esc / Ctrl+C): backs up draft just in case, then clears live dictation. */
  const cancelStt = (reason = "cancelled") => {
    if (finished) return;
    finished = true;
    const saved = sanitizeForPty(getCurrentTranscript());
    if (saved) maybeBackupDraft(saved, true);
    cleanupResources();
    clearBanner();
    broadcast({ event: "cancel_live" });
    logEvent(`STT cancelled (${reason}), saved_chars=${saved.length}`);
  };

  const requestStopAndDeliver = (submit) => {
    if (finished || stopRequested) return;
    stopRequested = true;
    if (openai) {
      // The phone closes synchronously. The Mac helper drains its last frames first.
      const timer = setTimeout(() => preserveAndStop("Microphone did not close. Draft kept."), 10000);
      pendingFinalizeAction = { submit, timer };
      try { recorder.kill("SIGINT"); } catch { preserveAndStop("Could not stop recording. Draft kept."); }
      return;
    }
    try { recorder.kill("SIGINT"); } catch {}

    // Sent before the first connection was ready: the words are all still
    // here. Give it up to 4 s, then finishStream() below takes over.
    if (backend === "gemini" && !geminiState.setupComplete && reconnectAttempts === 0 && pendingAudio.length) {
      const timer = setTimeout(() => completeWithText(getCurrentTranscript(), { submit }), 4000);
      pendingFinalizeAction = { submit, timer };
      return;
    }

    // If WS isn't open (e.g., mid-reconnect), deliver immediately with zero hang
    if (!ws || ws.readyState !== WebSocket.OPEN) {
      completeWithText(getCurrentTranscript(), { submit, playPop: true });
      return;
    }

    finishStream(submit, 750);
  };

  const finishStream = (submit, waitMs) => {
    // Flush any remaining PCM and tell server to finalize the last syllable
    if (backend === "gemini" && geminiState.setupComplete) {
      const flushed = rechunkPcm(pcmRemainder, null, true);
      pcmRemainder = flushed.remainder;
      for (const chunk of flushed.chunks) {
        try { ws.send(JSON.stringify(buildGeminiAudioMessage(chunk))); } catch {}
      }
      try { ws.send(JSON.stringify(buildGeminiAudioStreamEndMessage())); } catch {}
    } else if (backend === "deepgram") {
      if (pcmRemainder.byteLength > 0) {
        try { ws.send(pcmRemainder); } catch {}
        pcmRemainder = new Uint8Array(0);
      }
      try { ws.send(JSON.stringify({ type: "Finalize" })); } catch {}
    }

    // Give the server a moment to flush the final authoritative words
    const timer = setTimeout(() => {
      completeWithText(getCurrentTranscript(), { submit, playPop: true });
    }, waitMs);
    pendingFinalizeAction = { submit, timer, burst: backend === "gemini" && burstMs - 2 * (performance.now() - burstAt) > 500 };
  };

  const commitInterimBeforeReconnect = () => {
    if (backend === "gemini") {
      if (geminiState.interimText.trim()) {
        geminiState.finalizedParts.push(geminiState.interimText.trim());
        geminiState.interimText = "";
      }
      geminiState.setupComplete = false;
    } else {
      if (deepgramInterim.trim()) {
        deepgramFinalized.push(deepgramInterim.trim());
        deepgramInterim = "";
      }
    }
  };

  const connectSocket = (isReconnect = false) => {
    if (finished || stopRequested) return;
    let sock;
    try {
      sock = backend === "gemini"
        ? new WebSocket(buildGeminiWebSocketUrl(apiKey))
        : new WebSocket(
            "wss://api.deepgram.com/v1/listen?model=nova-3&encoding=linear16&sample_rate=16000&channels=1&smart_format=true&interim_results=true&endpointing=300",
            { headers: { Authorization: `Token ${apiKey}` } },
          );
    } catch (err) {
      logEvent(`STT socket creation failed: ${redactApiKey(String(err), apiKey)}`);
      preserveAndStop("STT connection failed — draft kept in prompt");
      return;
    }
    ws = sock;
    let rotated = false;

    const scheduleReconnect = (why) => {
      if (finished || stopRequested || rotated || sock !== ws) return;
      rotated = true;
      try { sock.close(); } catch {}
      if (reconnectAttempts >= MAX_RECONNECTS) {
        logEvent(`STT ${backend} gave up after ${reconnectAttempts} reconnects (${why})`);
        preserveAndStop(`STT disconnected (${why}) — draft kept in prompt`);
        return;
      }
      reconnectAttempts++;
      commitInterimBeforeReconnect();
      logEvent(`STT ${backend} reconnecting #${reconnectAttempts} (${why}), finalized_parts=${backend === "gemini" ? geminiState.finalizedParts.length : deepgramFinalized.length}`);
      const delayMs = why.startsWith("goAway") ? 50 : Math.min(250 * reconnectAttempts, 1200);
      reconnectTimer = setTimeout(() => {
        reconnectTimer = null;
        connectSocket(true);
      }, delayMs);
    };

    // A failed send leaves that frame and its successors for the next socket.
    flushAudio = () => {
      if (rotated || sock.readyState !== WebSocket.OPEN ||
          (backend === "gemini" && !geminiState.setupComplete)) return;
      let sent = 0;
      try {
        while (sent < pendingAudio.length && sock.readyState === WebSocket.OPEN) {
          const frame = pendingAudio[sent];
          sock.send(backend === "gemini" ? JSON.stringify(buildGeminiAudioMessage(frame)) : frame);
          sent++;
        }
      } catch {
        scheduleReconnect("audio send failed");
      } finally {
        pendingAudio.splice(0, sent);
        const now = performance.now();
        burstMs = Math.max(0, burstMs - 2 * (now - burstAt)) + 100 * sent;
        burstAt = now;
      }
    };

    sock.onopen = () => {
      if (finished || rotated || sock !== ws) {
        try { sock.close(); } catch {}
        return;
      }
      logEvent(`STT ${backend} WS open (reconnect=${isReconnect})`);
      if (backend === "gemini") {
        try {
          sock.send(JSON.stringify(buildGeminiSetupMessage(config)));
        } catch {
          scheduleReconnect("setup send failed");
        }
      } else {
        flushAudio();
        if (!rotated) reconnectAttempts = 0;
      }
    };

    let msgChain = Promise.resolve();
    sock.onmessage = (event) => {
      msgChain = msgChain.then(async () => {
        if (finished || rotated || sock !== ws) return;
        let rawText;
        if (typeof event.data === "string") rawText = event.data;
        else if (Buffer.isBuffer(event.data)) rawText = event.data.toString("utf8");
        else if (event.data instanceof ArrayBuffer) rawText = Buffer.from(event.data).toString("utf8");
        else if (event.data && typeof event.data.text === "function") rawText = await event.data.text();
        else return;

        let data;
        try { data = JSON.parse(rawText); } catch { return; }

        if (backend === "gemini") {
          const reduced = reduceGeminiServerMessage(geminiState, data);
          geminiState = reduced.state;
          if (reduced.goAway) {
            logEvent(`Gemini goAway (timeLeft=${reduced.goAway}) — rotating socket seamlessly`);
            scheduleReconnect(`goAway:${reduced.goAway}`);
            return;
          }
          if (reduced.error) {
            const errClean = redactApiKey(reduced.error, apiKey).slice(0, 80);
            logEvent(`Gemini STT server error: ${errClean}`);
            scheduleReconnect(`error:${errClean}`);
            return;
          }
          if (reduced.setupCompletedNow) {
            flushAudio();
            if (!rotated) reconnectAttempts = 0;
            if (pendingFinalizeAction) {
              clearTimeout(pendingFinalizeAction.timer);
              finishStream(pendingFinalizeAction.submit, 3000);
            }
          }
          if (reduced.transcript) {
            const liveText = getCurrentTranscript();
            const cleanLive = sanitizeForPty(liveText);
            maybeBackupDraft(cleanLive);

            if (pendingFinalizeAction?.burst) {
              const action = pendingFinalizeAction;
              clearTimeout(action.timer);
              action.timer = setTimeout(() => {
                completeWithText(getCurrentTranscript(), { submit: action.submit, playPop: true });
              }, 1200);
            } else if (pendingFinalizeAction && reduced.transcript.authoritativeFinal) {
              completeWithText(liveText, {
                submit: pendingFinalizeAction.submit,
                playPop: true,
              });
              return;
            }

            if (reduced.transcript.authoritativeFinal) {
              const committed = joinTranscriptParts(geminiState.finalizedParts, "");
              const match = detectSpokenSendCommand(committed, {
                backend: "gemini",
                authoritativeFinal: true,
                spokenSendAlreadyTriggered: spokenSendTriggered,
              });
              if (match) {
                spokenSendTriggered = true;
                completeWithText(match.prompt, {
                  submit: true,
                  playPop: true,
                  emptySpokenSend: !match.prompt,
                });
                return;
              }
            }

            broadcast({ event: "live_text", text: cleanLive });
          }
        } else {
          if (data.type !== "Results") return;
          const alt = data.channel?.alternatives?.[0];
          const piece = (alt?.transcript || "").trim();
          const isFinal = Boolean(data.is_final);
          const speechFinal = Boolean(data.speech_final);

          if (isFinal) {
            if (piece) deepgramFinalized.push(piece);
            deepgramInterim = "";
          } else {
            deepgramInterim = piece;
          }

          const liveText = getCurrentTranscript();
          const cleanLive = sanitizeForPty(liveText);
          if (cleanLive) maybeBackupDraft(cleanLive);

          if (pendingFinalizeAction && isFinal) {
            completeWithText(liveText, {
              submit: pendingFinalizeAction.submit,
              playPop: true,
            });
            return;
          }

          if (isFinal && speechFinal) {
            const committed = joinTranscriptParts(deepgramFinalized, "");
            const match = detectSpokenSendCommand(committed, {
              backend: "deepgram",
              isFinal,
              speechFinal,
              spokenSendAlreadyTriggered: spokenSendTriggered,
            });
            if (match) {
              spokenSendTriggered = true;
              completeWithText(match.prompt, {
                submit: true,
                playPop: true,
                emptySpokenSend: !match.prompt,
              });
              return;
            }
          }

          if (cleanLive) broadcast({ event: "live_text", text: cleanLive });
        }
      }).catch(() => {});
    };

    const disconnected = (why, detail) => {
      // Transcriptions already received (including asynchronous Blob reads)
      // must finish before we commit the interim text and rotate the socket.
      msgChain = msgChain.then(() => {
        if (finished || rotated || sock !== ws) return;
        logEvent(`STT ${backend} WS ${detail}`);
        if (pendingFinalizeAction) {
          completeWithText(getCurrentTranscript(), { submit: pendingFinalizeAction.submit });
        } else {
          scheduleReconnect(why);
        }
      });
    };
    sock.onerror = (err) => {
      const msg = redactApiKey(err?.message || "ws_error", apiKey);
      disconnected(msg.slice(0, 40), `error: ${msg}`);
    };
    sock.onclose = (ev) => {
      const code = ev?.code ?? "unknown";
      const reason = redactApiKey(ev?.reason || "", apiKey).slice(0, 60);
      disconnected(`close:${code}`, `closed: code=${code} reason=${reason}`);
    };
  };

  const session = {
    source,
    backend,
    stopAndInsert: () => requestStopAndDeliver(false),
    stopAndSubmit: () => requestStopAndDeliver(true),
    cancel: () => cancelStt("user_esc"),
    release: () => preserveAndStop(""),
  };
  activeStt = session;
  broadcastState();
  // A hands-free Codex turn already sounded its reply cue before the guard.
  if (source !== "converse") playSound("start");
  showBanner(formatRecBanner(backend, ""), { persist: true });
  logEvent(`STT started (backend=${backend}, source=${source})`);
  if (backend === "openai") {
    try {
      openai = new OpenAITranscription({
        key: apiKey,
        language: config.language,
        onText(words, final) {
          if (finished) return;
          openaiPreview = final ? "" : words;
          if (final && words) openaiParts.push(words);
          const text = sanitizeForPty(getCurrentTranscript());
          maybeBackupDraft(text);
          if (!stopRequested && final && words && detectSpokenSendCommand(text, {
            backend, authoritativeFinal: true, spokenSendAlreadyTriggered: spokenSendTriggered,
          })) {
            spokenSendTriggered = true;
            // completeWithText strips the terminal command exactly once.
            completeWithText(text, { submit: true });
          } else {
            broadcast({ event: "live_text", text });
          }
        },
        onEnd() {
          if (!finished && pendingFinalizeAction) {
            completeWithText(getCurrentTranscript(), { submit: pendingFinalizeAction.submit });
          }
        },
        onError(reason) {
          preserveAndStop("OpenAI " + reason + ". Dictation stopped. Review your draft.");
        },
      });
    } catch {
      preserveAndStop("Could not start OpenAI transcription. Check Node and OPENAI_API_KEY.");
      return;
    }
  } else {
    connectSocket(false);
  }

  // Stream 100ms PCM frames from recorder -> WebSocket (buffering seamlessly across reconnects)
  recorder.stdout.on("data", (rawChunk) => {
    if (openai) {
      if (!finished) openai.push(rawChunk);
      return;
    }
    if (finished || stopRequested) return;
    const chunk = rawChunk instanceof Uint8Array ? rawChunk : new Uint8Array(rawChunk);
    const { remainder, chunks } = rechunkPcm(pcmRemainder, chunk, false);
    pcmRemainder = remainder;

    for (const frame of chunks) {
      if (pendingAudio.length >= maxPendingFrames) {
        preserveAndStop("Dictation buffer reached 15m cap — draft kept in prompt");
        return;
      }
      pendingAudio.push(frame);
    }
    flushAudio();
  });

  recorder.on("error", (err) => {
    logEvent(`recorder could not start: ${err?.message || err}`);
    preserveAndStop(`Recording stopped: ${err?.message || err}`);
  });

  recorder.on("close", (code) => {
    if (openai && !finished && stopRequested) {
      clearTimeout(pendingFinalizeAction.timer);
      if (code) preserveAndStop("Microphone stopped unexpectedly. Draft kept.");
      else openai.finish();
      return;
    }
    if (!finished && !stopRequested) {
      logEvent(`recorder exited unexpectedly (code=${code})`);
      preserveAndStop("Mic stream stopped — draft kept in prompt");
    }
  });
}

// ─── Unix Domain Socket IPC Server ───────────────────────────────────────────

function rememberConversation(msg) {
  if (!msg.convId || msg.convId === "unknown" || msg.convId === lastConvId) return;
  lastSpokenText = "";
  lastTurnKey = "";
  lastConvId = msg.convId;
}

function replayLatestReply() {
  if (lastSpokenText) speakText(lastSpokenText, { ignoreEnabled: true, armConverse: false });
  else showBanner("Nothing to replay in this thread yet", { ttlMs: 1500 });
}

function handleCommand(msg, socket) {
  const reply = (obj) => {
    try {
      if (!socket.destroyed) socket.write(JSON.stringify(obj) + "\n");
    } catch {}
  };

  switch (msg.cmd) {
    case "subscribe":
      subscribers.add(socket);
      broadcastState();
      reply({ event: "phase", phase: hostPhase });
      if (lastSpokenText) reply({ event: "reply", text: lastSpokenText });
      return;

    case "phone_text": // typed on the phone; goes through the same path as dictation
      if (typeof msg.text !== "string" || !msg.text.trim()) return;
      if (activeStt) activeStt.cancel();
      stopTts();
      saveDraftBackup(msg.text);
      broadcast({ event: "inject", text: sanitizeForPty(msg.text), submit: true });
      return;

    case "host_draft": // the wrapper put the text in the prompt without sending it
      broadcast({ event: "draft", text: String(msg.text ?? "") });
      return;

    case "stt_toggle":
      if (activeStt) activeStt.stopAndInsert();
      else startStt({ source: "hotkey" });
      return;

    case "stt_stop": // ends a recording and keeps the text; never starts one
      if (activeStt) activeStt.stopAndInsert();
      return;

    case "stt_submit":
      if (activeStt) activeStt.stopAndSubmit();
      return;

    case "stt_cancel":
      if (activeStt) activeStt.cancel();
      return;

    case "tts_stop":
      stopTts();
      showBanner("🔇 TTS stopped", { ttlMs: 1200 });
      return;

    case "tts_replay":
      rememberConversation(msg);
      void replayLatestReply();
      reply({ ok: true });
      return;

    case "toggle_tts":
      config.ttsEnabled = !config.ttsEnabled;
      if (!config.ttsEnabled) {
        config.converse = false;
        converseOnce = false;
        stopTts();
      }
      broadcastState();
      showBanner(
        config.ttsEnabled
          ? `🔊 TTS on (${config.ttsVoice} @ ${config.ttsSpeed}x)`
          : "🔇 TTS off",
        { ttlMs: 1800 },
      );
      reply({ ok: true, ttsEnabled: config.ttsEnabled, converse: config.converse });
      return;

    case "toggle_converse":
      config.converse = !config.converse;
      if (config.converse) {
        config.ttsEnabled = true;
      } else {
        converseOnce = false;
        clearConverseTimer();
      }
      broadcastState();
      showBanner(
        config.converse
          ? '🎙️ Converse loop ON — mic opens after replies (say "green apple" or "bingo" to send)'
          : "🎙️ Converse loop OFF (Ctrl+X anytime to dictate)",
        { ttlMs: 2600 },
      );
      reply({ ok: true, ttsEnabled: config.ttsEnabled, converse: config.converse });
      return;

    case "set_mode":
      if (typeof msg.ttsEnabled === "boolean") {
        config.ttsEnabled = msg.ttsEnabled;
        if (!config.ttsEnabled) stopTts();
      }
      if (typeof msg.converse === "boolean") {
        config.converse = msg.converse;
        if (config.converse) config.ttsEnabled = true;
        else {
          converseOnce = false;
          clearConverseTimer();
        }
      }
      if (msg.converseOnce === true) {
        converseOnce = true;
        config.ttsEnabled = true;
      }
      if (transcriptionKey(msg.backend)) {
        config.sttBackend = msg.backend;
      }
      broadcastState();
      if (msg.notify) {
        if (converseOnce) {
          showBanner('🎙️ Converse armed for next reply (say "green apple" or "bingo" to send)', { ttlMs: 2400 });
        } else if (config.converse) {
          showBanner('🎙️ Converse loop ON — mic opens after replies (say "green apple" or "bingo" to send)', { ttlMs: 2600 });
        } else if (config.ttsEnabled) {
          showBanner(`🔊 TTS on (${config.ttsVoice} @ ${config.ttsSpeed}x) · converse off`, { ttlMs: 2000 });
        } else {
          showBanner("🔇 TTS & converse off (Ctrl+X still ready to dictate)", { ttlMs: 2000 });
        }
      }
      reply({
        ok: true,
        ttsEnabled: config.ttsEnabled,
        converse: config.converse,
        converseOnce,
        backend: config.sttBackend,
      });
      return;

    case "status":
      if (msg.notify) {
        showBanner(
          `Voice: TTS=${config.ttsEnabled ? "on" : "off"} · Converse=${config.converse ? "on" : (converseOnce ? "once" : "off")} · STT=${config.sttBackend} · ${config.ttsVoice}@${config.ttsSpeed}x`,
          { ttlMs: 3000 },
        );
      }
      reply({
        ok: true,
        ttsEnabled: config.ttsEnabled,
        converse: config.converse,
        converseOnce,
        backend: config.sttBackend,
        voice: config.ttsVoice,
        speed: config.ttsSpeed,
        recording: Boolean(activeStt),
        speaking: ttsHasActiveWork(),
        lastConvId,
      });
      return;

    case "banner":
      showBanner(msg.text || "", { persist: Boolean(msg.persist), ttlMs: Number(msg.ttlMs) || 2600 });
      if (typeof msg.sound === "string" && SOUNDS[msg.sound]) playSound(msg.sound);
      reply({ ok: true });
      return;

    case "host_ready":
      hostReady = msg.ready === true;
      hostCanWait = msg.phase === "working";
      hostPhase = msg.phase;
      broadcast({ event: "phase", phase: hostPhase });
      if (hostReady && deferredConverseGeneration === ttsGeneration && !activeStt && !ttsHasActiveWork()) {
        startStt({ source: "converse" });
      } else if (!hostCanWait) {
        deferredConverseGeneration = null;
      }
      return;

    case "hook_session_start":
      if (msg.convId !== lastConvId) {
        // Codex can initialize the first real thread only after the first
        // submit. Don't drop its pending cue in the startup hook.
        if (lastConvId) pendingVoicePrompt = "";
        rememberConversation(msg);
        stopTts();
      }
      reply({ ok: true });
      return;

    case "hook_pre_invocation":
      rememberConversation(msg);
      stopTts();
      broadcast({ event: "prompt", text: typeof msg.prompt === "string" ? msg.prompt : "" });
      if (pendingVoicePrompt && typeof msg.prompt === "string" &&
          msg.prompt.normalize("NFC").includes(pendingVoicePrompt.normalize("NFC"))) {
        playSound("submit");
        logEvent("Codex submitted a dictated prompt");
      }
      pendingVoicePrompt = "";
      reply({ ok: true });
      return;

    case "hook_stop": {
      rememberConversation(msg);
      const text = typeof msg.text === "string" ? msg.text : "";
      const turnKey = typeof msg.turnKey === "string" ? msg.turnKey : "";
      if (turnKey && turnKey === lastTurnKey) {
        reply({ ok: true, deduped: true });
        return;
      }
      if (turnKey) lastTurnKey = turnKey;
      if (text.trim()) {
        lastSpokenText = text;
        broadcast({ event: "reply", text }); // shown on the phone
        // Never into an open microphone; the phone still shows the reply.
        if (!activeStt) speakText(text, { ignoreEnabled: false, armConverse: msg.armConverse !== false });
      }
      reply({ ok: true });
      return;
    }

    case "shutdown":
      cleanupAndExit(0);
      return;

    default:
      reply({ ok: false, error: "unknown cmd" });
  }
}

try { fs.unlinkSync(sockPath); } catch {}

const server = net.createServer((socket) => {
  let buf = "";
  socket.on("data", (chunk) => {
    buf += chunk.toString("utf8");
    let nl;
    while ((nl = buf.indexOf("\n")) !== -1) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      try {
        handleCommand(JSON.parse(line), socket);
      } catch {}
    }
  });
  socket.on("close", () => {
    const wasSubscriber = subscribers.delete(socket);
    if (wasSubscriber && subscribers.size === 0) {
      cleanupAndExit(0);
    }
  });
  socket.on("error", () => {
    const wasSubscriber = subscribers.delete(socket);
    if (wasSubscriber && subscribers.size === 0) {
      cleanupAndExit(0);
    }
  });
});

function cleanupAndExit(code = 0) {
  // Stopping the engine is not the user cancelling: the dictated words stay.
  try { activeStt?.release(); } catch {}
  try { stopTts(); } catch {}
  try { closeOutput(); } catch {}
  try { server.close(); } catch {}
  try { fs.unlinkSync(sockPath); } catch {}
  process.exit(code);
}

process.on("SIGINT", () => cleanupAndExit(0));
process.on("SIGTERM", () => cleanupAndExit(0));
process.on("SIGHUP", () => cleanupAndExit(0));

server.listen(sockPath, () => {
  try { fs.chmodSync(sockPath, 0o600); } catch {}
  process.stdout.write("READY\n");
});

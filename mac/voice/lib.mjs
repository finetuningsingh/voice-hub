// Speech recognition, spoken commands and PCM buffering for Voice Hub.
// Adapted from @codexstar/pi-listen and PCM Converse v2. See NOTICE.

export const GEMINI_LIVE_WS_URL =
  "wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent";
export const DEFAULT_GEMINI_MODEL = "gemini-3.5-transcribe-live";
export const DEFAULT_GEMINI_MODE = "verbatim";
export const GEMINI_AUDIO_MIME_TYPE = "audio/pcm;rate=16000";
export const GEMINI_PCM_CHUNK_BYTES = 3200; // 100ms @ 16kHz 16-bit mono

export const OPENAI_SPEECH_URL = "https://api.openai.com/v1/audio/speech";
export const PCM_FRAME = {
  encoding: "s16le",
  sampleRateHz: 24000,
  channels: 1,
  bytesPerSample: 2,
};
// 48,000 bytes/sec @ 24kHz mono s16le -> 300ms startup reserve
export const PCM_STARTUP_BUFFER_BYTES = 14400;

export const SPOKEN_SEND_COMMANDS = [
  "pi send",
  "py send",
  "pie send",
  "pai send",
  "green apple",
  "cream apple",
  "pineapple",
  "bingo",
  "zulu",
];

const WORD_TOKEN_RE = /[\p{L}\p{N}]+(?:['’][\p{L}\p{N}]+)*/gu;
const IGNORABLE_COMMAND_FORMATTING_RE = /^[\s\p{P}]*$/u;
const OPENING_WRAPPER_SUFFIX_RE = /["'“‘(\[{]\s*$/u;
const SPOKEN_SEND_COMMAND_SET = new Set(SPOKEN_SEND_COMMANDS);
const SPOKEN_SEND_TOKEN_COUNTS = [
  ...new Set(SPOKEN_SEND_COMMANDS.map((cmd) => cmd.split(" ").length)),
].sort((a, b) => b - a);

/**
 * Strip a terminal spoken-send command from the end of a dictated prompt.
 * Case, whitespace, and punctuation do not carry command meaning; only the
 * terminal lexical token(s) are checked so mid-sentence mentions never trigger.
 */
export function stripTerminalSpokenSendCommand(text) {
  if (!text || typeof text !== "string") return null;
  const tokens = [];
  WORD_TOKEN_RE.lastIndex = 0;
  for (const match of text.matchAll(WORD_TOKEN_RE)) {
    if (match.index === undefined) continue;
    tokens.push({ value: match[0], index: match.index });
  }

  for (const tokenCount of SPOKEN_SEND_TOKEN_COUNTS) {
    if (tokens.length < tokenCount) continue;
    const commandTokens = tokens.slice(-tokenCount);
    const normalizedCommand = commandTokens.map((t) => t.value.toLowerCase()).join(" ");
    if (!SPOKEN_SEND_COMMAND_SET.has(normalizedCommand)) continue;

    let formattingOnly = true;
    for (let i = 1; i < commandTokens.length; i++) {
      const prev = commandTokens[i - 1];
      const curr = commandTokens[i];
      const between = text.slice(prev.index + prev.value.length, curr.index);
      if (!IGNORABLE_COMMAND_FORMATTING_RE.test(between)) {
        formattingOnly = false;
        break;
      }
    }
    const finalToken = commandTokens[commandTokens.length - 1];
    const after = text.slice(finalToken.index + finalToken.value.length);
    if (!formattingOnly || !IGNORABLE_COMMAND_FORMATTING_RE.test(after)) continue;

    const firstToken = commandTokens[0];
    let commandStart = firstToken.index;
    const before = text.slice(0, commandStart);
    const openingWrapper = OPENING_WRAPPER_SUFFIX_RE.exec(before);
    if (openingWrapper && openingWrapper.index !== undefined) {
      commandStart = openingWrapper.index;
    }

    let prompt = text.slice(0, commandStart).trimEnd();
    prompt = prompt.replace(/[,;—–-]+\s*$/, "").trim();
    return {
      prompt,
      command: normalizedCommand,
    };
  }

  return null;
}

/**
 * Backend-gated spoken-send detection. Never fires from interim text.
 */
export function detectSpokenSendCommand(committedTranscript, eligibility) {
  const backendFinal =
    eligibility.backend === "gemini" || eligibility.backend === "openai"
      ? eligibility.authoritativeFinal === true
      : Boolean(eligibility.isFinal && eligibility.speechFinal);
  if (!backendFinal || eligibility.spokenSendAlreadyTriggered) {
    return null;
  }
  return stripTerminalSpokenSendCommand(committedTranscript);
}

// ─── Gemini Live Transcribe Helpers ──────────────────────────────────────────

export function buildGeminiWebSocketUrl(apiKey) {
  const url = new URL(GEMINI_LIVE_WS_URL);
  url.searchParams.set("key", apiKey);
  return url.toString();
}

export function redactApiKey(value, apiKey) {
  let text = String(value ?? "");
  text = text.replace(/([?&]key=)[^&#\s"'<>)}\]]*/giu, "$1[REDACTED]");
  if (apiKey) {
    for (const candidate of new Set([apiKey, encodeURIComponent(apiKey)])) {
      if (candidate) text = text.split(candidate).join("[REDACTED]");
    }
  }
  return text;
}

export function buildGeminiSetupMessage(config = {}) {
  const modelRaw = (config.geminiModel || DEFAULT_GEMINI_MODEL).trim();
  const mode = (config.geminiMode || DEFAULT_GEMINI_MODE).trim().toLowerCase() === "smart"
    ? "SMART"
    : "VERBATIM";
  const langRaw = (config.language || "en").trim();
  const languageCodes = langRaw
    ? [langRaw.toLowerCase() === "en" ? "en-US" : langRaw]
    : [];

  return {
    setup: {
      model: modelRaw.startsWith("models/") ? modelRaw : `models/${modelRaw}`,
      generationConfig: {
        responseModalities: ["TEXT"],
      },
      inputAudioTranscription: {
        languageCodes,
        mode,
      },
    },
  };
}

export function buildGeminiAudioMessage(chunk) {
  return {
    realtimeInput: {
      audio: {
        mimeType: GEMINI_AUDIO_MIME_TYPE,
        data: Buffer.from(chunk).toString("base64"),
      },
    },
  };
}

export function buildGeminiAudioStreamEndMessage() {
  return { realtimeInput: { audioStreamEnd: true } };
}

export function initialGeminiTranscriptState() {
  return { setupComplete: false, interimText: "", finalizedParts: [] };
}

export function reduceGeminiServerMessage(state, message) {
  const setupCompletedNow = !state.setupComplete && message?.setupComplete !== undefined;
  let nextState = {
    ...state,
    setupComplete: state.setupComplete || setupCompletedNow,
    finalizedParts: [...state.finalizedParts],
  };

  if (message?.goAway !== undefined) {
    return {
      state: nextState,
      setupCompletedNow,
      goAway: message.goAway?.timeLeft || "soon",
    };
  }

  const errorMessage = message?.error?.message ?? message?.error?.status;
  if (errorMessage) {
    return { state: nextState, setupCompletedNow, error: String(errorMessage) };
  }

  const serverContent = message?.serverContent;
  const finalizedText = serverContent?.inputTranscription?.text;
  if (typeof finalizedText === "string") {
    const committed = finalizedText.trim();
    if (committed) nextState.finalizedParts.push(committed);
    nextState = { ...nextState, interimText: "" };
    return {
      state: nextState,
      setupCompletedNow,
      transcript: {
        interimText: "",
        finalizedParts: [...nextState.finalizedParts],
        authoritativeFinal: true,
      },
    };
  }

  const interimText = serverContent?.interimInputTranscription?.text;
  if (typeof interimText === "string") {
    nextState = { ...nextState, interimText };
    return {
      state: nextState,
      setupCompletedNow,
      transcript: {
        interimText,
        finalizedParts: [...nextState.finalizedParts],
        authoritativeFinal: false,
      },
    };
  }

  return { state: nextState, setupCompletedNow };
}

export function rechunkPcm(remainder, incoming, flush = false) {
  const prev = remainder || new Uint8Array(0);
  if (flush) {
    return {
      remainder: new Uint8Array(0),
      chunks: prev.byteLength > 0 ? [Uint8Array.from(prev)] : [],
    };
  }
  const combined = new Uint8Array(prev.byteLength + incoming.byteLength);
  combined.set(prev, 0);
  combined.set(incoming, prev.byteLength);

  const chunks = [];
  let offset = 0;
  while (combined.byteLength - offset >= GEMINI_PCM_CHUNK_BYTES) {
    chunks.push(combined.slice(offset, offset + GEMINI_PCM_CHUNK_BYTES));
    offset += GEMINI_PCM_CHUNK_BYTES;
  }
  return {
    remainder: combined.slice(offset),
    chunks,
  };
}

export function joinTranscriptParts(finalizedParts, interimText = "") {
  return [...(finalizedParts || []), (interimText || "").trim()]
    .filter(Boolean)
    .join(" ")
    .replace(/\s+/g, " ")
    .trim();
}

// ─── Speech Cleaning & Chunking (Parity with Pi pcm-converse-v2) ─────────────

export function omitLocationsFromSpeech(text) {
  const withPunctuation = (location, phrase) =>
    phrase + (location.match(/[.!?;,]+$/)?.[0] ?? "");
  return text
    .replace(/```[\s\S]*?```/g, "")
    .replace(/`(https?:\/\/[^`]+)`/g, "link")
    .replace(/`(?:file:\/\/|\/(?:Users|Volumes|home|opt|tmp|var|private)\/)[^`]+`/g, "link")
    .replace(/\[([^\]]+)\]\((?:https?:\/\/|file:\/\/|\/(?:Users|Volumes|home|opt|tmp|var|private)\/)[^)]+\)/g, "$1")
    .replace(/https?:\/\/\S+/g, (loc) => withPunctuation(loc, "link"))
    .replace(/file:\/\/\S+/g, (loc) => withPunctuation(loc, "link"))
    .replace(/\/(?:Users|Volumes|home|opt|tmp|var|private)\/[^\s`<>)\]]+/g, (loc) =>
      withPunctuation(loc, "link"),
    );
}

export function cleanForSpeech(text) {
  if (!text || typeof text !== "string") return "";
  return omitLocationsFromSpeech(text)
    .replace(/`([^`]+)`/g, "$1")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/\*([^*]+)\*/g, "$1")
    .replace(/^#{1,6}\s+/gm, "")
    .replace(/^\s*[-*+]\s+/gm, "")
    .replace(/^\s*\d+\.\s+/gm, "")
    .replace(/\|/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Split speech text into natural multi-sentence chunks so first audio starts
 * immediately (~300-500ms) while later chunks prefetch in parallel.
 */
export function chunkTextForSpeech(text) {
  const cleaned = cleanForSpeech(text);
  const chunks = [];
  let offset = 0;
  while (offset < cleaned.length) {
    // Keep the first request short, then group up to four sentences at a time.
    const isFirst = chunks.length === 0;
    const maxSentences = isFirst ? 2 : 4;
    const maxChunkChars = isFirst ? 340 : 750;
    // One character of lookahead distinguishes a sentence end at the limit
    // from punctuation inside a word. cleanForSpeech has normalized spaces.
    const window = cleaned.slice(offset, offset + maxChunkChars + 1);
    let cut = 0;
    let sentences = 0;
    for (const end of window.matchAll(/[.!?;:](?= |$)/g)) {
      if (end.index >= maxChunkChars) break;
      cut = end.index + 1;
      if (++sentences === maxSentences) break;
    }
    if (!cut) {
      cut = window.length;
      if (cut > maxChunkChars) {
        const space = window.lastIndexOf(" ", maxChunkChars);
        cut = space > 0 ? space : maxChunkChars;
        // An unbroken token can span requests. Keep surrogate pairs together.
        const next = window.charCodeAt(cut);
        if (next >= 0xdc00 && next <= 0xdfff) cut--;
      }
    }
    chunks.push(window.slice(0, cut));
    offset += cut;
    if (cleaned[offset] === " ") offset++;
  }
  return chunks;
}

/**
 * Sanitize dictated text before writing into the Codex prompt so control
 * characters or stray newlines never accidentally trigger early submission.
 */
export function sanitizeForPty(text) {
  if (!text || typeof text !== "string") return "";
  return text
    .replace(/[\r\n\t]+/g, " ")
    .replace(/[\x00-\x1f\x7f]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

// No implicit provider switch if a profile is misspelled or a key is missing.
export function transcriptionKey(backend) {
  switch (backend) {
    case "openai": return "OPENAI_API_KEY";
    case "gemini": return "GEMINI_API_KEY";
    case "deepgram": return "DEEPGRAM_API_KEY";
    default: return null;
  }
}

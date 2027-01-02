---
type: Architecture
title: How Voice Hub works
description: How a paired iPhone exchanges audio, messages and terminal controls with a Mac running Codex.
timestamp: 2027-01-02T00:08:20-05:00
---

# How Voice Hub works

```text
iPhone  ←→  Mac bridge  ←→  Voice engine  ←→  Speech services
                │                │
              tmux  ←→  Terminal wrapper  ←→  Codex CLI
```

## Pairing

On first launch, the Mac creates a random token and a self-signed TLS certificate. The QR code holds the host addresses, port, token and the SHA-256 fingerprint of the certificate. Each phone stores that pairing in its device-local Keychain.

The app opens a TLS WebSocket on port 8790 by default. Its connection delegate checks the server certificate against the saved fingerprint. The Mac checks the token before accepting the WebSocket upgrade. The app retries the last working address first. On each successful connection the Mac supplies its current addresses. Only one phone connection is active at a time.

Treat the code like a password. It remains valid until you stop the bridge and run `./voice-hub reset`. Forgetting the Mac on an individual phone only clears that phone’s pairing.

## Sessions

- [The server](../mac/server.mjs) connects one phone to local voice engines over Unix sockets. The phone selects the session that receives audio and input.
- [The Mac session manager](../mac/codex.mjs) starts Codex in a dedicated tmux server and reads recent conversation metadata from the local Codex database in read-only mode. If that database layout changes, the recent list can be empty.
- [The terminal wrapper](../mac/voice/codexv) starts the [speech engine](../mac/voice/engine.mjs) and runs Codex in a pseudoterminal. Voice Hub binds F12 to the Codex composer for its own sessions. A dictated message is pasted as text and submitted only when the composer is ready. The phone’s **Screen** view lets the user review terminal prompts separately.
- [The hook](../mac/voice/voice-hook.py) forwards the session ID, prompt, and completed reply to the engine for the matching wrapped Codex process.

A disconnected phone can return to a running session. Closing the phone view releases the microphone. Ending the session also stops the corresponding tmux process.

## Audio and reconnects

The [iPhone audio controller](../ios/VoiceHub/AudioIO.swift) keeps its audio engine ready while a session is open. This supports hands-free use after locking the screen. It forwards samples while dictation is active. The phone pauses microphone transmission during playback.

Each binary frame has a four-byte, big-endian sequence number followed by mono, signed 16-bit PCM samples. Control messages use JSON.

| Direction | Sample rate | Sequence number |
| --- | --- | --- |
| iPhone to Mac | 16 kHz | Recording identifier |
| Mac to iPhone | 24 kHz | Playback frame identifier |

The Mac detects speech locally in 16 kHz mono audio and converts it to 24 kHz before sending it to OpenAI. A spoken Send command requires a final transcript. A manual send waits for all pending results, including the last word. If transcription fails, review the draft before sending.

The [phone audio adapter](../mac/voice/phone-io.mjs) retains unplayed audio. On reconnect the phone reports which frames it received and which it played. The engine resends missing frames and waits for the last playback acknowledgment before resuming hands-free input. The phone can buffer about a minute of unacknowledged dictation during a disconnect.

## Data and storage

| Location | What goes there |
| --- | --- |
| iPhone | Pairing in Keychain, recent folders and titles, prompts, replies and audio buffers for the active app |
| Mac | Codex sessions and files, the speech provider keys supplied by your environment, and local bridge data |
| OpenAI | Detected speech for live transcription by default, text for spoken replies and requests made by the Codex CLI |
| Optional Gemini or Deepgram backend | Audio for transcription only when you explicitly select that provider |

The default Mac data directory is `~/.local/share/voice-hub/`. The bridge stores its credentials in `config.json` and `key.pem`, its certificate in `cert.pem`, and its local socket at `link.sock`. The engine can store a diagnostic log and the latest draft in `engine.log` and `last-draft.txt`. Keep the directory private. The phone does not need a copy of the API keys.

[Return to setup](setup.md) · [Project overview](../README.md)

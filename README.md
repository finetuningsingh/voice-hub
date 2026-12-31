<img src="ios/VoiceHub/Assets.xcassets/AppIcon.appiconset/icon.png" width="88" height="88" alt="Voice Hub icon">

# Voice Hub

Talk to Codex on your Mac from a native iPhone app. Pick a project, tap **Talk**, and say “What changed in the last commit? Bingo.” The word **bingo** sends the question. Voice Hub reads the answer aloud and can listen again when the reply finishes.

The Mac runs Codex in a terminal. The iPhone shows the conversation and streams audio over an encrypted connection. You can pick up the same session at your keyboard.

[Installation](docs/setup.md) · [How it works](docs/how-it-works.md) · [MIT license](LICENSE)

## What you need

- A Mac with Xcode, Node.js 24 or newer, Python 3.10 or newer, tmux, OpenSSL and a signed-in Codex CLI. The project was tested with Xcode 27.3 and Codex CLI 0.180.0 on Apple silicon.
- An iPhone running iOS 17 or newer, an Apple account for signing, and the same local network as your Mac.
- `GEMINI_API_KEY` and `OPENAI_API_KEY` exported in the Mac shell. Gemini transcribes your speech and OpenAI synthesizes spoken replies. Both APIs can incur charges.

## Install

```sh
git clone https://github.com/finetuningsingh/voice-hub.git
cd voice-hub
npm ci --ignore-scripts
```

### Voice hook

Run `./voice-hub hooks` to print the Codex hook configuration for this checkout. [Install the three hook entries](docs/setup.md#connect-codex) and review them with `/hooks` in Codex. The hook forwards session events and completed replies to the local voice engine.

### Mac

```sh
./voice-hub check
./voice-hub
```

A **QR code appears in this Terminal window**. Leave the process running. Keep the code private. Anyone with it and network access to the Mac can control your Codex sessions.

### iPhone

1. Open `ios/VoiceHub.xcodeproj` in Xcode. Choose the **VoiceHub** target, your signing team, a unique bundle identifier, and your iPhone. Press **Run**. See [signing and device setup](docs/setup.md#install-on-iphone) for first-time setup.
2. In Voice Hub on the physical iPhone, tap **Scan pairing code** and point the camera at the Mac’s Terminal window. Allow Camera and Local Network access. Once the folder list appears, clear the code from view and keep the Mac process running.
3. Select a folder, allow Microphone access, and wait for **Ready**. Tap **Talk**. End your request with “bingo” or tap **Send**.

Pairing is saved in the iPhone Keychain. After restarting the Mac, run `./voice-hub` again and open the app.

## Controls

| Action | Control |
| --- | --- |
| Keep listening after each reply | Turn on **Hands-free** |
| Silence the current reply | **Stop talking** |
| Stop Codex while it works | **Interrupt** |
| Read the last reply aloud again | **Replay** |
| Type a message instead | **Type** |
| Review an approval prompt or send a waiting draft | **Screen** |
| Release the microphone | Return to the session list |
| Open the current terminal on the Mac | `./voice-hub attach` |
| Detach from the terminal without ending the session | Press Control-B, then D |

## Privacy and access

Voice Hub inherits your Codex approval and sandbox settings. A paired phone can see recent conversation titles, folder names, and terminal output. It can start sessions and act on approval prompts. Run the bridge on a trusted network and keep port 8790 off the public internet.

While a conversation is open, the microphone stays ready for hands-free use. Audio leaves the iPhone during dictation. The Mac forwards that audio to the speech recognition provider and sends reply text to OpenAI for speech. API keys stay on the Mac. See [local storage and network traffic](docs/how-it-works.md#data-and-storage).

If you lose your phone or share the code by mistake, stop the bridge with Control-C, run `./voice-hub reset`, then restart it. This invalidates all previous pairings. [Troubleshooting and recovery](docs/setup.md#troubleshooting) covers the remaining steps.

## Development

Run `npm test` for the Mac tests. In Xcode, choose an iPhone simulator and press Command-U to run the iOS tests. Both test suites run without speech API keys. The optional [live voice test](docs/setup.md#testing) makes paid API calls.

This independent project is distributed under the [MIT license](LICENSE). See [NOTICE](NOTICE) for third-party attribution.

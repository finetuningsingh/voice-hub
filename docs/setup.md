---
type: Guide
title: Install and use Voice Hub
description: Set up the Mac bridge, connect Codex hooks, sign the iPhone app and verify a spoken turn.
timestamp: 2027-01-02T00:08:20-05:00
---

# Install and use Voice Hub

## Prepare the Mac

Install Xcode and the iOS platform support for your phone. On a Mac with Homebrew, install any missing command-line tools.

```sh
brew install node python tmux
brew install --cask codex
```

Run `codex` in a project folder and finish signing in. Open the Voice Hub checkout in Terminal and run `npm ci --ignore-scripts`. The checked-in Xcode project is ready to open.

Make `OPENAI_API_KEY` available to the shell that starts Voice Hub. The Mac uses this key for live dictation and spoken replies. You can use your credential manager or enter the key for this Terminal session using zsh’s hidden input.

```zsh
read -rs 'OPENAI_API_KEY?OpenAI API key (hidden) '
echo
export OPENAI_API_KEY
```

The default transcription model is `gpt-live-transcribe`. For an existing installation, start a new session on the iPhone. You can keep the current app and pairing. Setting `sttBackend` in the Mac data directory’s `voice.json` to `gemini` or `deepgram` explicitly selects another transcription provider and requires its key. No provider switch happens on error.

The bridge starts its own tmux server for voice sessions. If you rotate a key and old sessions keep using the previous value, finish those sessions and start a fresh one. Keep credentials out of the checkout and shell history.

## Connect Codex

Voice Hub uses the Codex `SessionStart`, `UserPromptSubmit` and `Stop` hooks. The generated commands refer to the absolute path of `mac/voice/voice-hook.py`. Review the script before approving it.

Run `./voice-hub hooks` from the checkout. If you already have a hooks file, merge each generated event’s array into the matching array under `hooks`, preserving the entries that are already there. If the file does not exist, this command creates it without overwriting an existing file.

```sh
(
  set -euC
  umask 077
  config_dir="${CODEX_HOME:-$HOME/.codex}"
  mkdir -p "$config_dir"
  ./voice-hub hooks > "$config_dir/hooks.json"
)
```

Start Codex again and open `/hooks`. Review and trust the three entries. If you move the checkout, regenerate their paths. The hook exits without forwarding messages when there is no Voice Hub session.

Run `./voice-hub check`. Once it prints **Ready**, run `./voice-hub`. The QR code appears in the same Terminal window. Keep the Mac awake with its lid open.

## Install on iPhone

1. Open `ios/VoiceHub.xcodeproj` and add your Apple account under **Xcode → Settings → Apple Accounts**.
2. Open the **VoiceHub** app target and choose your team under **Signing & Capabilities**. Replace the sample bundle identifier with a unique one. To keep your signing details out of Git, set `DEVELOPMENT_TEAM` and `APP_BUNDLE_ID` in the ignored file `ios/Local.xcconfig`.
3. Connect your unlocked iPhone with a data cable and approve **Trust**. For wireless pairing in Xcode 27, open **Xcode → Open Developer Tool → Device Hub**, choose **Pair Nearby Device** under **+**, and follow the prompts on the devices.
4. On your iPhone, open **Settings → Privacy & Security → Developer Mode**. If required, enable it, restart and confirm on the phone. For wireless pairing, check **Other Devices** on this page for your Mac.
5. Select the iPhone as the destination in Xcode and press Command-R. If iOS blocks the build, verify your developer identity under **Settings → General → VPN & Device Management**, then run the app again.

For a free Personal Team build, plan to refresh the signing profile weekly. Install over the existing app with the same bundle identifier.

## Pair and talk

Xcode pairs the devices for installation. Voice Hub separately uses a QR code to connect the app to the Mac service. Use the phone’s camera for this step.

Open Voice Hub, tap **Scan pairing code**, and scan the code in Terminal. Grant Local Network access. When the list of folders appears, clear the code from the Terminal window with Command-K. Keep the process running.

Choose a folder you already use with Codex. If Codex asks to trust the folder, review that request on **Screen**. Wait for **Ready**, tap **Talk** and ask “What is seven plus five? Bingo.” You should hear the answer and see **Listening** again if hands-free mode is on. Return to the list to stop the microphone.

## Network and voice settings

Home Wi-Fi works directly. For access away from home, you can use Tailscale on both devices. Connect it before starting the Mac process, then open Voice Hub while still at home to refresh the addresses. Keep the bridge off the public internet.

The Mac uses `~/.local/share/voice-hub/` by default. You can create a separate `voice.json` there to set the voice or speed for new sessions. For example, the following settings use the bundled defaults.

```json
{
  "ttsVoice": "marin",
  "ttsSpeed": 1.1
}
```

The pairing secret lives in `config.json`. Keep that file private. Use `./voice-hub reset` after stopping the bridge if you need to revoke access.

## Troubleshooting

| Symptom | What to check |
| --- | --- |
| No QR code | Run `./voice-hub` directly in a large Terminal window. Output redirection hides the code. |
| Port 8790 in use | Find the original bridge window. Stop it before starting another copy. |
| Looking for your Mac | Allow Local Network for Voice Hub. Check that both devices are on the same network, the Mac is awake and the bridge is running. Guest Wi-Fi may isolate devices. |
| A different computer answered or the code changed | Verify the Mac. Tap the QR icon, select **Forget and pair again**, and scan the current code. |
| Codex is starting | Open **Screen** and check for sign-in or a folder trust prompt. |
| The message stayed in the prompt | Review the draft on **Screen**. Press Return there if you want to submit it. |
| Text in the terminal, no spoken answer | Check `./voice-hub check`, the approved Codex hooks, the API keys and the account’s available credit. |
| App stops opening | Check signing in Xcode and reinstall over the existing copy. |

## Testing

The default tests run locally. The Mac tests use a temporary server and simulated voice sessions.

```sh
npm test
xcrun simctl list devices available
```

Run Command-U in Xcode, or set `SIMULATOR_ID` to the identifier of an available iPhone simulator and run the following command.

```sh
xcodebuild test -project ios/VoiceHub.xcodeproj -scheme VoiceHub \
  -destination "platform=iOS Simulator,id=$SIMULATOR_ID" \
  -parallel-testing-enabled NO
```

For an optional test with real service calls, use a dedicated simulator and an existing, non-sensitive folder that you trust in Codex. This test opens a real Codex session and incurs speech API usage. It uses a synthesized question, a temporary local bridge and a separate simulator app identifier.

```sh
FOLDER="$PWD" ./ios/live-test.sh "$SIMULATOR_ID"
```

If you change `ios/project.yml`, run `xcodegen generate` in `ios/` and commit the generated project alongside the change.

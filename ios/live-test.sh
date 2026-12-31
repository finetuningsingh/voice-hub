#!/bin/sh
# Optional paid smoke test. The simulator uses synthesized speech and a
# disposable loopback bridge. Supply a trusted, non-sensitive working folder.
set -eu
: "${FOLDER:?Set FOLDER to a trusted absolute path for a real Codex session}"
case "$FOLDER" in /*) test -d "$FOLDER" ;; *) echo 'FOLDER must be an absolute path' >&2; exit 1 ;; esac
cd "$(dirname "$0")"
device=${1:-$(xcrun simctl list devices available | sed -nE 's/.*iPhone.*\(([0-9A-F-]{36})\).*/\1/p' | head -1)}
[ -n "$device" ] || { echo "Create an iPhone simulator in Xcode first." >&2; exit 1; }
../voice-hub check
umask 077
work=$(mktemp -d /tmp/voice-hub-XXXXXX)
export VOICE_HUB_HOME="$work/state" VOICE_HUB_TMUX="${work##*/}"
cleanup() {
    tmux -L "$VOICE_HUB_TMUX" kill-server 2>/dev/null || true
    case "$work" in /tmp/voice-hub-??????) rm -rf -- "$work" ;; esac
}
trap cleanup EXIT
trap 'exit 1' INT TERM

say -o "$work/q.aiff" "What is seven plus five? Answer in one short sentence. Bingo."
afconvert -f WAVE -d LEI16@16000 -c 1 "$work/q.aiff" "$work/q.wav"
xcrun simctl bootstatus "$device" -b > /dev/null
xcodebuild build -quiet -project VoiceHub.xcodeproj -scheme VoiceHub -derivedDataPath build \
    -configuration Debug -destination "id=$device" APP_BUNDLE_ID=com.example.voicehub.livetest
app=build/Build/Products/Debug-iphonesimulator/VoiceHub.app
bundle=$(plutil -extract CFBundleIdentifier raw -o - "$app/Info.plist")
xcrun simctl install "$device" "$app"
xcrun simctl privacy "$device" grant microphone "$bundle"
node --input-type=module - "$device" "$bundle" "$work/q.wav" <<'NODE'
import { spawn, spawnSync } from "node:child_process";
import { createInterface } from "node:readline";
import { startServer } from "../mac/server.mjs";
import { openState, pairingLink } from "../mac/state.mjs";

const [device, bundle, audio] = process.argv.slice(2);
const state = openState();
state.config.port = 0;
const host = "127.0.0.1";
const server = await startServer({ state, host });
const link = pairingLink({ hosts: [host], port: server.port, token: state.config.token, fingerprint: state.fingerprint });
const child = spawn("xcrun", ["simctl", "launch", "--terminate-running-process", "--console-pty", device, bundle], {
  env: { ...process.env, SIMCTL_CHILD_PAIR_LINK: link, SIMCTL_CHILD_MIC_FILE: audio, SIMCTL_CHILD_AUTOPILOT: process.env.FOLDER },
  stdio: ["ignore", "pipe", "inherit"],
});
let answer = false, reopened = false;
const timeout = setTimeout(() => child.kill(), 90_000);
try {
  for await (const line of createInterface({ input: child.stdout })) {
    if (/AUTOPILOT reply:.*(12|twelve)/i.test(line)) answer = true;
    if (line.includes("AUTOPILOT microphone reopened")) { reopened = true; break; }
  }
} finally {
  clearTimeout(timeout);
  spawnSync("xcrun", ["simctl", "terminate", device, bundle], { stdio: "ignore" });
  child.kill();
  await server.close();
}
if (!answer || !reopened) {
  console.error("FAIL", { answer, reopened });
  process.exitCode = 1;
} else console.log("PASS");
NODE

import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import qrcode from "qrcode-terminal";
import { TMUX_SOCKET, listSessions } from "./codex.mjs";
import { transcriptionKey } from "./voice/lib.mjs";
import { startServer } from "./server.mjs";
import { macHosts, openState, pairingLink } from "./state.mjs";

const HELP = `voice-hub            start the Mac side and show the pairing code
voice-hub attach     open a running phone session in this Terminal
voice-hub reset      make a new pairing code, so phones paired before stop working
voice-hub hooks      print the Codex hooks for this checkout
voice-hub check      check this Mac's setup`;

const have = (command) => spawnSync("/usr/bin/which", [command]).status === 0;
const events = ["SessionStart", "UserPromptSubmit", "Stop"];
const hookPath = fileURLToPath(new URL("./voice/voice-hook.py", import.meta.url));
const hookCommand = "python3 '" + hookPath.replaceAll("'", "'\\''") + "'";

function hookConfig() {
  const group = { hooks: [{ type: "command", command: hookCommand, timeout: 3 }] };
  return { hooks: Object.fromEntries(events.map((event) => [event, [group]])) };
}

function configuredBackend() {
  const dir = process.env.VOICE_HUB_HOME || path.join(os.homedir(), ".local/share/voice-hub");
  const read = file => {
    try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch { return {}; }
  };
  const args = read(path.join(dir, "config.json")).codexArgs;
  const index = Array.isArray(args) ? args.lastIndexOf("--voice-backend") : -1;
  if (index >= 0) return args[index + 1];
  return read(path.join(dir, "voice.json")).sttBackend ?? "openai";
}

function problems() {
  const found = [];
  if (Number(process.versions.node.split(".")[0]) < 24) found.push("Node 24 or later is needed: brew install node");
  if (!have("codex")) found.push("Codex CLI is missing: brew install --cask codex");
  if (!have("tmux")) found.push("tmux is missing: brew install tmux");
  if (spawnSync("python3", ["-c", "import sys; sys.exit(sys.version_info < (3, 10))"]).status !== 0) {
    found.push("Install Python 3.10 or later with brew install python");
  }
  const sttKey = transcriptionKey(configuredBackend());
  if (!sttKey) found.push("Unknown voice backend. Choose openai, gemini or deepgram.");
  const required = new Map([["OPENAI_API_KEY", "spoken replies"]]);
  if (sttKey) required.set(sttKey, sttKey === "OPENAI_API_KEY" ? "dictation and spoken replies" : "dictation");
  for (const [name, use] of required) {
    if (!process.env[name]?.trim()) found.push(`${name} is missing from your environment (${use})`);
  }
  const hooks = path.join(process.env.CODEX_HOME || path.join(os.homedir(), ".codex"), "hooks.json");
  try {
    const config = JSON.parse(fs.readFileSync(hooks, "utf8"));
    for (const event of events) {
      const installed = config.hooks?.[event]?.some((group) =>
        group.hooks?.some((h) => h.type === "command" && h.command === hookCommand));
      if (!installed) found.push(`Add the ${event} hook from ./voice-hub hooks to ${hooks}`);
    }
  } catch {
    found.push(`Cannot read Codex hooks at ${hooks}. See "Voice hook" in README.md`);
  }
  return found;
}

const isRunning = (socketPath) => new Promise((resolve) => {
  const probe = net.connect(socketPath, () => { probe.destroy(); resolve(true); });
  probe.on("error", () => resolve(false));
});

const command = process.argv[2] ?? "start";
if (command === "attach") {
  const sessions = await listSessions();
  const id = process.argv[3] ?? sessions[0]?.id;
  if (!id) { console.error("No phone session is running."); process.exit(1); }
  process.exit(spawnSync("tmux", ["-L", TMUX_SOCKET, "attach", "-t", `=${id}`], { stdio: "inherit" }).status ?? 1);
} else if (command === "hooks") {
  console.log(JSON.stringify(hookConfig(), null, 2));
} else if (command === "check") {
  const found = problems();
  console.log(found.length ? found.map((p) => `✗ ${p}`).join("\n") : "✓ Ready");
  process.exit(found.length ? 1 : 0);
} else if (command === "reset") {
  const state = openState();
  if (await isRunning(state.linkPath)) {
    console.error("Stop Voice Hub first (Control-C in its window). Until then the old code still works.");
    process.exit(1);
  }
  state.resetToken();
  console.log("New pairing code created. Start Voice Hub and scan it on your iPhone.");
} else if (command === "start") {
  const found = problems();
  if (found.length) { console.error(found.map((p) => `✗ ${p}`).join("\n")); process.exit(1); }
  const state = openState();
  const log = (text) => console.log(`${new Date().toLocaleTimeString()}  ${text}`);
  let server;
  try {
    server = await startServer({ state, log });
  } catch (error) {
    if (error.code !== "EADDRINUSE") throw error;
    console.error(`Port ${state.config.port} is in use. Voice Hub may already be running.`);
    process.exit(1);
  }
  spawn("/usr/bin/caffeinate", ["-i", "-s", "-w", String(process.pid)], { stdio: "ignore" }).unref(); // stay awake
  const { hosts, tailscale } = await macHosts();
  const link = pairingLink({ hosts, port: server.port, token: state.config.token, fingerprint: state.fingerprint });
  // The code is a password: keep it out of redirected output and logs.
  if (process.stdout.isTTY) {
    console.log("Keep this QR code private. It grants access to Codex on this Mac.");
    qrcode.generate(link, { small: true }, (code) => console.log(code));
    console.log("Open Voice Hub on your iPhone and tap Scan pairing code. Already paired? Just open the app.\n");
  }
  console.log(tailscale
    ? "Tailscale is on, so your iPhone can connect from anywhere."
    : "Tailscale is off, so your iPhone has to be on the same Wi-Fi. Turn Tailscale on at both ends to use it elsewhere.");
  console.log("Keep this window open. Press Control-C to disconnect the phone. Codex sessions keep running.\n");
  const stop = async () => { await server.close(); process.exit(0); };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
} else {
  console.log(HELP);
  process.exit(command === "help" || command === "--help" ? 0 : 1);
}

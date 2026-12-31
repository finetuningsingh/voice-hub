// Codex sessions: one tmux session each, so a session outlives this server and
// can be opened in Terminal with `./voice-hub attach`.
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const run = promisify(execFile);
const WRAPPER = fileURLToPath(new URL("./voice/codexv", import.meta.url));
export const TMUX_SOCKET = process.env.VOICE_HUB_TMUX || "voice-hub";
const tmux = (...args) => run("tmux", ["-L", TMUX_SOCKET, "-f", "/dev/null", ...args], { encoding: "utf8" });
const quote = (text) => `'${String(text).replaceAll("'", `'\\''`)}'`;

export const KEYS = {
  up: "Up", down: "Down", left: "Left", right: "Right", enter: "Enter",
  esc: "Escape", tab: "Tab", space: "Space", backspace: "BSpace", interrupt: "C-c",
};

export async function startSession({ cwd, title, resume, state, wrapper = WRAPPER }) {
  if (!path.isAbsolute(cwd) || !fs.statSync(cwd, { throwIfNoEntry: false })?.isDirectory()) {
    throw new Error("That folder does not exist on the Mac");
  }
  if (resume && !/^[0-9a-f-]{36}$/i.test(resume)) throw new Error("Invalid conversation id");
  const id = `cp-${randomBytes(4).toString("hex")}`;
  const env = {
    VOICE_HUB_LINK: state.linkPath,
    VOICE_HUB_SESSION: id,
    VOICE_HUB_HOME: state.dir,
  };
  const args = [...state.config.codexArgs, ...(resume ? ["resume", resume] : [])];
  // A login shell gives Codex the same PATH and keys as a Terminal window.
  const command = `exec ${[wrapper, ...args].map(quote).join(" ")}`;
  await tmux(
    "new-session", "-d", "-s", id, "-x", "100", "-y", "40", "-c", cwd,
    ...Object.entries(env).flatMap(([k, v]) => ["-e", `${k}=${v}`]),
    `${process.env.SHELL || "/bin/zsh"} -lic ${quote(command)}`,
    ";", "set-option", "-t", id, "remain-on-exit", "failed", // keep a startup error readable
    ";", "set-option", "-t", id, "status", "off",
    ";", "set-option", "-t", id, "mouse", "on",
    ";", "set-option", "-t", id, "@title", title || path.basename(cwd),
    ";", "set-option", "-s", "escape-time", "0",
  );
  return id;
}

export async function listSessions() {
  try {
    const { stdout } = await tmux("list-panes", "-a", "-F",
      "#{session_name}\t#{session_created}\t#{pane_dead}\t#{pane_start_path}\t#{@title}");
    return stdout.trim().split("\n").filter(Boolean).map((line) => {
      const [id, created, dead, cwd, ...title] = line.split("\t");
      return { id, created: Number(created), exited: dead === "1", cwd, title: title.join(" ") };
    }).sort((a, b) => b.created - a.created);
  } catch {
    return []; // no tmux server means no sessions
  }
}

export const endSession = (id) => tmux("kill-session", "-t", `=${id}`);
export const readScreen = async (id) => (await tmux("capture-pane", "-p", "-t", `=${id}:`)).stdout.trimEnd();

export async function pressKey(id, key) {
  if (!Object.hasOwn(KEYS, key)) throw new Error("Unknown key");
  await tmux("send-keys", "-t", `=${id}:`, KEYS[key]);
}

// Conversations a person had, newest first. Automated `codex exec` runs are left out.
export function recentThreads(codexHome = process.env.CODEX_HOME || path.join(os.homedir(), ".codex"), limit = 40) {
  let db;
  try {
    const newest = fs.readdirSync(codexHome)
      .filter((name) => /^state_\d+\.sqlite$/.test(name))
      .sort((a, b) => parseInt(b.slice(6)) - parseInt(a.slice(6)))[0];
    db = new DatabaseSync(path.join(codexHome, newest), { readOnly: true });
    return db.prepare(`SELECT id, cwd, updated_at AS updated,
        substr(COALESCE(NULLIF(name, ''), NULLIF(title, ''), first_user_message), 1, 120) AS title
      FROM threads WHERE archived = 0 AND thread_source = 'user' AND source IN ('cli', 'vscode')
      ORDER BY updated_at DESC LIMIT ?`).all(limit).map((row) => ({ ...row, title: row.title.replace(/\s+/g, " ") }));
  } catch {
    return []; // the layout belongs to Codex and may change; starting a new session still works
  } finally {
    db?.close();
  }
}

export function recentFolders(threads) {
  // The home folder comes last, so there is a choice before the first conversation.
  const recent = [...new Set(threads.map((t) => t.cwd))].filter((dir) => fs.existsSync(dir));
  return [...new Set([...recent.slice(0, 8), os.homedir()])];
}

import assert from "node:assert/strict";
import { once } from "node:events";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import WebSocket from "ws";
import { startServer } from "../server.mjs";
import { openState, pairingLink } from "../state.mjs";

let dir, state, server;
const sessions = [{ id: "cp-a", cwd: "/tmp", title: "a", created: 1, exited: false }];
const backend = {
  listSessions: async () => sessions, recentThreads: () => [], recentFolders: () => ["/tmp"],
  readScreen: async () => "screen", pressKey: async (_id, key) => { if (key !== "enter") throw new Error("Unknown key"); },
};

before(async () => {
  dir = fs.mkdtempSync(path.join("/tmp", "cpt-"));
  state = openState(dir);
  state.config.port = 0;
  server = await startServer({ state, host: "127.0.0.1", backend });
});
after(async () => { await server.close(); fs.rmSync(dir, { recursive: true }); });

function phone(token = state.config.token) {
  const ws = new WebSocket(`wss://127.0.0.1:${server.port}`, { rejectUnauthorized: false, headers: { Authorization: `Bearer ${token}` } });
  const inbox = [];
  const waiting = [];
  ws.on("message", (data, binary) => {
    inbox.push(binary ? { t: "audio", id: data.readUInt32BE(0), pcm: data.subarray(4) } : JSON.parse(data));
    for (const check of [...waiting]) check();
  });
  const next = (t, where = () => true) => new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`no ${t} message; got ${JSON.stringify(inbox)}`)), 3000);
    const check = () => {
      const i = inbox.findIndex((m) => m.t === t && where(m));
      if (i < 0) return;
      clearTimeout(timer);
      waiting.splice(waiting.indexOf(check), 1);
      resolve(inbox.splice(i, 1)[0]);
    };
    waiting.push(check);
    check();
  });
  return { ws, next, send: (m) => ws.send(JSON.stringify(m)) };
}

// Stands in for one voice engine: its own socket plus its link to the server.
async function engine(id) {
  const socketPath = path.join(dir, `${id}.sock`);
  const commands = [];
  let control;
  const own = net.createServer((s) => { control = s; s.on("data", (d) => commands.push(...d.toString().trim().split("\n").map(JSON.parse))); });
  await new Promise((r) => own.listen(socketPath, r));
  const link = net.connect(state.linkPath);
  const received = [];
  link.on("data", (d) => received.push(...d.toString().trim().split("\n").map(JSON.parse)));
  link.write(JSON.stringify({ op: "register", session: id, engine: socketPath }) + "\n");
  const until = async (find) => { for (let i = 0; i < 100; i++) { if (find()) return find(); await new Promise((r) => setTimeout(r, 20)); } throw new Error("timed out"); };
  await until(() => commands.some((c) => c.cmd === "subscribe"));
  return {
    commands, received, until,
    say: (m) => link.write(JSON.stringify(m) + "\n"),
    event: (m) => control.write(JSON.stringify(m) + "\n"),
    close: () => { link.destroy(); own.close(); control.destroy(); },
  };
}

test("a wrong token is refused", async () => {
  const { ws } = phone("wrong");
  const [error] = await once(ws, "error");
  assert.match(error.message, /401/);
});

test("the pairing secret stays private and stable across restarts", () => {
  assert.equal(fs.statSync(path.join(dir, "config.json")).mode & 0o777, 0o600);
  assert.equal(fs.statSync(path.join(dir, "key.pem")).mode & 0o777, 0o600);
  const again = openState(dir);
  assert.deepEqual(again.config.codexArgs, ["--voice-converse"]);
  assert.equal(again.config.token, state.config.token);
  assert.equal(again.fingerprint, state.fingerprint);
  const link = new URL(pairingLink({ hosts: ["m.local", "192.0.2.1"], port: 1, token: "t", fingerprint: "f" }));
  assert.equal(link.protocol, "voicehub:");
  assert.equal(link.searchParams.get("h"), "m.local,192.0.2.1");
});

test("audio, text and commands reach the selected session and come back", async () => {
  const e = await engine("cp-a");
  const p = phone();
  await p.next("hello");
  p.send({ t: "open", session: "cp-a", epoch: "x", have: 4, played: 2 });
  assert.deepEqual(await e.until(() => e.received.find((m) => m.op === "attach")), { op: "attach", epoch: "x", have: 4, played: 2 });

  e.say({ op: "pcm", id: 7, data: Buffer.from("abcd").toString("base64") });
  const audio = await p.next("audio");
  assert.equal(audio.id, 7);
  assert.equal(audio.pcm.toString(), "abcd");
  p.send({ t: "played", id: 7, epoch: "x" });
  await e.until(() => e.received.find((m) => m.op === "played" && m.id === 7));

  e.say({ op: "mic", on: true, rec: 3 });
  assert.deepEqual(await p.next("mic"), { t: "mic", session: "cp-a", on: true, rec: 3 });
  p.ws.send(Buffer.concat([Buffer.from([0, 0, 0, 3]), Buffer.from("pcm!")]));
  const mic = await e.until(() => e.received.find((m) => m.op === "mic"));
  assert.deepEqual([mic.rec, Buffer.from(mic.data, "base64").toString()], [3, "pcm!"]);

  e.event({ event: "reply", text: "done" });
  assert.equal((await p.next("view", (m) => m.reply)).reply, "done");
  p.send({ t: "cmd", cmd: "shutdown" }); // not a phone command
  p.send({ t: "cmd", cmd: "stt_submit" });
  p.send({ t: "text", text: "hi" });
  await e.until(() => e.commands.find((c) => c.cmd === "phone_text" && c.text === "hi"));
  assert.deepEqual(e.commands.map((c) => c.cmd), ["subscribe", "stt_submit", "phone_text"]);

  p.send({ t: "key", session: "cp-a", key: "rm" });
  assert.equal((await p.next("error")).text, "Unknown key");
  p.send({ t: "open", session: "cp-gone" });
  assert.equal((await p.next("gone")).session, "cp-gone");

  // A dropped connection leaves a recording running. Going back ends it.
  e.event({ event: "state", recording: true });
  await p.next("view", (m) => m.recording);
  p.ws.terminate();
  await e.until(() => e.received.find((m) => m.op === "detach"));
  assert.equal(e.commands.some((c) => c.cmd === "stt_stop"), false);
  const back = phone();
  await back.next("hello");
  back.send({ t: "open", session: "cp-a" });
  await back.next("view", (m) => m.recording);
  back.send({ t: "close" });
  await e.until(() => e.commands.find((c) => c.cmd === "stt_stop"));
  back.ws.terminate();
  e.close();
});

test("a new connection replaces a stale one", async () => {
  const first = phone();
  await first.next("hello");
  const closed = once(first.ws, "close");
  const second = phone();
  await second.next("hello");
  assert.equal((await closed)[0], 4001);
  second.send({ t: "list" });
  assert.deepEqual((await second.next("recent")).folders, ["/tmp"]);
  second.ws.terminate();
});

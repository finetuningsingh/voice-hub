// Relays between one iPhone (TLS WebSocket) and the voice engines (Unix socket).
//
// Phone audio frames are binary: a 4-byte big-endian number, then mono s16le PCM.
// Up: recording number + 16 kHz. Down: frame number + 24 kHz. All else is JSON.
import fs from "node:fs";
import https from "node:https";
import net from "node:net";
import { WebSocketServer } from "ws";
import * as codex from "./codex.mjs";
import { macHosts, tokenMatches } from "./state.mjs";

const COMMANDS = new Set(["stt_toggle", "stt_stop", "stt_submit", "stt_cancel",
  "tts_stop", "tts_replay", "toggle_tts", "toggle_converse"]);
const MIC_FRAME_LIMIT = 64 * 1024;
const REPLACED = 4001; // close code: another iPhone took over

function lines(socket, onMessage) {
  let buffer = "";
  socket.setEncoding("utf8");
  socket.on("data", (chunk) => {
    buffer += chunk;
    const parts = buffer.split("\n");
    buffer = parts.pop();
    for (const part of parts) if (part) onMessage(JSON.parse(part));
  });
}

export async function startServer({ state, host, log = () => {}, backend = codex }) {
  const engines = new Map(); // session id -> { link, control, view }
  let phone = null;
  let selected = null;       // the session whose audio the phone carries
  let navigation = 0;        // a newer choice on the phone cancels one still being looked up

  const tell = (message) => { if (phone?.readyState === 1) phone.send(JSON.stringify(message)); };

  async function sendSessions() {
    const sessions = await backend.listSessions();
    tell({ t: "sessions", sessions: sessions.map((s) => ({ ...s, ready: engines.has(s.id) })) });
  }

  // ── Engines ──

  function showView(id) {
    const view = engines.get(id)?.view;
    if (view) tell({ t: "view", session: id, ...view });
  }

  function followEngine(id, engine, socketPath, attempt = 0) {
    // The engine registers a moment before its own socket accepts connections.
    const control = net.connect(socketPath);
    control.on("connect", () => {
      engine.control = control;
      control.write('{"cmd":"subscribe"}\n');
    });
    lines(control, (event) => {
      const { view } = engine;
      switch (event.event) {
        case "state":
          Object.assign(view, { recording: event.recording, speaking: event.speaking, converse: event.converse, tts: event.ttsEnabled });
          if (!event.recording) view.live = "";
          break;
        // starting, idle, done, working, blocked or error, as Codex reports it
        case "phase": view.phase = event.phase; break;
        case "live_text": view.live = event.text; break;
        case "prompt": Object.assign(view, { prompt: event.text, reply: "", draft: "" }); break;
        case "reply": view.reply = event.text; break;
        case "inject":
        case "preserve_live": view.live = ""; view.draft = event.submit ? "" : event.text; break;
        case "draft": view.draft = event.text; break;
        case "banner":
          if (!event.persist && event.text && selected === id) tell({ t: "banner", text: event.text });
          return;
        default: return;
      }
      if (selected === id) showView(id);
    });
    control.on("error", () => {});
    control.on("close", () => {
      const wasConnected = engine.control === control;
      engine.control = null;
      if (!wasConnected && attempt < 50 && engines.get(id) === engine) {
        setTimeout(followEngine, 100, id, engine, socketPath, attempt + 1);
      }
    });
  }

  const linkServer = net.createServer((link) => {
    let id = null;
    let engine = null;
    lines(link, (message) => {
      if (message.op === "register") {
        id = message.session;
        engine = { link, control: null, view: { phase: "starting", recording: false, speaking: false, converse: false, tts: false, live: "", draft: "", prompt: "", reply: "" } };
        engines.set(id, engine);
        log(`Session ${id} is ready`);
        followEngine(id, engine, message.engine);
        if (selected === id) link.write(JSON.stringify({ op: "attach" }) + "\n");
        void sendSessions();
        return;
      }
      if (selected !== id || !phone) return;
      if (message.op === "pcm") {
        const pcm = Buffer.from(message.data, "base64");
        const frame = Buffer.allocUnsafe(4 + pcm.length);
        frame.writeUInt32BE(message.id);
        pcm.copy(frame, 4);
        if (phone.readyState === 1) phone.send(frame);
      } else {
        const { op, ...rest } = message;
        tell({ t: op, session: id, ...rest });
      }
    });
    link.on("error", () => {});
    link.on("close", () => {
      if (!id || engines.get(id)?.link !== link) return;
      engines.get(id).control?.destroy();
      engines.delete(id);
      log(`Session ${id} disconnected`);
      setTimeout(sendSessions, 300); // after tmux has noticed the exit
    });
  });

  // ── Phone ──

  const toEngine = (id, message) => engines.get(id)?.link.write(JSON.stringify(message) + "\n");
  const command = (id, message) => engines.get(id)?.control?.write(JSON.stringify(message) + "\n");

  // The connection dropped. A recording goes on: the phone keeps the speech.
  function detach() {
    if (selected) toEngine(selected, { op: "detach" });
    selected = null;
    navigation++;
  }

  // The person went elsewhere. A recording ends and its words stay as a draft.
  function select(id, resume = {}) {
    if (selected && selected !== id && engines.get(selected)?.view.recording) command(selected, { cmd: "stt_stop" });
    if (selected !== id) detach();
    selected = id;
    if (!id) return;
    toEngine(id, { op: "attach", epoch: resume.epoch, have: resume.have, played: resume.played });
    showView(id);
  }

  const handlers = {
    list: async (_m, reply) => {
      const threads = backend.recentThreads();
      reply({ t: "recent", threads, folders: backend.recentFolders(threads) });
      await sendSessions();
    },
    start: async (m, reply) => {
      const turn = ++navigation;
      const id = await backend.startSession({ cwd: m.cwd, title: m.title, resume: m.resume, state });
      log(`Started ${id} in ${m.cwd}`);
      if (turn === navigation) {
        select(id);
        reply({ t: "started", session: id });
      }
      await sendSessions();
    },
    open: async (m, reply) => {
      const turn = ++navigation;
      const known = (await backend.listSessions()).some((s) => s.id === m.session);
      if (turn !== navigation) return;
      if (!known) return reply({ t: "gone", session: m.session });
      select(m.session, m);
    },
    close: async () => { navigation++; select(null); },
    end: async (m) => {
      if (selected === m.session) select(null);
      await backend.endSession(m.session);
      await sendSessions();
    },
    cmd: async (m) => { if (COMMANDS.has(m.cmd) && selected) command(selected, { cmd: m.cmd }); },
    text: async (m) => { if (selected) command(selected, { cmd: "phone_text", text: m.text }); },
    played: async (m) => { if (selected) toEngine(selected, { op: "played", id: m.id, epoch: m.epoch }); },
    micError: async (m) => { if (selected) toEngine(selected, { op: "micError", rec: m.rec, error: m.error }); },
    screen: async (m, reply) => reply({ t: "screen", session: m.session, text: await backend.readScreen(m.session) }),
    key: async (m, reply) => {
      // The terminal ignores most keys during dictation. End it and keep the words.
      const engine = engines.get(m.session);
      if (engine?.view.recording) {
        command(m.session, { cmd: "stt_stop" });
        for (let i = 0; i < 20 && engine.view.recording; i++) await new Promise((resolve) => setTimeout(resolve, 100));
      }
      await backend.pressKey(m.session, m.key);
      await new Promise((resolve) => setTimeout(resolve, 150)); // let the terminal redraw
      reply({ t: "screen", session: m.session, text: await backend.readScreen(m.session) });
    },
  };

  const web = https.createServer(state.tls, (_request, response) => response.writeHead(404).end());
  const sockets = new WebSocketServer({ noServer: true, maxPayload: 256 * 1024, perMessageDeflate: false });
  web.on("upgrade", (request, socket, head) => {
    if (!tokenMatches(request.headers.authorization, state.config.token)) {
      socket.end("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n");
      return;
    }
    sockets.handleUpgrade(request, socket, head, (ws) => {
      // The newest connection wins: after a network change the old one can
      // look alive for a while.
      const old = phone;
      if (old) {
        detach();
        old.close(REPLACED);
        setTimeout(() => old.terminate(), 1000).unref();
      }
      phone = ws;
      ws.isAlive = true;
      log("iPhone connected");
      ws.on("pong", () => { ws.isAlive = true; });
      ws.on("message", (data, isBinary) => {
        if (ws !== phone) return;
        ws.isAlive = true;
        if (isBinary) {
          if (!selected || data.length <= 4 || data.length > MIC_FRAME_LIMIT) return;
          toEngine(selected, { op: "mic", rec: data.readUInt32BE(0), data: data.subarray(4).toString("base64") });
          return;
        }
        let message;
        try { message = JSON.parse(data); } catch { return; }
        const handler = Object.hasOwn(handlers, message?.t) ? handlers[message.t] : null;
        const reply = (answer) => { if (ws === phone) tell(answer); };
        handler?.(message, reply).catch((error) => {
          log(`${message.t} failed: ${error.message}`);
          reply({ t: "error", text: error.message });
        });
      });
      ws.on("error", () => {});
      ws.on("close", () => {
        if (ws !== phone) return;
        detach();
        phone = null;
        log("iPhone disconnected");
      });
      tell({ t: "hello" }); // at once: the phone gives up on an address that stays silent
      void macHosts().then(({ hosts }) => { if (ws === phone) tell({ t: "hosts", hosts }); });
    });
  });
  const heartbeat = setInterval(() => {
    if (!phone) return;
    if (!phone.isAlive) return phone.terminate();
    phone.isAlive = false;
    phone.ping();
  }, 10_000);

  // Port first: a second copy must fail here, before it takes over the socket.
  await new Promise((resolve, reject) => web.once("error", reject).listen(state.config.port, host, resolve));
  fs.rmSync(state.linkPath, { force: true });
  await new Promise((resolve, reject) => linkServer.once("error", reject).listen(state.linkPath, resolve));
  fs.chmodSync(state.linkPath, 0o600);
  return {
    port: web.address().port,
    async close() {
      clearInterval(heartbeat);
      phone?.terminate();
      for (const { link, control } of engines.values()) { control?.destroy(); link.destroy(); }
      linkServer.close();
      web.closeAllConnections();
      await new Promise((resolve) => web.close(resolve));
    },
  };
}

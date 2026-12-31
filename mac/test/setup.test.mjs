import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../../", import.meta.url));

test("hook preview covers the three voice events without changing Codex settings", (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "voice-hub-hooks-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const result = execFileSync(process.execPath, ["mac/cli.mjs", "hooks"], {
    cwd: root, env: { HOME: home, CODEX_HOME: home, PATH: process.env.PATH }, encoding: "utf8",
  });
  const { hooks } = JSON.parse(result);
  assert.deepEqual(Object.keys(hooks), ["SessionStart", "UserPromptSubmit", "Stop"]);
  for (const groups of Object.values(hooks)) {
    const [hook] = groups[0].hooks;
    assert.equal(hook.type, "command");
    assert.match(hook.command, /mac\/voice\/voice-hook\.py/);
  }
  assert.deepEqual(fs.readdirSync(home), []);
});

test("the wrapper supplies the composer key even with no user keymap", () => {
  const script = `
import json, runpy
host = runpy.run_path("mac/voice/codexv")["CodexHost"]()
print(json.dumps([list(host.submit_key), host.launch_args([])]))
`;
  const [key, args] = JSON.parse(execFileSync("python3", ["-I", "-B", "-c", script], {
    cwd: root, encoding: "utf8",
  }));
  assert.equal(Buffer.from(key).toString(), "\x1b[24~");
  assert.ok(args.includes('tui.keymap.composer.submit=["enter","f12"]'));
});

// Pairing secret, TLS certificate and settings, kept outside the repository.
import { execFile, execFileSync } from "node:child_process";
import { createHash, randomBytes, timingSafeEqual, X509Certificate } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

export const DEFAULTS = { port: 8790, codexArgs: ["--voice-converse"] };

export function openState(dir = process.env.VOICE_HUB_HOME || path.join(os.homedir(), ".local/share/voice-hub")) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.chmodSync(dir, 0o700);
  const configPath = path.join(dir, "config.json");
  const keyPath = path.join(dir, "key.pem");
  const certPath = path.join(dir, "cert.pem");

  let config = {};
  if (fs.existsSync(configPath)) config = JSON.parse(fs.readFileSync(configPath, "utf8"));
  const save = () => fs.writeFileSync(configPath, JSON.stringify(config, null, 2) + "\n", { mode: 0o600 });
  if (!config.token) {
    config = { ...DEFAULTS, ...config, token: randomBytes(32).toString("base64url") };
    save();
  }
  if (!fs.existsSync(keyPath) || !fs.existsSync(certPath)) {
    // The phone pins this exact certificate, so no authority has to sign it.
    execFileSync("/usr/bin/openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "3650",
      "-subj", "/CN=voice-hub", "-keyout", keyPath, "-out", certPath], { stdio: "ignore" });
    fs.chmodSync(keyPath, 0o600);
  }
  const cert = fs.readFileSync(certPath);
  return {
    dir,
    config: { ...DEFAULTS, ...config },
    tls: { key: fs.readFileSync(keyPath), cert },
    fingerprint: createHash("sha256").update(new X509Certificate(cert).raw).digest("base64url"),
    linkPath: path.join(dir, "link.sock"),
    resetToken() {
      config.token = randomBytes(32).toString("base64url");
      save();
      this.config.token = config.token;
    },
  };
}

export function tokenMatches(header, token) {
  const digest = (value) => createHash("sha256").update(value).digest();
  return timingSafeEqual(digest(header || ""), digest(`Bearer ${token}`));
}

async function output(command, args) {
  try {
    return (await promisify(execFile)(command, args, { encoding: "utf8", timeout: 3000 })).stdout.trim();
  } catch {
    return "";
  }
}

// Every address this Mac may be reachable at. The phone tries them in turn, so
// the same pairing works on home Wi-Fi and through Tailscale elsewhere.
export async function macHosts() {
  const hosts = [];
  const name = await output("/usr/sbin/scutil", ["--get", "LocalHostName"]);
  if (name) hosts.push(`${name}.local`);
  let tailscale = false;
  try {
    const status = JSON.parse(await output("tailscale", ["status", "--json"]) ||
      await output("/Applications/Tailscale.app/Contents/MacOS/Tailscale", ["status", "--json"]));
    tailscale = status.BackendState === "Running";
    const dns = status.Self?.DNSName?.replace(/\.$/, "");
    if (dns) hosts.push(dns);
    hosts.push(...(status.Self?.TailscaleIPs ?? []).filter((ip) => !ip.includes(":")));
  } catch {}
  for (const addresses of Object.values(os.networkInterfaces())) {
    for (const a of addresses) if (a.family === "IPv4" && !a.internal) hosts.push(a.address);
  }
  return { hosts: [...new Set(hosts)], tailscale };
}

export function pairingLink({ hosts, port, token, fingerprint }) {
  return `voicehub://pair?h=${hosts.map(encodeURIComponent).join(",")}&p=${port}&t=${token}&f=${fingerprint}`;
}

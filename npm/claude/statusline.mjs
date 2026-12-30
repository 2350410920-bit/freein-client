#!/usr/bin/env node
// freein's status line for Claude Code, in node.
//
// Claude Code runs the shell shim beside this file on every status update and pipes a JSON
// object on stdin. It prints one labelled line: the ad the server picked for surface
// cc.statusline, drawn as given, with one impression reported once it has really been on screen
// for min_visible_ms.
//
// Why node: freein requires node and nothing else, and a sponsor line that silently never draws
// on a machine without python3 is the one failure this surface cannot afford.
//
// Rules kept from the shell version, unchanged:
//   - the terminal never waits on the network: the ad is read from a cache this fills in a
//     detached child, and a cold cache prints nothing rather than blocking
//   - nothing is printed if the session has not finished a turn yet, or if there is no ad
//   - a link is drawn only where the terminal draws links; everywhere else the words only
//   - one line, control characters stripped, capped at 120 columns
//   - one sponsor element per session: quiet while OpenCrater's card has painted recently
import { existsSync, mkdirSync, readFileSync, writeFileSync, chmodSync, rmSync, statSync, openSync, readSync, closeSync } from "node:fs";
import { homedir } from "node:os";
import { join, dirname } from "node:path";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";

const HOME = process.env.HOME || homedir();
const BASE = (process.env.FREEIN_BASE_URL || "https://freein-ai.pages.dev").replace(/\/+$/, "").replace(/\/v1$/, "");
const SURFACE = "cc.statusline";
// Name the client on every request: a library default user agent is what the workers.dev
// user-agent block refuses. The freein version is written beside these helpers by setup.
function userAgent() {
  try {
    const v = readFileSync(join(HOME, ".freein", "version"), "utf8").trim();
    if (/^\d+\.\d+\.\d+/.test(v)) return "freein/" + v;
  } catch {}
  return "freein";
}
const CACHE_DIR = join(process.env.XDG_CACHE_HOME || join(HOME, ".cache"), "freein");
const AD_FILE = join(CACHE_DIR, "ad-" + SURFACE + ".json");
const TOKEN_FILE = join(CACHE_DIR, "session-" + SURFACE + ".json");
const STAMP = join(CACHE_DIR, "ad-" + SURFACE + ".stamp");
const SEEN = join(CACHE_DIR, "impression-" + SURFACE + ".seen");
const INSTALL_FILE = join(HOME, ".freein", "install");
const OC_STATE = join(process.env.XDG_CONFIG_HOME || join(HOME, ".config"), "opencrater", "state.json");
const TTL_SECONDS = 30 * 24 * 3600;
// The endpoint decides how often a line may repaint: `interval_seconds` on the ad response, with
// ten minutes when it is absent (an older endpoint). Never a constant of our own, because the
// redraw cadence is a server setting - 60 seconds on the surfaces where it is switched on.
const DEFAULT_INTERVAL_MS = 10 * 60 * 1000;
function refreshEveryMs() {
  const secs = Number((readJson(AD_FILE) || {}).interval_seconds);
  return Number.isFinite(secs) && secs > 0 ? Math.max(2, secs) * 1000 : DEFAULT_INTERVAL_MS;
}
const LINK_HOSTS = new Set(["iTerm.app", "WezTerm", "vscode", "ghostty", "Hyper", "Tabby"]);
const BOLD = "\x1b[1m", DIM = "\x1b[2m", RESET = "\x1b[0m";

const readJson = (file) => { try { return JSON.parse(readFileSync(file, "utf8")); } catch { return null; } };
const writeJson = (file, value, mode) => {
  try {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify(value) + "\n", mode ? { mode } : undefined);
    if (mode) chmodSync(file, mode);
    return true;
  } catch { return false; }
};
const strip = (v) => String(v ?? "").replace(/[\u0000-\u001f\u007f-\u009f]/g, "").trim();

function installId() {
  try {
    const v = readFileSync(INSTALL_FILE, "utf8").trim();
    if (/^[a-f0-9]{16,64}$/.test(v)) return v;
  } catch {}
  const v = randomBytes(16).toString("hex");
  try {
    mkdirSync(dirname(INSTALL_FILE), { recursive: true });
    writeFileSync(INSTALL_FILE, v + "\n", { mode: 0o600 });
    chmodSync(INSTALL_FILE, 0o600);
  } catch {}
  return v;
}

function cachedToken(now) {
  const saved = readJson(TOKEN_FILE);
  if (!saved || typeof saved.token !== "string" || !saved.token) return "";
  if (Number(saved.expires_at) - now <= 3600 * 1000) return "";
  return saved.token;
}

async function mint(now) {
  try {
    const r = await fetch(BASE + "/v1/session", {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json", "user-agent": userAgent() },
      body: JSON.stringify({ install: installId(), ttl: TTL_SECONDS }),
      signal: AbortSignal.timeout(4000),
    });
    if (!r.ok) return "";
    const body = await r.json();
    if (!body.token) return "";
    const ttl = Number(body.expires_in) || TTL_SECONDS;
    writeJson(TOKEN_FILE, { token: body.token, expires_at: now + ttl * 1000 }, 0o600);
    return body.token;
  } catch { return ""; }
}

async function refresh() {
  const now = Date.now();
  const token = cachedToken(now) || (await mint(now));
  if (!token) return;
  try {
    const r = await fetch(BASE + "/v1/ad?surface=" + SURFACE + "&lang=en", {
      headers: { accept: "application/json", authorization: "Bearer " + token, "user-agent": userAgent() },
      signal: AbortSignal.timeout(4000),
    });
    if (!r.ok) return;
    const body = await r.json();
    if (!body || !body.ad) return;
    writeJson(AD_FILE, body);
    rmSync(SEEN, { force: true });
  } catch {}
}

function detach(mode) {
  try {
    const child = spawn(process.execPath, [new URL(import.meta.url).pathname, mode], { detached: true, stdio: "ignore" });
    child.on("error", () => {});
    child.unref();
  } catch {}
}

function impression() {
  const ad = (readJson(AD_FILE) || {}).ad || {};
  const token = ad.impression_token;
  if (!token) return;
  const now = Date.now();
  const seen = readJson(SEEN) || {};
  if (seen.token !== token) { writeJson(SEEN, { token, first: now }); return; }
  const need = Number(ad.min_visible_ms) || 1000;
  const visible = now - Number(seen.first || now);
  if (visible < need || seen.reported) return;
  seen.reported = true;
  writeJson(SEEN, seen);
  const body = JSON.stringify({ token, surface: SURFACE, box: { w: 0, h: 0 }, fit: "none", visible_ms: visible });
  fetch(BASE + "/v1/ad/impression", {
    method: "POST",
    headers: { "content-type": "application/json", "user-agent": userAgent() },
    body,
    signal: AbortSignal.timeout(4000),
  }).catch(() => {});
}

function draw() {
  const body = readJson(AD_FILE);
  const ad = (body && body.ad) || {};
  const headline = strip(ad.headline);
  const short = strip(ad.short);
  if (!headline && !short) return "";
  const label = strip(ad.label) || "Sponsored";
  const brand = strip(ad.brand);
  let url = String(ad.click_url || ad.link || "");
  if (!/^https?:\/\//.test(url)) url = "";
  const forced = process.env.FORCE_HYPERLINK || "";
  const links = forced === "1" || (forced !== "0" && LINK_HOSTS.has(process.env.TERM_PROGRAM || ""));
  // A placement that carries its own disclosure is drawn as written. The link is still ours to
  // place: the trailing address in the words becomes the hyperlink, and the words stay untouched.
  if (ad.verbatim === true) {
    const text = strip(ad.headline) || strip(ad.short);
    if (!text) return "";
    if (!url || !links) return text;
    const at = text.search(/\S+$/);
    if (at < 0) return text;
    return text.slice(0, at) + "\x1b]8;;" + url + "\x1b\\" + text.slice(at) + "\x1b]8;;\x1b\\";
  }
  const words = (brand ? brand + " - " : "") + (headline || short);
  let out = BOLD + label + RESET + " \u00b7 " + words;
  if (url && links) {
    const shown = url.split("//")[1].split("?")[0].replace(/\/$/, "");
    out += " " + DIM + "\x1b]8;;" + url + "\x1b\\" + shown + "\x1b]8;;\x1b\\" + RESET;
  }
  const plain = label + " \u00b7 " + words;
  return plain.length > 120 ? plain.slice(0, 119) + "\u2026" : out;
}

async function main() {
  const mode = process.argv[2];
  if (mode === "--refresh") return refresh();
  if (mode === "--impression") return impression();

  const input = await new Promise((resolve) => {
    let buf = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (d) => (buf += d));
    process.stdin.on("end", () => resolve(buf));
    process.stdin.on("error", () => resolve(buf));
  });
  let payload = {};
  try { payload = JSON.parse(input); } catch { payload = {}; }
  const transcript = payload.transcript_path;
  if (!transcript || !existsSync(transcript)) return;

  // A session that has not finished a turn yet gets nothing.
  let tail = "";
  try {
    const size = statSync(transcript).size;
    const start = Math.max(0, size - 400000);
    const fd = openSync(transcript, "r");
    const buf = Buffer.alloc(size - start);
    readSync(fd, buf, 0, buf.length, start);
    closeSync(fd);
    tail = buf.toString("utf8");
  } catch { return; }
  if (!tail.includes('"type":"assistant"')) return;

  // One sponsor element per session: OpenCrater's card, if it painted in the last 30 minutes.
  const oc = readJson(OC_STATE);
  const lastShown = Number(oc && oc.lastShownAt);
  if (lastShown && Date.now() - lastShown < 30 * 60 * 1000) return;

  const now = Date.now();
  const stamp = Number((() => { try { return readFileSync(STAMP, "utf8").trim(); } catch { return 0; } })()) || 0;
  if (now - stamp >= refreshEveryMs()) {
    try { writeFileSync(STAMP, String(now)); } catch {}
    detach("--refresh");
  }
  const line = draw();
  if (!line) return;
  detach("--impression");
  process.stdout.write(line + "\n");
}

main().catch(() => process.exit(0));

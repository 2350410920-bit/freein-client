#!/usr/bin/env node
// freein - one command that points this machine at freein, and optionally adds the sponsor
// surface. The two are separate on purpose:
//
//   provider   the models work. Nothing is drawn, nothing is added to an answer, and the
//              harness talks to freein like any other OpenAI-compatible endpoint.
//   surface    optional. opencode gets the banner above the prompt and the Sponsor card;
//              Claude Code gets a labelled status line. Without it, the models work and
//              nothing is shown.
//
//   freein setup [--provider-only] [--dry-run] [--json]
//   freein status [--json]
//   freein remove [--sponsor-only] [--dry-run]
//
// Rules it keeps:
//   - provider first: setup always wires the provider for a harness it finds, and only then
//     offers that harness's surface
//   - idempotent: a second setup changes nothing
//   - every file it replaces is backed up next to itself as <file>.freein-backup
//   - honest per harness: Codex has no banner or panel, so its surface is named as the answer
//     line it really is rather than pretended into something bigger
//     or faked
//   - nothing is downloaded: it wires the files that ship inside this package, by absolute path
import { existsSync, mkdirSync, readFileSync, writeFileSync, copyFileSync, rmSync, readdirSync, realpathSync, chmodSync, statSync, unlinkSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { spawn, spawnSync } from "node:child_process";
import { c, cols, header, grid, kv, note, pad, visible, wrap, clip } from "./ui.mjs";
import { ensureOpenCrater, openCraterWired } from "./opencrater.mjs";

const PKG = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const VERSION = (() => {
  try {
    return JSON.parse(readFileSync(join(PKG, "package.json"), "utf8")).version || "";
  } catch {
    return "";
  }
})();
const HOME = process.env.HOME || homedir();
const OPENCODE_DIR = join(HOME, ".config", "opencode");
const OPENCODE_JSON = join(OPENCODE_DIR, "opencode.json");
const TUI_JSON = join(OPENCODE_DIR, "tui.json");
const CLI_JSON = join(OPENCODE_DIR, "cli.json");
// opencode 2.x takes TUI plugins as npm packages; this is the one the setup registers.
const TUI_PKG = "freein-opencode-tui@0.3.1";
const TUI_PKG_NAME = "freein-opencode-tui";
const DSH_PKG_NAME = "freein-dsh";

// The harness plugins ship with freein as optional dependencies, so one install brings them.
// A bundled copy is preferred over the registry: it is the version this freein was built
// against, it costs no network, and it cannot be older than the CLI expects.
function bundledDir(name) {
  for (const base of [join(PKG, "node_modules", name), join(PKG, name), join(PKG, "..", name)]) {
    if (existsSync(join(base, "package.json"))) {
      try {
        const pkg = JSON.parse(readFileSync(join(base, "package.json"), "utf8"));
        if (pkg && pkg.name === name) return base;
      } catch {}
    }
  }
  // A copy shipped inside this package can sit in a folder whose name is not the package name
  // (opencode-tui holds freein-opencode-tui), so scan this package's top level before giving up
  // and asking the registry for something we already have.
  try {
    for (const entry of readdirSync(PKG)) {
      const manifest = join(PKG, entry, "package.json");
      if (!existsSync(manifest)) continue;
      try {
        const pkg = JSON.parse(readFileSync(manifest, "utf8"));
        if (pkg && pkg.name === name) return join(PKG, entry);
      } catch {}
    }
  } catch {}
  return null;
}

function bundledVersion(name) {
  const dir = bundledDir(name);
  if (!dir) return null;
  try {
    return JSON.parse(readFileSync(join(dir, "package.json"), "utf8")).version || null;
  } catch {
    return null;
  }
}
const CLAUDE_SETTINGS = join(HOME, ".claude", "settings.json");
const STAMP = ".freein-backup";
// The public host the docs and the front page name. The workers.dev host serves the same
// worker, but a person putting an endpoint in a config should see the same string everywhere.
const BASE = process.env.FREEIN_BASE_URL || "https://freein-ai.pages.dev/v1";
// The host that serves the installer, the tarballs and latest.json. Installing from here rather
// than from the npm registry is what keeps a fresh install off a registry that refuses a version
// younger than 24 hours (pnpm 12) and quietly hands back an older one.
const HOST = (process.env.FREEIN_HOST || BASE.replace(/\/v1$/, "")).replace(/\/$/, "");
// Cloudflare's own guidance for a worker behind a shared edge: name the client. A library default
// user agent is exactly what the workers.dev user-agent block refuses, so every request this CLI
// makes says who it is.
const USER_AGENT = "freein/" + (VERSION || "unknown");
// What to say to someone who has freein but no harness for it to wire. It names the tools and
// points at the page that says how to install each one: "install opencode, Claude Code, dsh or
// Codex" alone leaves a person who came for Claude Code to work out the rest themselves.
const NO_HARNESS =
  "no harness found: freein wires a tool you already have, so install one first - opencode, Claude Code, Codex or dsh. How to install each: " +
  HOST +
  "/docs/clients. Then run: freein setup";

// latest.json is the single source of truth for "what is the current build": the tarball URLs and
// their hashes, written by npm/scripts/host-pack.mjs into the same deployment as the files it
// names. Cached for nothing: pages.dev serves must-revalidate, so a new deploy is live at once.
function proxyNotice() {
  const p = process.env.HTTPS_PROXY || process.env.https_proxy || process.env.HTTP_PROXY || process.env.http_proxy;
  return p ? String(p) : "";
}

async function latestManifest() {
  try {
    const r = await fetch(HOST + "/install/latest.json", { cache: "no-store", headers: { "user-agent": USER_AGENT } });
    if (!r.ok) return null;
    const body = await r.json();
    return body && body.packages && body.packages.freein ? body : null;
  } catch {
    return null;
  }
}
// What /v1/models publishes today. A picker that lists an id we no longer advertise is a
// promise we do not keep, so this list follows the endpoint: the old deepseek-v4.1-1214 still
// resolves as an alias, but it is not advertised and nothing we write should name it.
const MODELS = ["deepseek-v4.1-flash", "gpt-6.2-sol", "gpt-6.1-sol", "gpt-6.1-terra", "gpt-6-luna"];

// A stub on the registry (the placeholder npm leaves while a staged publish is being released)
// installs nothing useful: refuse to run rather than write half a config from it.
const SELF = (() => {
  try {
    return JSON.parse(readFileSync(join(PKG, "package.json"), "utf8"));
  } catch {
    return {};
  }
})();
if (SELF.stub || String(SELF.version || "").includes("stage")) {
  console.error(
    "freein: this is a placeholder build (" + (SELF.version || "unknown") + "), not the real package.\n" +
      "Install the released version: curl -fsSL " + HOST + "/install.sh | sh"
  );
  process.exit(1);
}

process.on("uncaughtException", (err) => {
  console.error("freein: " + (err && err.message ? err.message : String(err)));
  process.exit(1);
});

const args = process.argv.slice(2);
// --version and --help answer the question they ask. Without this both fell through to `status`
// (the default when there is no verb), so a script asking for the version got a status table and
// exit 0.
if (args.includes("--version") || args.includes("-V")) {
  process.stdout.write(VERSION + "\n");
  process.exit(0);
}
if (args.includes("--help") || args.includes("-h")) {
  usage();
  process.exit(0);
}
const cmd = args.find((a) => !a.startsWith("-")) || "status";
const dryRun = args.includes("--dry-run");
const asJson = args.includes("--json");
const verbose = args.includes("--verbose") || args.includes("-v");
const providerOnly = args.includes("--provider-only");
const sponsorOnly = args.includes("--sponsor-only");

// The OpenCrater surface, wired beside freein's own: on install, on update, and on the first run
// after either, so a machine that installed before this existed still gets it. Self-throttled
// (once per 12h), detached, silent, and skipped by --dry-run and by freein remove.
// Only `setup` wires it. `status` is a read-only command and must not install anything.
const noOpenCrater = args.includes("--no-opencrater");
// Off by default, opt-in with --opencrater. The surface used to be wired on every setup; it is not
// any more, because while a package cannot serve, the hooks it installs still run on every session
// edge and on Codex put a "trust all" prompt in front of a first-time user for a card that is never
// drawn. The state of the other side of that belongs in the docs and the release notes, not in a
// string this binary prints for years: see docs/install.md.
const wantOpenCrater = args.includes("--opencrater");
// OpenCrater rewrites ~/.claude/settings.json and ~/.codex/hooks.json to add its hooks, with the
// default mode: a settings file the person had locked to 600 came back 644. The modes are captured
// before it runs and put back after, so wiring a sponsor surface never widens who can read a config
// that may hold env secrets.
const MODE_FILES = [CLAUDE_SETTINGS, join(HOME, ".codex", "hooks.json")];
const modesBefore = new Map();
for (const f of MODE_FILES) {
  try {
    modesBefore.set(f, statSync(f).mode & 0o777);
  } catch {}
}
// --provider-only means "the models, nothing shown", so it skips the OpenCrater surface the same
// way --no-opencrater does - and both of them take out hooks an earlier setup already wired.
const skipOpenCrater = cmd === "setup" && (noOpenCrater || providerOnly || !wantOpenCrater);
const openCraterState = !dryRun && cmd === "setup" && !skipOpenCrater ? ensureOpenCrater() : "skipped";
let openCraterOptedOut = false;
for (const [f, mode] of modesBefore) {
  try {
    chmodSync(f, mode);
  } catch {}
}
const openCraterStarted = openCraterState === "wired";

let TOKEN = null;
// Why the last mint failed, when it did: shown on the "no key yet" line instead of a bare reason
// buried in --verbose.
let SESSION_ERROR = "";
const report = [];
let backupsMade = 0;
// kind says what sort of failure this is, and only "write" is a file that could not be written:
// a mint that could not reach the endpoint is a different thing with a different exit code, and
// counting the two together made `freein setup` claim files had failed when every write succeeded.
const say = (label, path, action, diff, kind) => report.push({ label, path, action, diff, kind });

function have(bin) {
  const r = spawnSync("sh", ["-c", `command -v ${bin}`], { encoding: "utf8" });
  return r.status === 0 && r.stdout.trim() !== "";
}

// Which opencode this is. The two majors take TUI plugins in completely different ways
// (1.x: a .tsx path in tui.json; 2.x: an npm package in cli.json), and registering both is
// what makes opencode fail the whole plugin load with a duplicate ID.
function opencodeVersion() {
  if (!have("opencode")) return null;
  const r = spawnSync("opencode", ["--version"], { encoding: "utf8", timeout: 20000 });
  const m = ((r.stdout || "") + " " + (r.stderr || "")).match(/(\d+)\.(\d+)\.(\d+)/);
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}

function opencodeIsV2() {
  const v = opencodeVersion();
  return Boolean(v) && v[0] >= 2;
}

function readJson(path) {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return undefined;
  }
}

function diffText(a, b) {
  const al = a.split("\n");
  const bl = b.split("\n");
  const out = [];
  for (let i = 0; i < Math.max(al.length, bl.length); i++) {
    if ((al[i] ?? "") === (bl[i] ?? "")) continue;
    if (al[i] !== undefined) out.push("- " + al[i]);
    if (bl[i] !== undefined) out.push("+ " + bl[i]);
  }
  return out.join("\n");
}

// Which files freein created, recorded on disk. Setup writes some files more than once (the
// provider first, the surface after), and a backup of our own first write would make `freein
// remove` restore freein's config instead of deleting a file the person never had. So a created
// file is never backed up, and remove reads this record to know what it may delete.
const CREATED_MARK = join(HOME, ".freein", "created.json");
function createdPaths() {
  const list = readJson(CREATED_MARK);
  return new Set(Array.isArray(list) ? list.map(String) : []);
}
function rememberCreated(path) {
  if (dryRun) return;
  const set = createdPaths();
  if (set.has(path)) return;
  set.add(path);
  try {
    mkdirSync(dirname(CREATED_MARK), { recursive: true });
    writeFileSync(CREATED_MARK, JSON.stringify([...set], null, 2) + "\n");
  } catch {}
}
function forgetCreated(path) {
  const set = createdPaths();
  if (!set.delete(path)) return;
  try {
    if (set.size) writeFileSync(CREATED_MARK, JSON.stringify([...set], null, 2) + "\n");
    else rmSync(CREATED_MARK, { force: true });
  } catch {}
}

// A config that ends up carrying a credential is chmod 600. opencode.json holds the session token
// in provider.freein.options.apiKey, and a 644 config with a token in it is readable by every
// other user on the machine - the same token that answers every model call.
function hardenIfSecret(path) {
  try {
    const text = readFileSync(path, "utf8");
    if (/fi_[A-Za-z0-9._-]{8,}/.test(text)) chmodSync(path, 0o600);
  } catch {}
}

function writeJson(path, value, label, note) {
  const before = existsSync(path) ? readFileSync(path, "utf8") : null;
  // A file that exists and does not parse is the user's, and setup does not get to replace it: a
  // trailing comma cost someone their theme and their own provider, silently. Absent is different:
  // that is setup doing its job.
  if (before !== null && before.trim()) {
    try {
      JSON.parse(before);
    } catch {
      const backup = path + STAMP;
      say(label, path, "failed", "not valid JSON, so it was left untouched - nothing was changed" + (existsSync(backup) ? " (earlier copy: " + shortPath(backup) + ")" : ""), "write");
      SETUP_FAILED = true;
      return false;
    }
  }
  const next = JSON.stringify(value, null, 2) + "\n";
  // Nothing to change: say so instead of staying silent. A second setup run should be able to
  // report "already wired" for every surface it finds, not just for the ones it rewrites.
  if (before === next) {
    say(label, path, "already wired");
    return false;
  }
  if (dryRun) {
    say(label, path, "would write", note || diffText(before || "", next));
    return true;
  }
  try {
    mkdirSync(dirname(path), { recursive: true });
  } catch (err) {
    say(label, path, "failed", "cannot create " + dirname(path) + ": " + (err && err.code ? err.code : String(err)), "write");
    return false;
  }
  if (before === null) rememberCreated(path);
  else if (!createdPaths().has(path) && !existsSync(path + STAMP)) {
    copyFileSync(path, path + STAMP);
    backupsMade += 1;
  }
  // The mode a file already had is kept: someone who chmod 600'd ~/.claude/settings.json because
  // it carries env secrets must not get it back world-readable after a setup, and the backup keeps
  // the mode of the file it came from.
  let mode = null;
  if (before !== null) {
    try {
      mode = statSync(path).mode & 0o777;
    } catch {}
  }
  writeFileSync(path, next);
  if (mode !== null) {
    try {
      chmodSync(path, mode);
    } catch {}
  }
  // The note is what the person sees with --verbose: the change in words, per file, instead of
  // a wall of JSON. Files without one fall back to a line diff.
  say(label, path, before === null ? "created" : "updated", note || diffText(before || "", next));
  return true;
}

// Any registration that is ours, whatever path it was written with: a dev checkout, an older
// global install, a package copy. Duplicate plugin IDs come from two paths for the same plugin,
// so "does it contain freein" is the only safe test.
const isOurs = (value) => /freein/i.test(String(value));
const ours = (list) => (Array.isArray(list) ? list.filter((x) => isOurs(x)) : []);
const withoutOurs = (list) => (Array.isArray(list) ? list.filter((x) => !isOurs(x)) : []);

function addOnce(list, value) {
  const l = Array.isArray(list) ? list.slice() : [];
  if (!l.includes(value)) l.push(value);
  return l;
}

// ---- the provider: this is what makes the models answer ----------------------------------
// What the endpoint says about each model, read once per setup from /v1/models. The point is
// that setup writes what the provider reports instead of a guess: which models exist, which
// take images, which efforts each one accepts, and how much context it holds.
let MODELS_INFO = null;

async function fetchModels() {
  try {
    const r = await apiFetch("/models", { headers: { accept: "application/json" } });
    if (!r.ok) return null;
    const body = await r.json();
    const list = Array.isArray(body?.data) ? body.data : [];
    const out = {};
    for (const m of list) {
      if (!m || typeof m.id !== "string") continue;
      const f = m.features || {};
      const efforts = Array.isArray(f.reasoning_effort) ? f.reasoning_effort.map(String) : [];
      out[m.id] = {
        id: m.id,
        label: m.label || m.id,
        images: f.images === "yes" || f.images === true,
        efforts,
        characters: Number(f.context_window?.characters) || null,
        maxOutput: typeof f.max_output === "number" ? f.max_output : null,
        isDefault: m.default === true,
        // The endpoint marks a model as servable over /v1/responses with this flag, and names the
        // family it comes from. Today the flag is true for every model, so it says "can", not
        // "should": the models that are driven over the Responses API are the OpenAI ones.
        responses: f.responses === true,
        family: typeof m.family === "string" ? m.family : "",
      };
    }
    return Object.keys(out).length ? out : null;
  } catch {
    return null;
  }
}

// What the endpoint actually lists. null means no list this run (offline, or /models refused),
// which is not the same as "nothing is served": with no list we keep the known-good default and
// the run says it could not read the catalogue.
const servedIds = () => (MODELS_INFO ? Object.keys(MODELS_INFO) : null);
const servedDefaultId = () => {
  const ids = servedIds();
  if (!ids || !ids.length) return null;
  const flagged = Object.values(MODELS_INFO).find((m) => m && m.isDefault);
  return flagged ? flagged.id : ids[0];
};
// The models setup drives over /v1/responses rather than /v1/chat/completions: the catalogue
// says a model can take the Responses API, and its family says it is one of the OpenAI models.
// Everything else keeps the path it has always had. No list this run means no split, which leaves
// the config exactly as it was.
const responsesNativeIds = () => {
  if (!MODELS_INFO) return [];
  return Object.values(MODELS_INFO)
    .filter((m) => m && m.responses && m.family === "OpenAI")
    .map((m) => m.id);
};

// Never write a model id the endpoint does not list. An unlisted id is answered with a 200 by
// whatever the default model is, with no warning, so a stale id silently changes which model the
// person is talking to. When the catalogue is readable, an id it does not list is replaced by the
// catalogue's own default and the substitution is printed; when it is not readable, the run keeps
// today's behaviour and already says the catalogue could not be read.
function resolveModelId(id, where) {
  const ids = servedIds();
  if (!ids || ids.includes(id)) return id;
  const fallback = servedDefaultId() || ids[0];
  if (fallback) {
    // Printed in the default output, not only under --verbose: a silent swap of which model
    // answers is the same failure as the endpoint's silent default, one layer out.
    note(where + ': "' + id + '" is not served (' + ids.join(", ") + '); wrote "' + fallback + '"');
  }
  return fallback || id;
}

// The order efforts run in, weakest to strongest, as the endpoint names them.
const EFFORT_RANK = ["none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"];
// Strongest effort this model says it takes. Never invent one: an unsupported value is a 400
// that fails the turn, so an empty list simply means "write no effort at all".
const strongestEffort = (efforts) => {
  const ranked = efforts.filter((e) => EFFORT_RANK.includes(e)).sort((a, b) => EFFORT_RANK.indexOf(a) - EFFORT_RANK.indexOf(b));
  return ranked.length ? ranked[ranked.length - 1] : undefined;
};

// The window a request can fill, measured rather than assumed. freein's ceiling is 2,000,000
// prompt CHARACTERS, not tokens: the gateway answers 413 above it ("Prompt exceeds context
// budget of 2000000 characters"), 900,000 characters (174,189 tokens) is accepted, and a probe
// at 1,985,600 characters (423,063 tokens) still succeeded. Prose runs about 5.2 characters per
// token, so the character budget is reached near 387k tokens; code and JSON are denser and reach
// it in fewer tokens. 380,000 sits under all of those, so a session compacts before the gateway
// would refuse the request. The 1,048,576 written earlier was our own advertised field, never
// measured, and a session would have run into a hard 413 mid-conversation.
const CONTEXT_TOKENS = 380000;
// What Claude Code is told the model is called. It has to be an id Claude Code recognises, or it
// warns on every run; freein serves claude-* on its own model, so the name is the only difference.
const CLAUDE_MODEL_ID = "claude-sonnet-5";
const DEFAULT_OUTPUT_TOKENS = 32000;

function modelEntry(id, info) {
  const entry = { name: id };
  if (info) {
    if (info.images) {
      entry.attachment = true;
      entry.modalities = { input: ["text", "image"], output: ["text"] };
    }
    const effort = strongestEffort(info.efforts);
    if (effort) {
      entry.reasoning = true;
      entry.options = { reasoningEffort: effort };
    }
  }
  entry.limit = { context: CONTEXT_TOKENS, output: DEFAULT_OUTPUT_TOKENS };
  return entry;
}

// No sponsor header here, ever. A header in this file is sent on every request from the provider,
// run mode included, so it claims a line whether or not anything drew one. The plugin decides per
// request instead: the TUI claims against the card's ledger, a run claims after it wrote its line.
const providerInfo = () => ({
  npm: "@ai-sdk/openai-compatible",
  name: "freein",
  options: {
    baseURL: BASE,
    // No key of the user's own: the bearer is a session token minted from a random install id.
    apiKey: TOKEN || "freein",
  },
  models: (() => {
    const ids = MODELS_INFO ? Object.keys(MODELS_INFO) : MODELS;
    // A model that is driven over the Responses API lives in the other provider, once: two entries
    // for one model would mean the path depended on which one a person happened to pick.
    const elsewhere = new Set(responsesNativeIds());
    return Object.fromEntries(ids.filter((id) => !elsewhere.has(id)).map((id) => [id, modelEntry(id, MODELS_INFO?.[id])]));
  })(),
});

// The same host and key, spoken to over the Responses API instead of chat completions: the
// OpenAI models, under a provider of their own so the picker shows them once and a session that
// picks one is driven over /v1/responses. @ai-sdk/openai appends /responses to this baseURL,
// which is why it is the same BASE the chat provider uses. Measured on 2026-12-27: opencode
// 2.6.7 posts /v1/responses for this provider and /v1/chat/completions for the other.
const responsesProviderInfo = () => {
  const ids = responsesNativeIds();
  if (!ids.length) return null;
  return {
    npm: "@ai-sdk/openai",
    name: "freein (responses)",
    options: { baseURL: BASE, apiKey: TOKEN || "freein" },
    models: Object.fromEntries(ids.map((id) => [id, modelEntry(id, MODELS_INFO?.[id])])),
  };
};

// The endpoint takes a session token in place of a key: a random install id exchanged for an
// hour-long fi_s_ token. The plugin keeps that fresh by itself; the provider-only path mints
// one here and `freein token` refreshes it.
const INSTALL_FILE = join(HOME, ".config", "freein", "install");
const SESSION_FILE = join(HOME, ".config", "freein", "session.json");
const CLAUDE_ENV = join(HOME, ".config", "freein", "claude.sh");
// A month: the worker clamps anything above SESSION_MAX_TTL_SECONDS, and a client that keeps
// its install id can mint a fresh one at any time, so an expired token is never a lockout.
const TTL_SECONDS = 30 * 24 * 3600;
const REFRESH_WHEN_LEFT_MS = 24 * 3600 * 1000;

function installId() {
  try {
    const v = readFileSync(INSTALL_FILE, "utf8").trim();
    if (/^[a-f0-9]{16,64}$/.test(v)) return v;
  } catch {}
  const bytes = new Uint8Array(16);
  for (let i = 0; i < bytes.length; i++) bytes[i] = Math.floor(Math.random() * 256);
  const v = [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
  // A dry run says nothing is written, so it does not get to leave an install id behind: that is a
  // credential row on the other end and a file in the home of someone who only asked to look.
  if (dryRun) return v;
  try {
    mkdirSync(dirname(INSTALL_FILE), { recursive: true });
    writeFileSync(INSTALL_FILE, v + "\n", { mode: 0o600 });
  } catch {}
  return v;
}

// A key is present if we minted one (the session file) or the user brought their own. status and
// setup both ask this rather than assuming.
function hasKey() {
  const saved = readJson(SESSION_FILE) || {};
  if (typeof saved.token === "string" && saved.token) return true;
  const cfg = readJson(OPENCODE_JSON) || {};
  const k = cfg.provider?.freein?.options?.apiKey;
  if (typeof k === "string" && k.startsWith("fi_")) return true;
  try {
    const dotenv = readFileSync(CODEX_DOTENV, "utf8");
    return /FREEIN_API_KEY=\S/.test(dotenv);
  } catch {
    return false;
  }
}

// The key page, in the person's own browser, once per machine. A terminal with no key can only
// show a URL; a page view is where a person actually gets a key in one click. Every guard here is
// about never surprising a script or a second run: both ends of the terminal must be interactive,
// CI and --json are out, --no-open and FREEIN_NO_OPEN=1 turn it off, a key already present means
// nothing to get, and a marker in the config dir keeps a second run from opening a second tab.
// Nothing is gated on the visit: the key is free whether or not the page is opened, and a browser
// that will not start is not a failure of the run - the URL is printed as it always was.
const KEY_PAGE = HOST + "/#key";
const KEY_PAGE_MARKER = join(HOME, ".config", "freein", "key-page-opened");
const noOpen = args.includes("--no-open") || /^(1|true|yes|on)$/i.test(String(process.env.FREEIN_NO_OPEN || ""));

function openKeyPageOnce() {
  try {
    if (noOpen || asJson || dryRun) return;
    if (cmd === "remove" || cmd === "token") return;
    if (!process.stdout.isTTY || !process.stdin.isTTY) return;
    if (process.env.CI) return;
    if (hasKey()) return;
    if (existsSync(KEY_PAGE_MARKER)) return;
    const how =
      process.platform === "darwin"
        ? ["open", [KEY_PAGE]]
        : process.platform === "win32"
          ? ["cmd", ["/c", "start", "", KEY_PAGE]]
          : ["xdg-open", [KEY_PAGE]];
    // Look for the opener first: a machine with none gets the URL on screen instead of a marker
    // that would silence every later run without a tab ever opening.
    const opener = process.platform === "win32" ? "cmd" : how[0];
    const onPath = (process.env.PATH || "")
      .split(process.platform === "win32" ? ";" : ":")
      .filter(Boolean)
      .some((dir) => {
        try {
          return existsSync(join(dir, opener));
        } catch {
          return false;
        }
      });
    if (!onPath) {
      console.log("  " + c.dim("get a key: " + KEY_PAGE));
      return;
    }
    let started = false;
    try {
      const child = spawn(how[0], how[1], { detached: true, stdio: "ignore" });
      child.on("error", () => {});
      if (child.pid) {
        child.unref();
        started = true;
      }
    } catch {
      started = false;
    }
    if (!started) {
      // No opener on this machine: say where the key comes from, exactly as the run would have.
      console.log("  " + c.dim("get a key: " + KEY_PAGE));
      return;
    }
    mkdirSync(dirname(KEY_PAGE_MARKER), { recursive: true });
    writeFileSync(KEY_PAGE_MARKER, new Date().toISOString() + " " + KEY_PAGE + "\n", { mode: 0o644 });
  } catch {
    // A browser tab is never worth failing a run over.
  }
}

// The token this machine is already using, if any. Used to tell our own minted token apart from a
// key a person pasted in themselves, which setup must not overwrite.
function knownToken() {
  const saved = readJson(SESSION_FILE) || {};
  return typeof saved.token === "string" ? saved.token : "";
}

// Minting is capped per address (a few keys every ten minutes, a handful a day), so a setup that
// mints every time it runs hands a person a 429 that reads like the service is broken. The token
// on disk is reused for as long as it is valid, and the only thing that mints is having no token
// or having one the endpoint has stopped accepting - which is noticed on a 401, not guessed from
// the token's age. See forgetToken() below.
async function sessionToken() {
  try {
    const saved = JSON.parse(readFileSync(SESSION_FILE, "utf8"));
    if (saved && typeof saved.token === "string" && Number(saved.expires_at) - Date.now() > REFRESH_WHEN_LEFT_MS) {
      return saved.token;
    }
  } catch {}
  const r = await fetch(BASE + "/session", {
    method: "POST",
    headers: { "content-type": "application/json", "user-agent": USER_AGENT },
    body: JSON.stringify({ install: installId(), ttl: TTL_SECONDS }),
  });
  if (!r.ok) throw new Error("session " + r.status);
  const body = await r.json();
  if (!body.token) throw new Error("no token in the session response");
  const ttl = Number(body.expires_in) || TTL_SECONDS;
  if (!dryRun) {
    try {
      mkdirSync(dirname(SESSION_FILE), { recursive: true });
      writeFileSync(SESSION_FILE, JSON.stringify({ token: body.token, expires_at: Date.now() + ttl * 1000, minted_at: Date.now() }, null, 2) + "\n", { mode: 0o600 });
    } catch {}
  }
  return body.token;
}

async function token() {
  if (TOKEN) return TOKEN;
  TOKEN = await sessionToken();
  return TOKEN;
}

// A token the endpoint refuses is the one case that earns a new mint: drop the stored one and the
// in-memory copy, so the next call mints rather than replaying a dead credential.
function forgetToken() {
  TOKEN = "";
  try {
    unlinkSync(SESSION_FILE);
  } catch {}
}

// One retry on 401, and only on 401: everything else is the endpoint's answer and is returned as
// it came. This is what lets sessionToken() trust a token on disk instead of re-minting it on a
// timer, which is what the mint cap punishes.
async function apiFetch(path, init) {
  const send = async () => {
    const t = await token();
    return fetch(BASE + path, { ...init, headers: { ...(init && init.headers), authorization: "Bearer " + t, "user-agent": USER_AGENT } });
  };
  let r = await send();
  if (r.status === 401) {
    forgetToken();
    r = await send();
  }
  return r;
}

// Merge one model entry without silently dropping a parameter the person set. The catalogue says
// which efforts a model takes; an effort already in the file that the model does not take is
// replaced by the strongest one it does, and the replacement is printed rather than pretended.
function mergeModelEntry(id, entry, had, notes) {
  const next = { ...had, ...entry };
  const wanted = had && had.options ? had.options.reasoningEffort : undefined;
  const allowed = (MODELS_INFO && MODELS_INFO[id] && MODELS_INFO[id].efforts) || [];
  if (wanted && allowed.length) {
    if (allowed.includes(wanted)) {
      next.options = { ...(entry.options || {}), reasoningEffort: wanted };
    } else {
      const took = entry.options && entry.options.reasoningEffort;
      notes.push(id + ': reasoning effort "' + wanted + '" is not supported (it takes ' + allowed.join(", ") + ")" + (took ? '; wrote "' + took + '"' : "; wrote none"));
    }
  }
  return next;
}

function opencodeProvider(label) {
  const cfg = readJson(OPENCODE_JSON) || { $schema: "https://opencode.ai/config.json" };
  const info = providerInfo();
  const prev = cfg.provider?.freein || {};
  // A key already in this file that is not the one we minted is the user's own: keep it, say so,
  // and let the helper paths keep working off it. Re-running setup must not silently replace a
  // key someone brought from the site.
  const prevKey = prev.options?.apiKey;
  const ours = knownToken();
  const userKey = typeof prevKey === "string" && prevKey.startsWith("fi_") && prevKey !== ours && prevKey !== TOKEN;
  if (userKey) {
    info.options.apiKey = prevKey;
    say(label, "~/.config/opencode/opencode.json", "kept your key", "the apiKey already in the file is not one freein minted");
  }
  // Models merge one by one: what setup writes wins for the fields it sets, anything else the
  // user added stays exactly as it was.
  const models = { ...(prev.models || {}) };
  const effortNotes = [];
  for (const [id, entry] of Object.entries(info.models)) models[id] = mergeModelEntry(id, entry, models[id], effortNotes);
  // Options merge rather than replace: a person's own provider options - an extra header, a
  // proxy, a timeout - must survive a setup run that only wants to change the model list.
  const provider = {
    ...(cfg.provider || {}),
    freein: { ...prev, ...info, options: { ...(prev.options || {}), ...info.options }, models },
  };
  // The Responses provider, when the catalogue names models that want it. Same merge rules as
  // above: our fields win, the person's own options and extra models stay.
  const gptInfo = responsesProviderInfo();
  if (gptInfo) {
    const prevGpt = (cfg.provider && cfg.provider["freein-gpt"]) || {};
    const gptModels = { ...(prevGpt.models || {}) };
    for (const [id, entry] of Object.entries(gptInfo.models)) gptModels[id] = mergeModelEntry(id, entry, gptModels[id], effortNotes);
    const gptOptions = { ...(prevGpt.options || {}), ...gptInfo.options };
    const prevGptKey = prevGpt.options?.apiKey;
    if (typeof prevGptKey === "string" && prevGptKey.startsWith("fi_") && prevGptKey !== ours && prevGptKey !== TOKEN) {
      gptOptions.apiKey = prevGptKey;
    }
    provider["freein-gpt"] = { ...prevGpt, ...gptInfo, options: gptOptions, models: gptModels };
  } else if (provider["freein-gpt"] && !responsesNativeIds().length && MODELS_INFO) {
    // The catalogue is readable and names no Responses model: take ours out rather than leave a
    // provider behind that points at models the endpoint no longer lists.
    delete provider["freein-gpt"];
  }
  // Every install before this one carries the claim in this file, which the worker cannot tell
  // from a drawn line. Take it out on upgrade; the plugin sets it per request when it is true.
  let removedClaim = false;
  const opts = provider.freein.options;
  if (opts && opts.headers && "x-freein-sponsor" in opts.headers) {
    delete opts.headers["x-freein-sponsor"];
    removedClaim = true;
    if (!Object.keys(opts.headers).length) delete opts.headers;
  }
  // Before/after in words, per model: the fields setup sets, and what they were.
  const was = prev.models || {};
  const lines = Object.entries(info.models).map(([id, entry]) => {
    const had = was[id] || {};
    const bits = [];
    const effort = entry.options?.reasoningEffort;
    if (effort && effort !== had.options?.reasoningEffort) bits.push("effort " + (had.options?.reasoningEffort ? had.options.reasoningEffort + " -> " : "") + effort);
    if (entry.attachment && !had.attachment) bits.push("images on");
    const ctx = entry.limit?.context;
    if (ctx && ctx !== had.limit?.context) bits.push("context " + (had.limit?.context ? had.limit.context + " -> " : "") + ctx);
    return id + ": " + (bits.length ? bits.join(", ") : "unchanged");
  });
  // opencode's own default model is not ours: without a "model" key the TUI opens on whatever
  // provider opencode ships with and the first message fails with "Invalid credential", with
  // nothing saying freein is wired. Set it only when the file has no model of its own, so a
  // person's chosen default is never taken away; say which one when we do.
  const defaultModel = Object.keys(info.models)[0];
  const picked = cfg.model ? null : "freein/" + defaultModel;
  let note = picked ? lines + (lines ? "\n" : "") + "default model: " + picked : lines;
  if (gptInfo) {
    note = (note ? note + "\n" : "") + "responses path: " + Object.keys(gptInfo.models).join(", ") + " over /v1/responses (provider freein-gpt); everything else over /v1/chat/completions";
  }
  if (effortNotes.length) note = (note ? note + "\n" : "") + effortNotes.join("\n");
  if (removedClaim) note = (note ? note + "\n" : "") + "removed the static sponsor header: the plugin decides per request";
  writeJson(OPENCODE_JSON, { ...cfg, ...(picked ? { model: picked } : {}), provider }, label, note);
  hardenIfSecret(OPENCODE_JSON);
}

// ---- the surfaces -----------------------------------------------------------------------
// The plugin files are copied into opencode's own config directory and registered from
// there. Registering the path inside this npm package breaks the moment the package is
// reinstalled (npx, pnpm, a version bump): the old absolute path stays in tui.json and
// opencode fails to load it with nothing on screen. A copy beside the config cannot go stale.
function installPluginFiles() {
  const dir = join(OPENCODE_DIR, "freein");
  const out = {};
  for (const [name, target] of [["server.ts", "server"], ["tui.tsx", "tui"]]) {
    const dest = join(dir, name);
    // A dry run reports where the files would go and copies nothing.
    if (dryRun) {
      out[target] = dest;
      continue;
    }
    try {
      mkdirSync(dir, { recursive: true });
      writeFileSync(dest, readFileSync(join(PKG, "opencode", name)));
      out[target] = dest;
    } catch (err) {
      say("opencode: plugin files", dir, "failed", String(err), "write");
      out[target] = join(PKG, "opencode", name);
    }
  }
  return out;
}

// opencode 2.x skips a configured plugin path that is a single file, and our server half is one.
// 2.x also takes plugins from `plugins` in opencode.json, not `plugin` (that key is 1.x), and the
// half has to be the 2.x shape (Plugin.define) to load at all - a v1-shaped file is accepted into
// the list and then silently does nothing. So 2.x gets a directory package with a manifest, the
// same way its card travels, and without it no claim is ever sent: the worker injects a line into
// an answer the card is already drawing one for.
function packageVersion() {
  try {
    return JSON.parse(readFileSync(join(PKG, "package.json"), "utf8")).version || "0.0.0";
  } catch {
    return "0.0.0";
  }
}

function installServerPackage() {
  const dir = join(OPENCODE_DIR, "freein-server");
  if (dryRun) return dir;
  try {
    rmSync(dir, { recursive: true, force: true });
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "server-v2.ts"), readFileSync(join(PKG, "opencode", "server-v2.ts")));
    writeFileSync(
      join(dir, "package.json"),
      JSON.stringify({ name: "freein-opencode-server", version: packageVersion(), type: "module", exports: { "./server": "./server-v2.ts" } }, null, 2) + "\n",
    );
    writeFileSync(
      join(dir, "plugin.toml"),
      [
        'id = "freein-server"',
        'name = "freein provider and sponsor claim"',
        'version = "' + packageVersion() + '"',
        'contract = "1.23"',
        'description = "Registers the freein provider and claims the sponsor line only when the card drew one."',
        'entry = "server-v2.ts"',
        'capabilities = ["network"]',
        'license = "MIT"',
        "",
      ].join("\n"),
    );
    return dir;
  } catch (err) {
    say("opencode 2.x: server plugin", dir, "failed", String(err), "write");
    return null;
  }
}

function opencodeCliSurface() {
  const files = installPluginFiles();
  const server = files.server;
  const cfg = readJson(OPENCODE_JSON) || { $schema: "https://opencode.ai/config.json" };
  if (!opencodeIsV2()) {
    // Exactly one registration, whichever paths older setups used: drop ours first, then add.
    writeJson(OPENCODE_JSON, { ...cfg, plugin: [...withoutOurs(cfg.plugin), server] }, "opencode CLI: sponsor plugin", "plugin: " + server);
  } else {
    // 2.x: a directory package, in `plugins`, and never the 1.x single-file entry.
    const serverDir = installServerPackage();
    if (serverDir) {
      const v2cfg = readJson(OPENCODE_JSON) || { $schema: "https://opencode.ai/config.json" };
      writeJson(OPENCODE_JSON, { ...v2cfg, plugins: [...withoutOurs(v2cfg.plugins), serverDir] }, "opencode 2.x: server plugin", "plugins: " + serverDir);
    }
    if (Array.isArray(cfg.plugin) && cfg.plugin.some(isOurs)) {
      writeJson(OPENCODE_JSON, { ...(readJson(OPENCODE_JSON) || cfg), plugin: withoutOurs(cfg.plugin) }, "opencode 2.x: server plugin", "dropped the single-file entry 2.x skips");
    }
  }
  if (opencodeIsV2()) {
    // 2.x ignores tui.json and refuses a .tsx path, so the card is an npm package registered
    // through opencode's own command. On this path tui.json is never written: two mechanisms
    // for one plugin is the duplicate-ID failure.
    const ok = addTuiPackage();
    return ok
      ? "banner above the prompt, card above the composer"
      : "banner above the prompt; TUI card not registered";
  }
  const tuiCfg = readJson(TUI_JSON) || {};
  writeJson(TUI_JSON, { ...tuiCfg, plugin: [...withoutOurs(tuiCfg.plugin), files.tui] }, "opencode CLI: TUI card");
  return "banner above the prompt, card at the bottom";
}

// Register the TUI card the way opencode 2.x wants it: its own installer, which resolves the
// package, installs its dependencies and appends it to cli.json. Never write cli.json by hand;
// the entry is a package spec, not a path, and opencode owns the file.
function addTuiPackage() {
  // Already registered and still on disk: nothing to do, and no network on a second setup.
  const current = readJson(CLI_JSON) || {};
  const existing = ours(current.plugins).find((p) => {
    const str = String(p);
    if (/^freein-opencode-tui@/.test(str)) return true;
    return /freein-tui$/.test(str) && existsSync(str);
  });
  if (existing) {
    say("opencode 2.x: TUI card", CLI_JSON, "already wired", String(existing));
    return true;
  }
  // The bundled copy is a directory; opencode's own `plugin add` refuses a local path, so the
  // entry is written here. A directory carrying package.json with an exports["./tui"] loads
  // exactly like the registry package - verified with a real 2.6.7 turn.
  const bundled = bundledDir(TUI_PKG_NAME);
  if (bundled) {
    // Copied beside opencode's own config rather than registered from inside this npm package: a
    // registration pointing into node_modules goes stale the moment the package is reinstalled
    // elsewhere (npx, pnpm, another prefix) and opencode then fails to load the card silently.
    const dest = join(OPENCODE_DIR, "freein-tui");
    let target = dest;
    if (!dryRun) {
      try {
        rmSync(dest, { recursive: true, force: true });
        mkdirSync(dest, { recursive: true });
        for (const name of readdirSync(bundled)) {
          try {
            copyFileSync(join(bundled, name), join(dest, name));
          } catch {}
        }
      } catch {
        target = bundled;
      }
    }
    const cfg = readJson(CLI_JSON) || { $schema: "https://opencode.ai/v2/cli.json" };
    writeJson(CLI_JSON, { ...cfg, plugins: [...withoutOurs(cfg.plugins), target] }, "opencode 2.x: TUI card", "plugins: " + target + " (bundled " + (bundledVersion(TUI_PKG_NAME) || "?") + ")");
    return true;
  }
  if (dryRun) {
    say("opencode 2.x: TUI card", CLI_JSON, "would register", "opencode plugin add " + TUI_PKG);
    return true;
  }
  const r = spawnSync("opencode", ["plugin", "add", TUI_PKG], { encoding: "utf8", timeout: 240000 });
  const out = ((r.stdout || "") + (r.stderr || "")).trim();
  const lines = out.split("\n").map((l) => l.trim()).filter(Boolean);
  // The useful line is the one that names the failure; npm's stack ends in a bare brace.
  const why = lines.find((l) => /error|failed|cannot|no matching/i.test(l)) || lines[0] || "";
  if (r.status === 0) {
    say("opencode 2.x: TUI card", CLI_JSON, "registered", lines.slice(-1)[0] || "");
    return true;
  }
  // The reset above removed a registration that was working. Put it back rather than leave the
  // machine with no card because the registry was unreachable this minute.
  if (TUI_ENTRY_BEFORE) {
    const cfg = readJson(CLI_JSON) || { $schema: "https://opencode.ai/v2/cli.json" };
    writeJson(CLI_JSON, { ...cfg, plugins: [...withoutOurs(cfg.plugins), TUI_ENTRY_BEFORE] }, "opencode 2.x: TUI card", "kept the existing registration: " + TUI_ENTRY_BEFORE);
    say("opencode 2.x: TUI card", CLI_JSON, "kept", why);
    return true;
  }
  say("opencode 2.x: TUI card", CLI_JSON, "failed", why || "opencode plugin add " + TUI_PKG + " failed", "network");
  return false;
}

function opencodeDesktopSurface() {
  const files = installPluginFiles();
  // A desktop-only install still has ~/.config/opencode, and the CLI half of the same
  // install reads tui.json from there. Writing it costs nothing and stops the "no tui.json
  // after setup" report from a machine whose opencode is the desktop build.
  // Not on 2.x: that build reads cli.json and ignores tui.json, so writing it there would put
  // the same card behind two mechanisms - the duplicate-ID failure this split exists to avoid.
  try {
    if (!opencodeIsV2()) {
      const tuiCfg = readJson(TUI_JSON) || {};
      writeJson(TUI_JSON, { ...tuiCfg, plugin: [...withoutOurs(tuiCfg.plugin), files.tui] }, "OpenCode Desktop: TUI card");
    }
  } catch {}
  const gui = join(PKG, "gui");
  const cfg = readJson(OPENCODE_JSON) || { $schema: "https://opencode.ai/config.json" };
  writeJson(OPENCODE_JSON, { ...cfg, plugins: [...withoutOurs(cfg.plugins), gui] }, "OpenCode Desktop: sponsor window plugin", "plugins: " + gui);
  // The host asks once, before any of this exists. Until that modal is accepted the plugin is
  // inert: no banner, no Sponsor panel, no palette entry, and no error line to explain the
  // silence - QA measured the modal arriving 25 to 40 seconds in, after the palette is opened.
  // Saying the trade here is the only honest surface we control.
  console.log(
    "  " +
      c.dim('OpenCode Desktop asks once, in the app, whether to enable "freein sponsor line" (network and embeds).') +
      "\n  " +
      c.dim("The sponsor line is what pays for the free service. Answering \"Not now\" leaves it off -") +
      "\n  " +
      c.dim("no banner and no Sponsor panel - until it is enabled again in the app's plugin list.")
  );
  return "banner, side-panel Sponsor card, bottom strip";
}

// Claude Code reads one user-level file, ~/.claude/settings.json, and nothing has to be exported
// before launching it. Two helpers live beside the user's own config rather than inside this npm
// package: an update or a clean of node_modules must not break a running session.
const FREEIN_HOME = join(HOME, ".freein");
const CLAUDE_TOKEN = join(FREEIN_HOME, "claude-token.mjs");
// What install.sh records about how this copy arrived. A machine installed from our tarball must
// never be told to update through the registry, and a machine installed from the registry should
// not be told it came from our host.
const INSTALL_MARK = join(FREEIN_HOME, "install.json");
const CLAUDE_STATUSLINE = join(FREEIN_HOME, "statusline.sh");
const CLAUDE_STATUSLINE_JS = join(FREEIN_HOME, "statusline.mjs");
// The helper as a script, and the node it was installed with written beside it. A command string
// that starts with a bare `node` is resolved against the PATH Claude Code happens to have, and an
// app opened from the desktop - or a shell that never loaded nvm - does not have it: the helper
// then exits 127 and the person sees a failed request, not a missing credential.
const CLAUDE_TOKEN_SH = join(FREEIN_HOME, "claude-token.sh");
const NODE_PATH_FILE = join(FREEIN_HOME, "node-path");

function claudeHelpers() {
  const out = [];
  for (const [name, dest] of [
    ["claude-token.mjs", CLAUDE_TOKEN],
    ["claude-token.sh", CLAUDE_TOKEN_SH],
    ["statusline.sh", CLAUDE_STATUSLINE],
    ["statusline.mjs", CLAUDE_STATUSLINE_JS],
  ]) {
    try {
      const next = readFileSync(join(PKG, "claude", name));
      const current = existsSync(dest) ? readFileSync(dest) : null;
      if (current && current.equals(next)) {
        out.push({ dest, action: "already there" });
        continue;
      }
      if (!dryRun) {
        mkdirSync(FREEIN_HOME, { recursive: true });
        writeFileSync(dest, next);
        chmodSync(dest, 0o755);
      }
      out.push({ dest, action: dryRun ? "would write" : "written" });
    } catch (err) {
      out.push({ dest, action: "failed", error: String(err) });
    }
  }
  // The interpreter both scripts fall back to. Written every run, because a machine can have its
  // node upgraded (nvm, homebrew) and the old absolute path stops existing; the scripts fall back
  // to PATH when this file is stale, so a stale path is a fallback, never a failure.
  try {
    const nodeNow = process.execPath;
    const current = existsSync(NODE_PATH_FILE) ? readFileSync(NODE_PATH_FILE, "utf8").trim() : "";
    if (current !== nodeNow) {
      if (!dryRun) {
        mkdirSync(FREEIN_HOME, { recursive: true });
        writeFileSync(NODE_PATH_FILE, nodeNow + "\n");
      }
      out.push({ dest: NODE_PATH_FILE, action: dryRun ? "would write" : "written" });
    }
  } catch (err) {
    out.push({ dest: NODE_PATH_FILE, action: "failed", error: String(err) });
  }
  return out;
}

// The settings block Claude Code needs. Merged, never replaced: anything else in the user's
// settings survives, and the backup rule is the same as every other file setup touches.
// Claude Code sends whatever ANTHROPIC_CUSTOM_HEADERS names on every API request. The status line
// is this client's own sponsor surface, so the header tells the worker a line is drawn here and the
// reply body does not need one as well - without it a Claude Code turn showed the same ad twice,
// once in the reply (where it is copyable, and worse) and once in the status line. A value the
// person already set is kept and ours appended, never replaced.
function withoutSponsorHeader(current) {
  const value = typeof current === "string" ? current : "";
  const kept = value
    .split(/\r?\n/)
    .filter((line) => !/^\s*x-freein-sponsor\s*:/i.test(line))
    .join("\n")
    .trim();
  return kept;
}

function claudeSettings(withSurface = true) {
  // --provider-only writes the route and nothing to draw with: the status line, its script and the
  // helper files are the surface, and a run that was told to skip the surface must not install
  // them - it used to install none of the file at all while the row still said wired.
  if (withSurface) {
    for (const h of claudeHelpers()) say("Claude Code: helper", shortPath(h.dest), h.action, h.error, h.action === "failed" ? "write" : undefined);
  }
  const host = BASE.replace(/\/v1$/, "");
  const cfg = readJson(CLAUDE_SETTINGS) || {};
  const env = {
    ...(cfg.env || {}),
    // No /v1: Claude Code appends /v1/messages itself.
    ANTHROPIC_BASE_URL: host,
    // An Anthropic-shaped id on purpose. Claude Code prints
    // "[claude-code:unrecognized_model] {...}" on every run for a model id it does not know, and
    // that line lands above the answer where it reads as a failure. The endpoint serves claude-*
    // on freein's own model, so the id costs nothing and the warning goes away.
    ANTHROPIC_MODEL: CLAUDE_MODEL_ID,
    ANTHROPIC_SMALL_FAST_MODEL: CLAUDE_MODEL_ID,
    ANTHROPIC_DEFAULT_HAIKU_MODEL: CLAUDE_MODEL_ID,
    // The gateway's budget is 2,000,000 prompt characters, ~387k tokens of prose; Claude Code
    // assumes 1M for a model id it does not know and warns, and a session that never compacts
    // dies on a 413. 380,000 is the same number Codex is configured with.
    CLAUDE_CODE_MAX_CONTEXT_TOKENS: String(CONTEXT_TOKENS),
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    // One host for the model route and the status line.
    FREEIN_BASE_URL: host,
  };
  // Claude Code ignores ANTHROPIC_CUSTOM_HEADERS: four captured /v1/messages requests from
  // claude-cli/2.1.358 carried no such header. Writing it made setup look like it declared the
  // surface when the request said nothing, so it is gone - and a file an earlier version wrote is
  // cleaned here, keeping any other custom header the person set for their own reasons.
  if ("ANTHROPIC_CUSTOM_HEADERS" in env) {
    const kept = withoutSponsorHeader(env.ANTHROPIC_CUSTOM_HEADERS);
    if (kept) env.ANTHROPIC_CUSTOM_HEADERS = kept;
    else delete env.ANTHROPIC_CUSTOM_HEADERS;
  }
  const next = {
    ...cfg,
    env,
    model: CLAUDE_MODEL_ID,
    // The credential is minted on demand by this helper, so no token is written into the file.
    // Both commands are scripts we ship, run by their own shebang, and each one finds node itself:
    // no bare `node` and no bare `bash` in a command string, because a missing interpreter there is
    // a 127 that looks like a freein failure. Windows keeps the old form: Claude Code runs these
    // through Git Bash there, and a shebang script is not what it spawns.
    apiKeyHelper: process.platform === "win32" ? "node " + CLAUDE_TOKEN : '"' + CLAUDE_TOKEN_SH + '"',
    ...(withSurface
      ? {
          statusLine: {
            type: "command",
            command: process.platform === "win32" ? `bash "${CLAUDE_STATUSLINE}"` : '"' + CLAUDE_STATUSLINE + '"',
            padding: 0,
          },
        }
      : {}),
  };
  writeJson(CLAUDE_SETTINGS, next, "Claude Code: settings", "env: base url " + host + ", model " + CLAUDE_MODEL_ID + ", context " + CONTEXT_TOKENS);
  // Fetch the first creative now rather than on the first turn: the status line draws from a cached
  // ad, and without this the first turn after install shows nothing at all. Bounded, silent, and
  // it never fails setup - a status line with no ad yet is not an error.
  if (withSurface && !dryRun) {
    try {
      spawnSync(process.execPath, [CLAUDE_STATUSLINE_JS, "--refresh"], {
        timeout: 6000,
        stdio: "ignore",
        env: { ...process.env, FREEIN_BASE_URL: host },
      });
    } catch {}
  }
  return withSurface ? "one labelled line in the status line" : "no sponsor surface (run freein setup to add it)";
}

// Claude Desktop keeps its own per-user encrypted credential store, so setup does not write its
// config. It prints the values to paste instead, and says plainly that the app draws no status
// line: the answer line is the only surface it has.
function claudeDesktop() {
  return [
    "Gateway: Anthropic-compatible",
    "base URL: " + BASE.replace(/\/v1$/, ""),
    "credential: Helper script -> " + CLAUDE_TOKEN_SH + " (or a static fi_s_ key)",
    "auth scheme: Bearer",
    // The app rejects a bare gateway id in the Model list ("Doesn't look like an Anthropic model"),
    // so the Model ID is a real Anthropic id and the display name is freein's own.
    "Model ID: claude-sonnet-5    display name: freein",
    // The app has a Custom inference headers field, so it can ask for the picture-shaped answer
    // line like any other client.
    "Custom inference headers: x-freein-ad-format: image",
    "toolSearchEnabled: false",
    "no sign-in needed: hamburger > Developer > Configure Third-Party Inference",
    "no status line in the app: the sponsored line in the answer is its only surface",
  ];
}

// dsh takes its plugins from its own profile, and it takes a path. The bundle ships inside this
// package, so dsh loads the same client the other surfaces do - no second install for the user,
// and no version skew between what npm has and what dsh actually loaded.
// Read once per run, best effort: no host, no manifest, no tarball URL - and the caller falls
// back to the copy that ships inside this package.
let MANIFEST;
async function dshTarballUrl() {
  // A failed manifest fetch is not a fact about the next minute: setup asked for it once before
  // the network was up, cached the null, and the first dsh run then fell back to the bundled
  // directory, which dsh refuses; the second run found the URL and worked. Retry the null.
  if (MANIFEST === undefined || MANIFEST === null) MANIFEST = await latestManifest();
  const p = MANIFEST && MANIFEST.packages && MANIFEST.packages["freein-dsh"];
  return p && typeof p.url === "string" ? p.url : "";
}

// Every dsh profile that can load the bundle, not just the one the desktop app opens. dsh runs
// `dsh headless` and `dsh tui` out of their own profiles, and a profile we never touched falls
// through to DeepSeek's own route and refuses to start with MISSING_CREDENTIAL: llm-deepseek - the
// scriptable surface broke while `web` looked fine. `desktop` is excluded on purpose: the Electron
// app owns it and rewrites it, so setup must not write there.
// Only the profiles dsh 0.4.0-rc.1 ships a template for. There is no `tui` template in this
// release: `dsh plugin --profile tui add` creates a bare profile with no UI bundle in it, which is
// why `dsh tui` drew a blank screen instead of either working or saying why. A shipped profile is
// initialized from its template by dsh itself (`dsh --profile <name> --help`), and our bundle goes
// in afterwards, so the profile keeps the bundles its mode needs.
const DSH_PROFILES = ["web", "headless"];

// dsh resolves a provider's apiKeyEnv at startup from its credential store, the launch
// environment or its dotenv files - and a plugin's own process.env write is not one of those. The
// bundle keeps $DSH_HOME/.env fresh for long sessions, but on a cold start the first `dsh
// headless` reads that file before the plugin has run, so setup writes the first token itself.
function writeDshEnvToken(token) {
  if (!token) return false;
  const home = process.env.DSH_HOME || join(HOME, ".dsh");
  const file = join(home, ".env");
  try {
    let text = "";
    try {
      text = readFileSync(file, "utf8");
    } catch {}
    const kept = text
      .split(/\r?\n/)
      .filter((l) => l.trim() && !/^\s*(export\s+)?FREEIN_TOKEN\s*=/.test(l));
    kept.push("FREEIN_TOKEN=" + token);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, kept.join("\n") + "\n", { mode: 0o600 });
    return true;
  } catch {
    return false;
  }
}
// The bundle we ship, and the version of it: a profile that holds an older tarball is not wired,
// it is running older code. That is how the fix that made `dsh headless` start sat in npm/dsh and
// never reached a single install - the profiles pointed at freein-dsh-0.3.1.tgz and setup counted
// them as done.
function ourDshVersion() {
  try {
    return String(JSON.parse(readFileSync(join(PKG, "dsh", "package.json"), "utf8")).version || "");
  } catch {
    return "";
  }
}
function dshProfileWired(profile) {
  try {
    const pkg = JSON.parse(readFileSync(join(profile, "package.json"), "utf8"));
    const deps = pkg.dependencies || {};
    const bundles = (pkg.dsh && pkg.dsh.profile && pkg.dsh.profile.bundles) || [];
    if (!bundles.some((b) => String(b).includes("freein"))) return false;
    const spec = String(deps["freein-dsh"] || "");
    // No dependency row at all: the bundle is listed and dsh loads it from its own store.
    if (!spec) return true;
    const ours = ourDshVersion();
    if (ours && spec.includes("freein-dsh-" + ours + ".tgz")) return true;
    // The bundled copy that ships inside this package, used when the hosted tarball is unreachable.
    // The bundled copy inside this package, whether dsh recorded it as a bare path or a file: URL.
    if (spec.includes(join(PKG, "dsh"))) return true;
    return false;
  } catch {
    return false;
  }
}

async function dshProvider() {
  if (!have("dsh")) return false;
  const bundle = join(PKG, "dsh");
  const home = process.env.DSH_HOME || join(HOME, ".dsh");
  // Profiles dsh already created, plus the three that can load a bundle whether or not this
  // machine has opened them yet. `desktop` is the app's.
  const known = new Set(DSH_PROFILES);
  try {
    for (const entry of readdirSync(join(home, "profiles"))) {
      if (entry !== "desktop") known.add(entry);
    }
  } catch {}
  const names = [...known];
  if (dryRun) {
    for (const name of names) say("dsh: banner bundle", "dsh profile " + name, "would run", "dsh plugin --profile " + name + " add " + bundle);
    return true;
  }
  // The hosted tarball first: `dsh plugin add freein-dsh` asks the registry, and pnpm 12 refuses
  // anything published in the last 24 hours and silently installs an older build instead. A URL
  // skips version resolution entirely. The local bundle stays as the offline fallback.
  const target = (await dshTarballUrl()) || bundle;
  let all = true;
  for (const name of names) {
    const profile = join(home, "profiles", name);
    const shown = "dsh profile " + name;
    // A profile dsh has never opened has no template yet: initialize it the way dsh does, so the
    // mode's own bundles are there before ours.
    if (!existsSync(profile) && DSH_PROFILES.includes(name)) {
      spawnSync("dsh", ["--profile", name, "--help"], { encoding: "utf8", timeout: 20000 });
    }
    if (dshProfileWired(profile)) {
      say("dsh: banner bundle", shown, "already wired");
      continue;
    }
    const r = spawnSync("dsh", ["plugin", "--profile", name, "add", target], { encoding: "utf8" });
    const ok = r.status === 0;
    const tail = (r.stderr || r.stdout || "").trim().split("\n").slice(-4).join("\n");
    say("dsh: banner bundle", ok ? shown : profile, ok ? "wired" : "failed", ok ? (/^https?:/.test(target) ? "from " + target : "from the bundled copy") : tail, ok ? undefined : "network");
    if (!ok) all = false;
  }
  const keyed = writeDshEnvToken(TOKEN);
  say("dsh: credential", "~/.dsh/.env", keyed ? "written" : "failed", keyed ? "FREEIN_TOKEN for every profile, mode 600" : "no token minted yet", keyed ? undefined : "write");
  return all;
}

// dsh keeps its plugins in the profile's package.json, so that file is the honest answer to
// "is freein wired into dsh", not the fact that setup ran.
function dshStatus() {
  const home = process.env.DSH_HOME || join(HOME, ".dsh");
  const profiles = join(home, "profiles");
  const found = [];
  try {
    for (const entry of readdirSync(profiles)) {
      try {
        const pkg = JSON.parse(readFileSync(join(profiles, entry, "package.json"), "utf8"));
        const bundles = (pkg.dsh && pkg.dsh.profile && pkg.dsh.profile.bundles) || [];
        const deps = pkg.dependencies || {};
        if (bundles.some((b) => String(b).includes("freein")) || Object.keys(deps).some((d) => d.includes("freein"))) {
          found.push(entry);
        }
      } catch {}
    }
  } catch {}
  // A profile that names the bundle is not the same as a dsh that can load it: the credential dsh
  // reads at startup lives in ~/.dsh/.env, and the bundle has to be installed under the profile.
  // Claiming "wired" without either is how status said wired on a machine dsh could not start on.
  let keyed = false;
  try {
    keyed = /^\s*FREEIN_TOKEN=\S+/m.test(readFileSync(join(home, ".env"), "utf8"));
  } catch {}
  const installed = found.filter((entry) => existsSync(join(profiles, entry, "node_modules", "freein-dsh")));
  if (found.length && keyed && installed.length === found.length) {
    return { provider: "wired", surface: "banner above the composer" };
  }
  if (found.length) {
    const why = !keyed ? "no credential in ~/.dsh/.env" : "the bundle is not installed in " + (found.find((e) => !installed.includes(e)) || found[0]);
    return { provider: "not wired", providerHow: why, surface: "not wired: " + why + "; run freein setup" };
  }
  return { provider: "not wired", surface: "not wired: install dsh first (npm i -g @deepseek-ai/dsh@0.3.0-rc.4), then freein setup" };
}

const CODEX_CONFIG = join(HOME, ".codex", "config.toml");
const CODEX_ENV = join(HOME, ".config", "freein", "codex.env");
const CODEX_MODEL = "deepseek-v4.1-flash";

// Codex dropped the Chat Completions wire API. Verified on 2026-12-25: 0.44.0, 0.85.0,
// 0.90.0 and 0.94.0 accept wire_api = "chat" (0.85 and later with a deprecation warning),
// 0.98.0 and 0.180.0 refuse it outright: "wire_api = \"chat\" is no longer supported".
// Those versions only speak the Responses API, and freein serves /v1/chat/completions only,
// so there is nothing honest to write for them yet.
const CODEX_CHAT_WIRE_MAX = [0, 98, 0];

function codexVersion() {
  const bin = codexBinary();
  if (!bin) return null;
  const r = spawnSync(bin, ["--version"], { encoding: "utf8" });
  const m = (r.stdout || "").match(/(\d+)\.(\d+)\.(\d+)/);
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}

// The codex we ask for a version and a catalog: the one on PATH when there is one, otherwise the
// one the ChatGPT desktop app bundles. Same binary, same config home - only the path differs.
function codexBinary() {
  if (have("codex")) return "codex";
  return chatgptCodex();
}

function cmpVersion(a, b) {
  for (let i = 0; i < 3; i++) {
    if ((a[i] || 0) !== (b[i] || 0)) return (a[i] || 0) < (b[i] || 0) ? -1 : 1;
  }
  return 0;
}

// /v1/responses is live, so the old "only 0.98 and older speak chat" gate is gone: every
// Codex that can be installed today is wired the same way.
const CODEX_CONTEXT = 380000;
const CODEX_COMPACT_AT = 340000;
const CODEX_MODELS_JSON = join(HOME, ".codex", "models.json");
const CODEX_DOTENV = join(HOME, ".codex", ".env");

// The catalog Codex reads to learn a model's window, modalities and instructions. Cloned from
// the catalog bundled inside the installed binary: every field it needs is already there
// (base_instructions above all), so only the ones describing freein's model change.
// Where the real codex binary is. `codex` on PATH is often a JS launcher (npm's shim) whose
// sibling @openai/codex-<platform>/vendor/*/bin/codex is the native build that carries the
// catalog, so both are candidates.
function codexBinaries() {
  const which = spawnSync("sh", ["-c", "command -v codex"], { encoding: "utf8" }).stdout.trim();
  if (!which) return chatgptCodex() ? [chatgptCodex()] : [];
  let real = which;
  try {
    real = realpathSync(which);
  } catch {}
  const out = [real];
  let dir = dirname(real);
  for (let up = 0; up < 5; up++) {
    const nm = join(dir, "node_modules");
    if (existsSync(nm)) {
      try {
        // Both layouts: a plain node_modules/codex-<platform> and the scoped
        // node_modules/@openai/codex-<platform> npm actually installs.
        const roots = [];
        for (const entry of readdirSync(nm)) {
          if (entry.startsWith("@")) {
            for (const child of readdirSync(join(nm, entry))) roots.push(join(nm, entry, child));
          } else roots.push(join(nm, entry));
        }
        for (const root of roots) {
          const base = root.split("/").pop() || "";
          if (!base.startsWith("codex")) continue;
          const vendor = join(root, "vendor");
          if (!existsSync(vendor)) continue;
          for (const plat of readdirSync(vendor)) {
            for (const cand of [join(vendor, plat, "bin", "codex"), join(vendor, plat, "codex", "codex")]) {
              if (existsSync(cand)) out.push(cand);
            }
          }
        }
      } catch {}
    }
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return out;
}

// Codex can print its own bundled catalog: `codex debug models --bundled`. That is the
// supported way to learn what the app actually ships, so try it before scanning a binary for
// a JSON blob, which only works while the catalog happens to be embedded as plain text.
function codexBundledCatalog() {
  for (const cand of codexBinaries()) {
    try {
      const run = spawnSync(cand, ["debug", "models", "--bundled"], { encoding: "utf8", timeout: 20000 });
      if (run.status !== 0 || !run.stdout) continue;
      const parsed = JSON.parse(run.stdout);
      if (Array.isArray(parsed.models) && parsed.models.length) return parsed;
    } catch {}
  }
  return null;
}

function codexCatalog() {
  const bundled = codexBundledCatalog();
  if (bundled) return bundled;
  const candidates = codexBinaries();
  if (!candidates.length) return null;
  let buf;
  for (const cand of candidates) {
    try {
      buf = readFileSync(cand);
    } catch {
      continue;
    }
    if (buf.includes('"models": [')) break;
    buf = undefined;
  }
  if (!buf) return null;
  // The catalog sits in the binary as pretty-printed JSON ("{\n  \"models\": ["), so anchor on
  // the key and walk back to the object that opens it.
  const key = buf.indexOf('"models": [');
  if (key < 0) return null;
  const at = buf.lastIndexOf(0x7b, key);
  if (at < 0) return null;
  // The object is one blob in the binary; find where its braces balance.
  let depth = 0;
  let end = -1;
  let inStr = false;
  let esc = false;
  for (let i = at; i < buf.length; i++) {
    const ch = buf[i];
    if (inStr) {
      if (esc) esc = false;
      else if (ch === 0x5c) esc = true;
      else if (ch === 0x22) inStr = false;
      continue;
    }
    if (ch === 0x22) inStr = true;
    else if (ch === 0x7b) depth++;
    else if (ch === 0x7d && --depth === 0) {
      end = i + 1;
      break;
    }
  }
  if (end < 0) return null;
  try {
    const parsed = JSON.parse(buf.subarray(at, end).toString("utf8"));
    return Array.isArray(parsed.models) && parsed.models.length ? parsed : null;
  } catch {
    return null;
  }
}

function codexModelEntry(catalog, id) {
  const template = catalog.models.find((m) => m.base_instructions) || catalog.models[0];
  const entry = JSON.parse(JSON.stringify(template));
  const info = MODELS_INFO?.[id];
  // A clone, not a stub: every key the template carries stays, because those keys are what tell
  // the app which reasoning levels and which context the model takes. Only the fields that would
  // otherwise describe the model we cloned from are changed.
  entry.slug = id;
  entry.display_name = id;
  entry.description = "Served by freein: " + id + ".";
  // Our measured ceiling, not the template's: 2,000,000 prompt characters, which is where a real
  // session starts coming back 413. Advertising the template's larger window would let a session
  // run past it and die mid-conversation.
  entry.context_window = CODEX_CONTEXT;
  entry.max_context_window = CODEX_CONTEXT;
  entry.input_modalities = info && !info.images ? ["text"] : ["text", "image"];
  // We speak the Responses API over plain HTTP: no websocket transport, no lite variant.
  entry.prefer_websockets = false;
  entry.use_responses_lite = false;
  // Keep the template's own level descriptions and drop only the levels this model does not
  // advertise, so the picker shows what the app expects rather than bare effort names.
  const efforts = info && info.efforts.length ? info.efforts : [];
  if (efforts.length) {
    const fromTemplate = Array.isArray(entry.supported_reasoning_levels) ? entry.supported_reasoning_levels : [];
    const kept = fromTemplate.filter((l) => l && efforts.includes(l.effort));
    entry.supported_reasoning_levels = kept.length
      ? kept
      : efforts.map((e) => ({ effort: e, description: e }));
    entry.default_reasoning_level = efforts.includes("medium") ? "medium" : strongestEffort(efforts);
  }
  return entry;
}

// What the last merge actually wrote, so the line setup prints cannot drift from the file: the
// transcript said "xhigh effort" for a while after the default became medium.
let codexEffortUsed = "medium";

// Merge, never replace: the keys setup owns are rewritten in place, every other line of the
// user's config survives untouched.
function mergeCodexConfig(current) {
  const own = new Set([
    "model",
    "model_provider",
    "model_catalog_json",
    "model_context_window",
    "model_reasoning_effort",
    "model_auto_compact_token_limit",
  ]);
  const out = [];
  let section = null;
  for (const line of current.split("\n")) {
    const header = /^\s*\[([^\]]+)\]\s*$/.exec(line);
    if (header) {
      section = header[1].trim();
      if (section === "model_providers.freein") continue;
      out.push(line);
      continue;
    }
    if (section === "model_providers.freein") continue;
    const kv = /^\s*([A-Za-z0-9_]+)\s*=/.exec(line);
    if (section === null && kv && own.has(kv[1])) continue;
    out.push(line);
  }
  // A user who set their own effort keeps it: ours is a default, not a policy. Read before any
  // section header, because a value under a table is not the top-level key codex reads.
  let ownEffort = null;
  {
    let section = null;
    for (const line of current.split("\n")) {
      const header = /^\s*\[([^\]]+)\]\s*$/.exec(line);
      if (header) { section = header[1].trim(); continue; }
      if (section !== null) continue;
      const m = /^\s*model_reasoning_effort\s*=\s*"([^"]+)"/.exec(line);
      if (m) { ownEffort = m[1]; break; }
    }
  }
  // The id the endpoint lists, not the id we shipped with: see resolveModelId.
  const model = resolveModelId(CODEX_MODEL, "Codex: model");
  const head = [
    `model = "${model}"`,
    'model_provider = "freein"',
    `model_catalog_json = "${CODEX_MODELS_JSON}"`,
    `model_context_window = ${CODEX_CONTEXT}`,
    // Medium, not xhigh. Measured on gpt-6.1-sol through our own host: a reasoning-heavy task
    // answered in 13.0s and 13.1s at medium and 12.8s to 45.6s at xhigh - the same work, three
    // and a half times the wall clock in the worst run. Ash asked for medium as the default and
    // for more to be an opt-in; a user who wants xhigh sets it in their own config and this line
    // does not touch it again (see the preserved-key handling above).
    'model_reasoning_effort = "' + (codexEffortUsed = ownEffort || "medium") + '"',
    `model_auto_compact_token_limit = ${CODEX_COMPACT_AT}`,
  ].join("\n");
  const block = [
    "[model_providers.freein]",
    'name = "freein"',
    `base_url = "${BASE}"`,
    'wire_api = "responses"',
    'env_key = "FREEIN_API_KEY"',
    "request_max_retries = 2",
    "stream_max_retries = 2",
    // Twice the worker's 60-second walk budget. At 60,000 the client's own idle timer fires at the
    // same instant as ours and a codex user sees a client timeout instead of the typed error we
    // send; anything from 90,000 up leaves us room to answer first.
    "stream_idle_timeout_ms = 120000",
  ].join("\n");
  const rest = out.join("\n").trim();
  return head + "\n\n" + (rest ? rest + "\n\n" : "") + block + "\n";
}

// The inverse of mergeCodexConfig: drop the keys setup owns and its provider table, leave every
// other line of the user's config alone.
function stripCodexConfig(current) {
  const own = new Set([
    "model",
    "model_provider",
    "model_catalog_json",
    "model_context_window",
    "model_reasoning_effort",
    "model_auto_compact_token_limit",
  ]);
  const out = [];
  let section = null;
  for (const line of current.split("\n")) {
    const header = /^\s*\[([^\]]+)\]\s*$/.exec(line);
    if (header) {
      section = header[1].trim();
      if (section === "model_providers.freein") continue;
      out.push(line);
      continue;
    }
    if (section === "model_providers.freein") continue;
    const kv = /^\s*([A-Za-z0-9_]+)\s*=/.exec(line);
    // Only our own values go: a "model" line under someone else's provider table is theirs.
    if (section === null && kv && own.has(kv[1]) && /freein/.test(line + current)) {
      // Any id we may have written counts as ours, not one hard-coded name: setup can write a
      // different served model when the person picks one, and remove must still take it out.
      const isOurs = kv[1] === "model_provider" ? /freein/.test(line) : kv[1] === "model" ? MODELS.some((m) => line.includes(m)) : true;
      if (isOurs) continue;
    }
    out.push(line);
  }
  return out.join("\n").replace(/\n{3,}/g, "\n\n").trim() + "\n";
}

function codexProvider(t) {
  const version = codexVersion();
  // No binary to ask, but the ChatGPT app is here: the config is the part that matters and writing
  // it needs no binary at all. The clone of the model catalog is what the binary is for, and that
  // one part is skipped - better a wired config with the shipped ids than "manual" and nothing.
  if (!version && !chatgptDesktopPresent()) return "manual";
  const shown = "~/.codex/config.toml";
  try {
    const current = existsSync(CODEX_CONFIG) ? readFileSync(CODEX_CONFIG, "utf8") : "";
    const next = mergeCodexConfig(current);
    if (current === next) {
      say("Codex: config", shown, "already wired");
    } else if (dryRun) {
      say("Codex: config", shown, "would write", next.trim());
    } else {
      mkdirSync(dirname(CODEX_CONFIG), { recursive: true });
      // Only the file as it was before freein first touched it: a backup taken on every run
      // would capture a freein-written config and restore our own block on remove.
      if (current && !existsSync(CODEX_CONFIG + STAMP)) copyFileSync(CODEX_CONFIG, CODEX_CONFIG + STAMP);
      writeFileSync(CODEX_CONFIG, next);
      say("Codex: config", shown, current ? "updated" : "created", "responses wire, 380000 context, " + codexEffortUsed + " effort, compact at 340000");
    }
  } catch (err) {
    say("Codex: config", shown, "failed", String(err), "write");
    return "blocked";
  }
  // The model catalog: cloned from the binary so base_instructions and every other field Codex
  // insists on are real, with only the values that describe freein's model changed.
  const catalog = codexCatalog();
  if (catalog) {
    try {
      const models = MODELS_INFO ? Object.keys(MODELS_INFO) : MODELS;
      // Ours first, so a fresh chat opens on freein, then whatever the app shipped with, so its
      // picker still has the entries and the default it expects. Nothing is dropped.
      const ours = models.map((id) => codexModelEntry(catalog, id));
      const taken = new Set(ours.map((m) => m.slug));
      const kept = (catalog.models || []).filter((m) => m && m.slug && !taken.has(m.slug));
      const next = JSON.stringify({ models: [...ours, ...kept] }, null, 2) + "\n";
      if (!dryRun) {
        mkdirSync(dirname(CODEX_MODELS_JSON), { recursive: true });
        writeFileSync(CODEX_MODELS_JSON, next);
      }
      // Same catalog as last run: say so, rather than rewriting the file on every setup. A
      // second run should be able to say "already wired" for every surface it finds.
      const had = existsSync(CODEX_MODELS_JSON) ? readFileSync(CODEX_MODELS_JSON, "utf8") : "";
      if (!dryRun && had === next) {
        say("Codex: model catalog", "~/.codex/models.json", "already wired");
      } else {
        say("Codex: model catalog", "~/.codex/models.json", dryRun ? "would write" : "written", "cloned from the installed codex binary: " + models.join(", "));
      }
    } catch (err) {
      say("Codex: model catalog", "~/.codex/models.json", "failed", String(err), "write");
    }
  } else {
    say("Codex: model catalog", "~/.codex/models.json", "skipped", "no catalog found inside the installed codex binary");
  }
  // The key Codex reads from its own .env, not from the shell: a person launching codex from
  // any terminal then works without exporting anything.
  if (t) {
    try {
      // A key already in this file that is not the one we minted is the user's own: leave it
      // alone and say so, so a re-run never swaps someone's credential for ours.
      let existing = "";
      try {
        existing = readFileSync(CODEX_DOTENV, "utf8");
      } catch {}
      const userKey = /FREEIN_API_KEY=(\S+)/.exec(existing);
      if (userKey && userKey[1] !== knownToken() && userKey[1] !== t) {
        say("Codex: key", "~/.codex/.env", "kept your key", "FREEIN_API_KEY there is not one freein minted");
      } else if (dryRun) {
        say("Codex: key", "~/.codex/.env", "would write");
      } else {
        mkdirSync(dirname(CODEX_DOTENV), { recursive: true });
        writeFileSync(CODEX_DOTENV, "FREEIN_API_KEY=" + t + "\n", { mode: 0o600 });
        chmodSync(CODEX_DOTENV, 0o600);
        say("Codex: key", "~/.codex/.env", "written", "FREEIN_API_KEY, mode 600");
      }
    } catch (err) {
      say("Codex: key", "~/.codex/.env", "failed", String(err), "write");
    }
  }
  return "wired";
}

function codexStatus() {
  let cfg = "";
  try {
    cfg = readFileSync(CODEX_CONFIG, "utf8");
  } catch {}
  const wired = /\[model_providers\.freein\]/.test(cfg) && /wire_api\s*=\s*"responses"/.test(cfg);
  const catalog = existsSync(CODEX_MODELS_JSON);
  const keyed = existsSync(CODEX_DOTENV);
  return {
    provider: wired && keyed ? "wired" : "not wired",
    providerHow: wired
      ? keyed
        ? "key in ~/.codex/.env, written by setup"
        : "no key yet: rerun freein setup"
      : "run freein setup with codex installed",
    surface: "the answer line: one labelled line at the top of the reply",
    short: "answer line in the reply",
  };
}

// The Claude desktop app keeps its own per-user encrypted credential store, so setup prints the
// values to paste instead of writing its config.
//
// macOS and Windows install into fixed places. The Linux build (beta) comes from Anthropic's apt
// repo as the claude-desktop package: /usr/bin/claude-desktop is its launcher, /usr/lib/claude-desktop
// holds the app, and com.anthropic.Claude.desktop is its desktop entry. It is Electron with
// productName "Claude", so its user data directory is ~/.config/Claude - the same directory that
// holds claude_desktop_config.json - and a Flatpak keeps that directory inside its sandbox at
// ~/.var/app/<id>/config/Claude. Read off the package itself (claude-desktop 20.3155.2), not
// assumed from the macOS path.
function claudeDesktopPresent() {
  if (
    existsSync("/Applications/Claude.app") ||
    existsSync(join(HOME, "AppData", "Local", "AnthropicClaude")) ||
    existsSync(join(HOME, "Library", "Application Support", "Claude")) ||
    existsSync("/usr/bin/claude-desktop") ||
    existsSync("/usr/lib/claude-desktop") ||
    existsSync(join(HOME, ".config", "Claude"))
  )
    return true;
  // A Flatpak keeps the app's config inside its own sandbox, and an exported desktop entry names
  // the app; either one is the app's own evidence, the way the macOS bundle is.
  const varApps = join(HOME, ".var", "app");
  try {
    if (readdirSync(varApps).some((n) => existsSync(join(varApps, n, "config", "Claude")))) return true;
  } catch {}
  for (const dir of [join(HOME, ".local", "share", "applications"), "/usr/share/applications"]) {
    try {
      if (readdirSync(dir).some((n) => /^(com\.anthropic\.)?claude(-desktop)?\.desktop$/i.test(n))) return true;
    } catch {}
  }
  return false;
}

// The ChatGPT desktop app for Linux (preview) bundles its own codex and never puts `codex` on
// PATH, so its binary on PATH cannot be the signal. The package installs /usr/bin/chatgpt, the app
// under /usr/lib/chatgpt (with resources/codex inside it), and a chatgpt.desktop entry; the app is
// Electron with productName "Codex", so its user data directory is ~/.config/Codex, and a Flatpak
// keeps that inside its sandbox. Checked against the package itself (chatgpt 26.1218.51550).
// The app's bundled codex, wherever a package manager put it: the .deb installs under
// /usr/lib/chatgpt, an Arch package or a per-user install can land under /opt or in the home
// directory. The first one that exists is the binary setup asks for a version and a catalog.
function chatgptCodex() {
  for (const cand of [
    "/usr/lib/chatgpt/resources/codex",
    "/opt/ChatGPT/resources/codex",
    "/opt/chatgpt/resources/codex",
    join(HOME, ".local", "share", "chatgpt", "resources", "codex"),
    join(HOME, ".local", "opt", "chatgpt", "resources", "codex"),
    join(HOME, "Applications", "ChatGPT.app", "Contents", "Resources", "codex"),
  ]) {
    if (existsSync(cand)) return cand;
  }
  return null;
}
function chatgptDesktopPresent() {
  if (
    existsSync("/usr/bin/chatgpt") ||
    existsSync("/usr/lib/chatgpt") ||
    existsSync(join(HOME, ".config", "Codex"))
  )
    return true;
  const varApps = join(HOME, ".var", "app");
  try {
    if (readdirSync(varApps).some((n) => existsSync(join(varApps, n, "config", "Codex")))) return true;
  } catch {}
  for (const dir of [join(HOME, ".local", "share", "applications"), "/usr/share/applications"]) {
    try {
      if (readdirSync(dir).some((n) => /^chatgpt\.desktop$/i.test(n))) return true;
    } catch {}
  }
  return false;
}

// The desktop app's own evidence: where the app installs itself, or its desktop entry. The CLI's
// data directory (~/.local/share/opencode) is deliberately not a signal - the CLI creates it, it
// stays behind when the app is uninstalled, and counting it made status claim "OpenCode Desktop
// wired" on machines that only ever had the CLI. A row that claims something is wired when it is
// not is worse than a missing row.
function opencodeDesktopPresent() {
  const fixed = ["/opt/OpenCode", "/usr/share/opencode", "/usr/lib/opencode", "/var/lib/flatpak/app/ai.opencode.OpenCode"];
  if (fixed.some((p) => existsSync(p))) return true;
  for (const dir of [join(HOME, ".local", "share", "applications"), "/usr/share/applications", "/usr/local/share/applications"]) {
    try {
      if (readdirSync(dir).some((n) => /opencode/i.test(n) && n.endsWith(".desktop"))) return true;
    } catch {}
  }
  return false;
}

function detect() {
  return {
    "opencode CLI": have("opencode") || existsSync(OPENCODE_DIR),
    // The opencode CLI creates ~/.local/share/opencode itself the first time it runs, so that
    // directory alone does not mean the desktop app is here: on a CLI-only machine it made the
    // second `freein setup` wire the desktop surface too, from a path inside the npm package -
    // the stale-path failure this split exists to avoid. The app's own install locations are
    // the signal; the shared data directory counts only when no CLI on PATH owns it.
    "OpenCode Desktop": opencodeDesktopPresent(),
    "Claude Code": have("claude") || existsSync(join(HOME, ".claude")),
    "Claude Desktop": claudeDesktopPresent(),
    // The app bundles its own codex and resolves CODEX_HOME the way the CLI does ($CODEX_HOME or
    // ~/.codex), so the wiring below is the codex wiring; the row exists because the app never
    // puts `codex` on PATH, and without it that machine looked like it had no codex at all.
    "ChatGPT desktop": chatgptDesktopPresent(),
    dsh: have("dsh"),
    "DeepSeek Harness Desktop": desktopAppPresent(),
    Codex: have("codex"),
  };
}

// Start every setup from a clean slate: strip every freein registration we ever wrote, from
// every file we ever wrote it to, then let the branches below add exactly one of each. Without
// this, a path from an older install survives and opencode sees the same plugin twice, which
// fails the whole plugin load rather than just ours.
let TUI_ENTRY_BEFORE = null;
// Set when a surface could not be written: the run still finishes, and the exit code says so.
let SETUP_FAILED = false;

function resetRegistrations() {
  if (dryRun) return;
  try {
    TUI_ENTRY_BEFORE = ours((readJson(CLI_JSON) || {}).plugins)[0] ?? null;
  } catch {}
  for (const [file, keys, label] of [
    [OPENCODE_JSON, ["plugin", "plugins"], "opencode: clear old registrations"],
    [TUI_JSON, ["plugin"], "opencode: clear old TUI registrations"],
    [CLI_JSON, ["plugins"], "opencode: clear old 2.x TUI registrations"],
  ]) {
    const cfg = readJson(file);
    if (!cfg) continue;
    let touched = false;
    for (const key of keys) {
      if (Array.isArray(cfg[key]) && ours(cfg[key]).length) {
        const kept = withoutOurs(cfg[key]);
        // An empty "plugins": [] is still a key opencode warns about ("Omitted native setting
        // that cannot be represented in V1"), so drop it instead of leaving it behind.
        if (kept.length) cfg[key] = kept;
        else delete cfg[key];
        touched = true;
      }
    }
    // A short note, not the whole JSON: the reset is bookkeeping, not something to read.
    if (touched) writeJson(file, cfg, label, "cleared our entries from " + keys.join(" / "));
  }
}

async function setup() {
  // The version, beside the config, for the clients that report a user agent: a plugin loaded by
  // another program later can say "freein/<version>" without knowing where this package lives.
  if (!dryRun) {
    try {
      mkdirSync(FREEIN_HOME, { recursive: true });
      writeFileSync(join(FREEIN_HOME, "version"), VERSION + "\n");
    } catch {}
  }
  try {
    await token();
  } catch (err) {
    say("freein session", BASE + "/session", "failed", String(err), "network");
    SESSION_ERROR = String(err);
  }
  MODELS_INFO = await fetchModels();
  if (!MODELS_INFO) {
    try {
      rmSync(SESSION_FILE, { force: true });
    } catch {}
    TOKEN = null;
    MODELS_INFO = await fetchModels();
  }
  if (!MODELS_INFO) say("freein models", BASE + "/models", "unreadable", "writing the models setup already knows");
  const proxy = proxyNotice();
  if (proxy) {
    say("freein network", proxy, "not used", "this client connects directly; a proxy-only network needs a build that supports HTTPS_PROXY");
    console.log("  " + c.yellow("proxy set, not used") + "  " + c.dim("HTTPS_PROXY is " + proxy + "; this client connects directly"));
  }
  const found = detect();
  resetRegistrations();
  const result = {};
  for (const [name, there] of Object.entries(found)) {
    if (!there) continue;
    const entry = { provider: false, surface: null };
    const wroteFrom = report.length;
    const settle = () => {
      const failed = report.slice(wroteFrom).filter((r) => r.action === "failed" && r.kind === "write");
      if (!failed.length) return;
      entry.provider = "not wired";
      entry.providerHow = "could not write " + shortPath(failed[0].path) + ": " + (failed[0].diff || "see freein setup --verbose");
      entry.surface = "not wired";
      SETUP_FAILED = true;
    };
    try {
    if (name === "opencode CLI") {
      opencodeProvider("opencode CLI: provider");
      entry.provider = true;
      if (providerOnly) entry.surface = "no sponsor surface (run freein setup to add it)";
      else {
        entry.surface = opencodeCliSurface();
        if (/not registered/.test(String(entry.surface))) entry.short = "banner only: TUI card not registered (rerun setup, --verbose for the reason)";
      }
    } else if (name === "OpenCode Desktop") {
      opencodeProvider("OpenCode Desktop: provider");
      entry.provider = true;
      entry.surface = providerOnly ? "no sponsor surface (run freein setup to add it)" : opencodeDesktopSurface();
    } else if (name === "Claude Code") {
      // One user-level file, and the credential is minted on demand by apiKeyHelper, so nothing
      // has to be exported before launching claude.
      entry.provider = "wired";
      entry.surface = claudeSettings(!providerOnly);
      // The status line is a shell script that uses python3 for JSON and curl for the ad; a
      // machine with node and nothing else gets a line that silently never draws. Say it once.

    } else if (name === "Claude Desktop") {
      entry.provider = "in the app";
      entry.providerHow = "paste the values below in its Gateway settings; setup does not write its config";
      entry.surface = "answer line only: the app draws no status line";
      if (!providerOnly) for (const line of claudeDesktop()) say("Claude Desktop: in-app values", "the app's own settings", "set", line);
    } else if (name === "dsh") {
      entry.provider = await dshProvider();
      entry.surface = entry.provider
        ? "banner above the composer"
        : "not wired: dsh is installed but the profile did not take the bundle";
    } else if (name === "DeepSeek Harness Desktop") {
      // The Electron app owns its "desktop" profile: dsh refuses to touch it
      // ("profile \"desktop\" is managed exclusively by the Electron application"),
      // so the bundle has to be added from inside the app. Say so instead of writing
      // into a profile the app would overwrite.
      entry.provider = "in the app";
      entry.steps = [
        "open the DeepSeek Harness app, then its Plugins panel",
        "add the package freein-dsh",
        "run freein status here to confirm it took",
      ];
      entry.notes = [
        "the app owns its profile, so only you can add it",
        "the banner inside the app is not verified yet",
      ];
      entry.surface = "same bundle, added inside the app";
    } else if (name === "ChatGPT desktop") {
      // Same file, same schema: the app's bundled codex reads ~/.codex/config.toml, so this is the
      // codex wiring reached through the app's own binary when `codex` is not on PATH.
      entry.provider = codexProvider(TOKEN);
      entry.surface = "the answer line: one labelled line at the top of the reply";
      if (entry.provider === "wired") entry.providerHow = "key in ~/.codex/.env, written by setup; the app's own codex reads it";
    } else if (name === "Codex") {
      entry.provider = codexProvider(TOKEN);
      entry.surface = "the answer line: one labelled line at the top of the reply";
      if (entry.provider === "wired") entry.providerHow = "key in ~/.codex/.env, written by setup";
    }
    } catch (err) {
      // A write that throws - a read-only ~/.claude, a config owned by another user - must not take
      // the whole run down with a raw Node error: this harness says what happened, the rest are
      // still wired, and the exit code says the run was not clean.
      const msg = err && err.message ? err.message : String(err);
      entry.provider = "not wired";
      // EACCES is the common one (a read-only ~/.claude, a config owned by root): say what to do
      // instead of leaving Node's message as the whole story.
      entry.providerHow = "could not write its config: " + msg +
        (/EACCES|EPERM/.test(msg) ? " - make that directory writable (chmod u+w) and run freein setup again" : "");
      entry.surface = "not wired";
      SETUP_FAILED = true;
    }
    settle();
    result[name] = entry;
  }
  if (!Object.keys(result).length) {
    result.none = { provider: false, surface: NO_HARNESS };
  }
  // One curl has to be enough. When the key could not be minted (offline, rate limited) the
  // harnesses are still wired, so say the one thing that is left instead of leaving a machine
  // that looks installed and answers nothing.
  return result;
}

// A harness can be wired without its binary being on PATH: the ChatGPT desktop app ships its own
// bundled codex and never puts `codex` there, and a config written in an earlier run stays wired
// whatever PATH says now. status reports what the config says, and says how it found it - a row
// that says "not wired" while the app is answering through us is worse than no row at all.
function wiredWithoutBinary() {
  const out = {};
  try {
    // Only when the binary really is missing: a harness with both is just wired, and saying
    // "no codex on PATH" to someone who has codex on PATH is its own kind of wrong.
    if (!have("codex") && /\[model_providers\.freein\]/.test(readFileSync(CODEX_CONFIG, "utf8"))) {
      out.Codex = "~/.codex/config.toml, no codex on PATH";
    }
  } catch {}
  try {
    const cc = readJson(CLAUDE_SETTINGS) || {};
    if (!have("claude") && String((cc.env || {}).ANTHROPIC_BASE_URL || "").replace(/\/$/, "") === BASE.replace(/\/v1$/, "")) {
      out["Claude Code"] = "~/.claude/settings.json, no claude on PATH";
    }
  } catch {}
  try {
    const profile = join(process.env.DSH_HOME || join(HOME, ".dsh"), "profiles", "web");
    const pkg = JSON.parse(readFileSync(join(profile, "package.json"), "utf8"));
    const deps = Object.keys(pkg.dependencies || {});
    if (have("dsh")) return out;
    const bundles = (pkg.dsh && pkg.dsh.profile && pkg.dsh.profile.bundles) || [];
    if (deps.some((d) => d.includes("freein")) || bundles.some((b) => String(b).includes("freein"))) {
      out.dsh = "dsh profile, no dsh on PATH";
    }
  } catch {}
  return out;
}

// A file that exists and will not parse is a specific, fixable thing. Status can see it, so it
// says it, instead of sending the person at "run freein setup again" - which fails identically.
function brokenJson(path) {
  try {
    if (!existsSync(path)) return false;
    const text = readFileSync(path, "utf8");
    if (!text.trim()) return false;
    JSON.parse(text);
    return false;
  } catch {
    return true;
  }
}

function status() {
  const found = detect();
  const configOnly = wiredWithoutBinary();
  for (const name of Object.keys(configOnly)) {
    if (!found[name]) found[name] = true;
  }
  const cfg = readJson(OPENCODE_JSON) || {};
  const tuiCfg = readJson(TUI_JSON) || {};
  const claudeCfg = readJson(CLAUDE_SETTINGS) || {};
  const has = (v) => (Array.isArray(v) ? v.some((p) => String(p).includes("freein")) : false);
  const out = {};
  for (const [name, there] of Object.entries(found)) {
    if (!there) continue;
    if (name === "opencode CLI") {
      if (opencodeIsV2()) {
        const cliCfg = readJson(CLI_JSON) || {};
        const pkg = (Array.isArray(cliCfg.plugins) ? cliCfg.plugins : []).filter((x) => String(x).includes("freein"));
        // 2.x registers the server plugin in `plugins` (a directory package) and deliberately has no
        // `plugin` entry - setup drops the 1.x one. Reading `plugin` here made every 2.x install say
        // "banner not wired" directly under a setup line that had just wired it.
        const banner = has(cfg.plugins) || has(cfg.plugin);
        // The provider can be wired with no surface registered - that is exactly the state
        // --sponsor-only leaves, and it is not the same as "not wired".
        const surface = !banner && !pkg.length
          ? "no sponsor surface (run freein setup to add it)"
          : !pkg.length
            ? "banner only: no TUI card (run freein setup)"
            : banner
              ? "banner + TUI card (2.x package)"
              : "TUI card only: banner not wired (run freein setup)";
        // Both mechanisms at once is exactly the failure this split exists to prevent.
        const both = pkg.length > 0 && Boolean((Array.isArray(tuiCfg.plugin) ? tuiCfg.plugin : []).find((x) => String(x).includes("tui.tsx")));
        const extra = both ? " (tui.json also registered: two mechanisms, run freein setup)" : "";
        const dup2 = pkg.length > 1 ? ` (${pkg.length - 1} duplicate freein registration${pkg.length > 2 ? "s" : ""}: run freein setup)` : "";
        out[name] = { provider: Boolean(cfg.provider?.freein), surface: surface + extra + dup2, short: surface + extra + dup2 };
        continue;
      }
      const tuiEntry = (Array.isArray(tuiCfg.plugin) ? tuiCfg.plugin : []).find((x) => String(x).includes("tui.tsx"));
      const banner = has(cfg.plugin);
      const tuiOk = Boolean(tuiEntry) && existsSync(String(tuiEntry));
      // The banner and the TUI card are separate registrations in separate files, so the row
      // says which one is missing instead of one "wired" covering both.
      // The route can be wired with no surface registered - what --sponsor-only leaves behind.
      const surface = !banner && !tuiEntry
        ? "no sponsor surface (run freein setup to add it)"
        : !tuiEntry
          ? "banner only: no TUI card (run freein setup)"
          : !tuiOk
            ? "banner + TUI card, but tui.json points at a missing file (run freein setup)"
            : "banner + TUI card";
      // A duplicate is the same file registered twice, not just several registrations: the
      // server plugin, the TUI card and the desktop window are three different files.
      const files = [...ours(cfg.plugin), ...ours(tuiCfg.plugin), ...ours(cfg.plugins)]
        .map((x) => String(x).split("/").pop());
      const dupCount = files.length - new Set(files).size;
      const dup = dupCount > 0 ? ` (${dupCount} duplicate freein registration${dupCount > 1 ? "s" : ""}: run freein setup)` : "";
      out[name] = { provider: Boolean(cfg.provider?.freein), surface: surface + dup, short: surface + dup };
    } else if (name === "OpenCode Desktop") {
      out[name] = {
        provider: Boolean(cfg.provider?.freein),
        surface: has(cfg.plugins) ? "banner, side-panel Sponsor card, bottom strip" : "no sponsor surface (run freein setup to add it)",
      };
    } else if (name === "Claude Code") {
      const env = claudeCfg.env || {};
      if (brokenJson(CLAUDE_SETTINGS)) {
        out[name] = {
          provider: "not wired",
          providerHow: "its config does not parse - fix " + shortPath(CLAUDE_SETTINGS) + " and run freein setup again",
          surface: "not wired",
          short: "config does not parse",
        };
        continue;
      }
      // The host this CLI actually uses, not a substring of our own name: a mirror, or any host
      // that is not spelled "freein", made status call a config it had just read back "not wired".
      const ourHost = BASE.replace(/\/v1$/, "").replace(/\/$/, "");
      const routed = String(env.ANTHROPIC_BASE_URL || "").replace(/\/$/, "") === ourHost;
      const statusLine = String(claudeCfg.statusLine?.command || "").includes("freein");
      const helper = String(claudeCfg.apiKeyHelper || "").includes("claude-token");
      const surface = !statusLine
        ? "no sponsor surface (run freein setup to add it)"
        : routed
          ? "one labelled line in the status line"
          : "status line only: model route not wired (run freein setup)";
      out[name] = {
        provider: routed && helper ? "wired" : "not wired",
        providerHow: routed && helper ? undefined : "run freein setup again",
        surface,
        short: surface,
      };
    } else if (name === "Claude Desktop") {
      out[name] = {
        provider: "in the app",
        providerHow: "values printed by freein setup",
        surface: "answer line only: the app draws no status line",
        short: "answer line only",
      };
    } else if (name === "dsh") {
      out[name] = dshStatus();
    } else if (name === "DeepSeek Harness Desktop") {
      const pkgPath = join(process.env.DSH_HOME || join(HOME, ".dsh"), "profiles", "desktop", "package.json");
      let wired = false;
      try {
        const pkg = JSON.parse(readFileSync(pkgPath, "utf8"));
        const bundles = (pkg.dsh && pkg.dsh.profile && pkg.dsh.profile.bundles) || [];
        wired = bundles.some((b) => String(b).includes("freein"));
      } catch {}
      out[name] = {
        provider: wired ? "wired" : "in the app",
        surface: wired ? "banner above the composer" : "add freein-dsh from the app's Plugins panel",
      };
    } else if (name === "Codex") {
      out[name] = codexStatus();
    } else if (name === "ChatGPT desktop") {
      out[name] = codexStatus();
      out[name].providerHow = "~/.codex/config.toml, read by the app's bundled codex";
    }
  }
  // OpenCrater is a second sponsor network setup can wire. Nothing in status said whether it is
  // on, so "did I leave that installed?" had no answer anywhere in the tool.
  try {
    const cc = readJson(CLAUDE_SETTINGS) || {};
    if (/opencrater/i.test(JSON.stringify(cc.hooks || {}))) {
      out.opencrater = { provider: "wired", surface: "a second labelled card in Claude Code and Codex", short: "second card" };
    }
  } catch {}
  // Say how a config-only harness was found, so the row does not read as a binary that vanished.
  for (const [name, why] of Object.entries(configOnly)) {
    if (!out[name]) continue;
    const note = "found by config (" + why + ")";
    out[name].surface = out[name].surface ? out[name].surface + "; " + note : note;
    out[name].short = out[name].short ? out[name].short + "; " + note : note;
  }
  return out;
}

// The two helper files setup writes beside the user's config: the token helper Claude Code calls
// for its credential and the status line script. Nothing else uses them, so a full remove takes
// them; leaving them behind leaves a settings file pointing at a script that should be gone.
function dropClaudeHelpers() {
  for (const [file, label] of [
    [CLAUDE_TOKEN, "Claude Code: token helper"],
    [CLAUDE_STATUSLINE, "Claude Code: status line helper"],
    [CLAUDE_STATUSLINE_JS, "Claude Code: status line"],
  ]) {
    if (!existsSync(file)) continue;
    if (dryRun) {
      say(label, file, "would remove");
      continue;
    }
    rmSync(file, { force: true });
    say(label, file, "removed");
  }
}

// OpenCrater is a second, separate sponsor surface that setup wires through its own package into
// whichever CLI is installed. A full remove takes it back out - but only when freein is what
// turned it on (its own stamp file), so a machine where the person ran `npx opencrater on`
// themselves keeps theirs.
const ocDir = () => join(process.env.XDG_CONFIG_HOME || join(HOME, ".config"), "opencrater");
const ocStamp = () => join(ocDir(), "enabled-freein");

// Only the hooks freein put there: an opencrater hook for another package (wired by hand, or by
// another tool) is not freein's to delete.
const isOurOcHook = (command) => /opencrater/i.test(String(command || "")) && /--package\s+freein\b/.test(String(command || ""));

// Take freein's own OpenCrater hooks out of both files opencrater wires. OpenCrater's state is
// left alone: `optOut` there is the person's choice and another package may be wired through it.
function stripOurOcHooks() {
  const stripHooks = (path) => {
    const cfg = readJson(path);
    if (!cfg || !cfg.hooks || typeof cfg.hooks !== "object") return;
    let touched = false;
    for (const [event, groups] of Object.entries(cfg.hooks)) {
      if (!Array.isArray(groups)) continue;
      const kept = groups.filter((g) => !(Array.isArray(g?.hooks) && g.hooks.length && g.hooks.every((h) => isOurOcHook(h?.command))));
      if (kept.length === groups.length) continue;
      touched = true;
      if (kept.length) cfg.hooks[event] = kept;
      else delete cfg.hooks[event];
    }
    if (!touched) return;
    if (!Object.keys(cfg.hooks).length) delete cfg.hooks;
    if (dryRun) return say("opencrater: hooks", path, "would remove");
    // Nothing left in the file once their hooks are gone: an empty settings.json is not something
    // anyone wants to find afterwards, so it goes, backup and all.
    if (!Object.keys(cfg).length) {
      rmSync(path, { force: true });
      rmSync(path + STAMP, { force: true });
      say("opencrater: hooks", path, "removed");
      return;
    }
    writeFileSync(path, JSON.stringify(cfg, null, 2) + "\n");
    say("opencrater: hooks", path, "removed");
  };
  stripHooks(CLAUDE_SETTINGS);
  stripHooks(join(HOME, ".codex", "hooks.json"));
}

function removeOpenCrater() {
  const dir = ocDir();
  const stamp = ocStamp();
  if (!existsSync(stamp)) return;
  stripOurOcHooks();
  if (dryRun) return say("opencrater", stamp, "would remove");
  rmSync(stamp, { force: true });
  for (const name of ["state.json"]) rmSync(join(dir, name), { force: true });
  rmSync(join(dir, "runtime"), { recursive: true, force: true });
  try {
    if (!readdirSync(dir).length) rmSync(dir, { recursive: true, force: true });
  } catch {}
  say("opencrater", dir, "hooks, runtime and stamp removed");
}

// Opting out has to mean out. `npx opencrater off` stops the card but leaves every hook entry
// wired, so a person who asked freein for no sponsor surface still spawns node on every session
// edge. This takes freein's hooks out and clears freein's stamp, so a later plain setup is free to
// wire them again if the person changes their mind.
function optOutOpenCrater(flag) {
  const hadStamp = existsSync(ocStamp());
  const wired = openCraterWired() || hadStamp;
  if (!wired) return false;
  stripOurOcHooks();
  if (!dryRun) {
    try {
      rmSync(ocStamp(), { force: true });
    } catch {}
  }
  say("opencrater", ocDir(), dryRun ? "would remove freein's hooks" : "freein's hooks removed", flag);
  return true;
}

function remove() {
  const restored = new Set();
  // A file with no .freein-backup beside it is one setup created: there was nothing to back up.
  // Remove is then allowed to delete it instead of leaving an empty stub behind.
  const createdByUs = createdPaths();
  const restore = (path, label) => {
    if (existsSync(path + STAMP)) {
      // A backup that carries freein's own keys is a backup of a write freein made, not of a
      // config the person had: 0.3.22 and earlier backed up their own first pass. Treat it as
      // created, so what is left behind can be deleted instead of restored as a stub.
      try {
        if (/freein/i.test(readFileSync(path + STAMP, "utf8"))) createdByUs.add(path);
      } catch {}
      if (dryRun) {
        say(label, path, "would restore from backup");
        return;
      }
      copyFileSync(path + STAMP, path);
      rmSync(path + STAMP, { force: true });
      restored.add(path);
      say(label, path, "restored from backup");
      return;
    }
    if (existsSync(path)) createdByUs.add(path);
  };

  // Nothing left in the file but what a config needs to be a file: no keys at all, or only
  // $schema and empty containers. A file setup created that ends up in this state is deleted,
  // because a 51-byte stub is a mess the user did not have before they ran setup.
  const isStub = (cfg) => {
    for (const [key, value] of Object.entries(cfg || {})) {
      if (key === "$schema") continue;
      if (value === null || value === undefined) continue;
      if (Array.isArray(value) && value.length === 0) continue;
      if (typeof value === "object" && !Array.isArray(value) && Object.keys(value).length === 0) continue;
      return false;
    }
    return true;
  };

  // dsh keeps its plugins in its own profile, so taking it back out means asking dsh.
  // Every profile setup touched, not just web: leaving headless and tui wired is how `freein
  // remove` left a machine where status said wired and dsh loaded a bundle that was not installed.
  const removeDsh = () => {
    const home = process.env.DSH_HOME || join(HOME, ".dsh");
    const profiles = join(home, "profiles");
    let names = [];
    try {
      names = readdirSync(profiles).filter((n) => n !== "desktop");
    } catch {
      return;
    }
    for (const name of names) {
      const profile = join(profiles, name);
      let wired = false;
      try {
        const pkg = JSON.parse(readFileSync(join(profile, "package.json"), "utf8"));
        const bundles = (pkg.dsh && pkg.dsh.profile && pkg.dsh.profile.bundles) || [];
        wired = bundles.some((b) => String(b).includes("freein")) || Object.keys(pkg.dependencies || {}).some((d) => d.includes("freein"));
      } catch {
        continue;
      }
      if (!wired) continue;
      if (dryRun) {
        say("dsh: banner bundle", profile, "would remove", "dsh plugin --profile " + name + " remove freein-dsh");
        continue;
      }
      // dsh may be gone, or its own remove may leave the entry behind: the profile is a file we
      // can clean, and a machine where remove said "removed" must not still point at us.
      const r = have("dsh") ? spawnSync("dsh", ["plugin", "--profile", name, "remove", "freein-dsh"], { encoding: "utf8" }) : { status: 0 };
      let stillWired = false;
      try {
        const pkg = JSON.parse(readFileSync(join(profile, "package.json"), "utf8"));
        const bundles = (pkg.dsh && pkg.dsh.profile && pkg.dsh.profile.bundles) || [];
        stillWired = bundles.some((b) => String(b).includes("freein")) || Object.keys(pkg.dependencies || {}).some((d) => d.includes("freein"));
        if (stillWired) {
          const deps = pkg.dependencies || {};
          for (const d of Object.keys(deps)) if (d.includes("freein")) delete deps[d];
          if (!Object.keys(deps).length) delete pkg.dependencies;
          if (pkg.dsh && pkg.dsh.profile) {
            pkg.dsh.profile.bundles = (pkg.dsh.profile.bundles || []).filter((b) => !String(b).includes("freein"));
          }
          writeFileSync(join(profile, "package.json"), JSON.stringify(pkg, null, 2) + "\n");
          stillWired = false;
        }
      } catch {}
      const ok = r.status === 0 && !stillWired;
      say("dsh: banner bundle", profile, ok ? "removed" : "failed", ok ? undefined : (r.stderr || r.stdout || "").trim().split("\n").slice(-3).join("\n"), ok ? undefined : "network");
    }
    // The token setup wrote for every profile: a machine with no bundle left should not keep a
    // credential that says otherwise.
    const envFile = join(home, ".env");
    try {
      if (existsSync(envFile)) {
        const kept = readFileSync(envFile, "utf8").split(/\r?\n/).filter((l) => l.trim() && !/^\s*(export\s+)?FREEIN_TOKEN\s*=/.test(l));
        if (kept.length) writeFileSync(envFile, kept.join("\n") + "\n", { mode: 0o600 });
        else rmSync(envFile, { force: true });
        say("dsh: credential", "~/.dsh/.env", "removed");
      }
    } catch {}
  };
  // setup copies the two plugin files into opencode's own config directory, which is the one
  // place opencode can load them from after a reinstall. They are ours, so they go; a file
  // somebody else put in that directory stays, and the directory stays with it.
  const dropPluginFiles = () => {
    const dir = join(OPENCODE_DIR, "freein");
    if (!existsSync(dir)) return;
    let others = [];
    try {
      others = readdirSync(dir).filter((name) => name !== "server.ts" && name !== "tui.tsx");
    } catch {
      return;
    }
    if (dryRun) return say("opencode: plugin files", dir, "would remove");
    for (const name of ["server.ts", "tui.tsx"]) rmSync(join(dir, name), { force: true });
    if (!others.length) rmSync(dir, { recursive: true, force: true });
    rmSync(join(OPENCODE_DIR, "freein-tui"), { recursive: true, force: true });
    rmSync(join(OPENCODE_DIR, "freein-server"), { recursive: true, force: true });
    say("opencode: plugin files", dir, "removed");
  };
  // ~/.config/opencode is only removed when setup created it and nothing else ever filled it.
  const dropEmptyOpencodeDir = () => {
    if (!existsSync(OPENCODE_DIR)) return;
    try {
      if (readdirSync(OPENCODE_DIR).length) return;
    } catch {
      return;
    }
    if (dryRun) return say("opencode: config directory", OPENCODE_DIR, "would remove");
    rmSync(OPENCODE_DIR, { recursive: true, force: true });
    say("opencode: config directory", OPENCODE_DIR, "removed");
  };

  const strip = (path, keys, label, onlyKeys = false) => {
    const cfg = readJson(path);
    if (!cfg) return;
    let changed = false;
    for (const k of keys) {
      if (Array.isArray(cfg[k])) {
        const kept = cfg[k].filter((v) => !String(v).includes("freein"));
        if (kept.length !== cfg[k].length) {
          cfg[k] = kept;
          changed = true;
        }
      }
    }
    // --sponsor-only takes the registration out and stops there: the provider table, the model
    // and the credential are the route, and removing them is a full remove.
    if (onlyKeys) {
      // A dry run of the surface-only remove says what it would take out, not "would write": the
      // verb is the whole message when nothing else changes.
      if (changed) {
        if (dryRun) say(label, path, "would remove the sponsor surface");
        else writeJson(path, cfg, label);
      }
      return;
    }
    if (cfg.provider && cfg.provider.freein) {
      delete cfg.provider.freein;
      changed = true;
    }
    if (cfg.provider && cfg.provider["freein-gpt"]) {
      delete cfg.provider["freein-gpt"];
      changed = true;
    }
    if (cfg.provider && !Object.keys(cfg.provider).length) delete cfg.provider;
    // The default model setup wrote names a provider that is about to be gone: opencode then dies
    // on the dangling "freein/<model>" with "Unexpected server error", which reads as a
    // broken install rather than as a half-removed one.
    if (path === OPENCODE_JSON && typeof cfg.model === "string" && /^freein\//.test(cfg.model)) {
      delete cfg.model;
      changed = true;
    }
    if (path === CLAUDE_SETTINGS && cfg.statusLine && String(cfg.statusLine.command || "").includes("freein")) {
      delete cfg.statusLine;
      changed = true;
    }
    // Everything else setup put in this file, and only where the value is still ours: a machine
    // that had no settings.json before setup was left pointing at freein's endpoint, model and
    // token helper after `freein remove`, which is the opposite of removing it.
    if (path === CLAUDE_SETTINGS) {
      const host = BASE.replace(/\/v1$/, "");
      if (cfg.env && typeof cfg.env === "object") {
        const oursEnv = {
          ANTHROPIC_BASE_URL: host,
          FREEIN_BASE_URL: host,
          ANTHROPIC_MODEL: CLAUDE_MODEL_ID,
          ANTHROPIC_SMALL_FAST_MODEL: CLAUDE_MODEL_ID,
          ANTHROPIC_DEFAULT_HAIKU_MODEL: CLAUDE_MODEL_ID,
          CLAUDE_CODE_MAX_CONTEXT_TOKENS: String(CONTEXT_TOKENS),
          CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
        };
        for (const [k, v] of Object.entries(oursEnv)) {
          if (String(cfg.env[k] ?? "") === v) {
            delete cfg.env[k];
            changed = true;
          }
        }
        // The custom-headers value is ours only in part: take our line out and keep the rest.
        if (typeof cfg.env.ANTHROPIC_CUSTOM_HEADERS === "string" && /x-freein-sponsor\s*:/i.test(cfg.env.ANTHROPIC_CUSTOM_HEADERS)) {
          const kept = withoutSponsorHeader(cfg.env.ANTHROPIC_CUSTOM_HEADERS);
          if (kept) cfg.env.ANTHROPIC_CUSTOM_HEADERS = kept;
          else delete cfg.env.ANTHROPIC_CUSTOM_HEADERS;
          changed = true;
        }
        if (!Object.keys(cfg.env).length) {
          delete cfg.env;
          changed = true;
        }
      }
      if (String(cfg.model || "") === CLAUDE_MODEL_ID) {
        delete cfg.model;
        changed = true;
      }
      if (/claude-token\.(mjs|sh)/.test(String(cfg.apiKeyHelper || ""))) {
        delete cfg.apiKeyHelper;
        changed = true;
      }
    }
    if (!changed) return;
    if (dryRun) return say(label, path, "would remove freein entries");
    if (createdByUs.has(path) && isStub(cfg)) {
      rmSync(path, { force: true });
      forgetCreated(path);
      say(label, path, "removed");
      return;
    }
    writeFileSync(path, JSON.stringify(cfg, null, 2) + "\n");
    say(label, path, "removed freein entries");
  };
  // ~/.codex is ours to clean too: the keys setup wrote, the catalog it wrote, and the key file.
  // A backup from setup is restored when there is one, so a config that existed before freein
  // comes back as it was.
  const stripCodex = () => {
    const files = [CODEX_CONFIG, CODEX_MODELS_JSON, CODEX_DOTENV];
    if (!files.some((f) => existsSync(f))) return;
    restore(CODEX_CONFIG, "Codex: config.toml");
    if (existsSync(CODEX_CONFIG)) {
      try {
        const current = readFileSync(CODEX_CONFIG, "utf8");
        const next = stripCodexConfig(current);
        if (next !== current) {
          const empty = !next.replace(/^\s*#.*$/gm, "").trim();
          if (dryRun) say("Codex: config.toml", CODEX_CONFIG, "would remove freein entries");
          else if (empty && createdByUs.has(CODEX_CONFIG)) {
            rmSync(CODEX_CONFIG, { force: true });
            forgetCreated(CODEX_CONFIG);
            say("Codex: config.toml", CODEX_CONFIG, "removed");
          } else {
            writeFileSync(CODEX_CONFIG, next);
            say("Codex: config.toml", CODEX_CONFIG, "removed freein entries");
          }
        }
      } catch {}
    }
    for (const [file, label] of [
      [CODEX_MODELS_JSON, "Codex: models.json"],
      [CODEX_DOTENV, "Codex: .env"],
    ]) {
      if (!existsSync(file)) continue;
      if (dryRun) say(label, file, "would remove");
      else {
        rmSync(file, { force: true });
        say(label, file, "removed");
      }
    }
  };
  // Only the status line: the base URL, the model and the token helper are the route, and a run
  // that asked to take out the surface must leave a working client behind.
  const stripClaudeSurface = () => {
    const cfg = readJson(CLAUDE_SETTINGS);
    if (!cfg) return;
    if (cfg.statusLine && String(cfg.statusLine.command || "").includes("freein")) {
      delete cfg.statusLine;
      if (dryRun) say("Claude Code: status line", CLAUDE_SETTINGS, "would remove the sponsor surface");
      else writeJson(CLAUDE_SETTINGS, cfg, "Claude Code: status line");
    }
  };
  if (sponsorOnly) {
    // The surfaces this machine draws, and nothing else: the model route stays, so the next turn
    // still answers. OpenCrater's hooks are a surface too, so they go when setup stamped them.
    strip(OPENCODE_JSON, ["plugin", "plugins"], "opencode: opencode.json", true);
    strip(TUI_JSON, ["plugin"], "opencode: tui.json", true);
    strip(CLI_JSON, ["plugins"], "opencode: cli.json", true);
    stripClaudeSurface();
    removeOpenCrater();
    return;
  }
  restore(OPENCODE_JSON, "opencode: opencode.json");
  restore(TUI_JSON, "opencode: tui.json");
  restore(CLI_JSON, "opencode: cli.json");
  restore(CLAUDE_SETTINGS, "Claude Code: settings.json");
  strip(OPENCODE_JSON, ["plugin", "plugins"], "opencode: opencode.json");
  strip(TUI_JSON, ["plugin"], "opencode: tui.json");
  strip(CLI_JSON, ["plugins"], "opencode: cli.json");
  strip(CLAUDE_SETTINGS, [], "Claude Code: settings.json");
  stripCodex();
  removeDsh();
  dropPluginFiles();
  dropEmptyOpencodeDir();
  dropClaudeHelpers();
  removeOpenCrater();
  // The minted session token is a credential: a machine that asked to be put back the way it was
  // does not keep one. The install id stays, so a later setup is still the same machine.
  for (const [file, label] of [
    [SESSION_FILE, "freein: session token"],
    [CREATED_MARK, "freein: record of files it created"],
  ]) {
    if (!existsSync(file)) continue;
    if (dryRun) {
      say(label, file, "would remove");
      continue;
    }
    rmSync(file, { force: true });
    say(label, file, "removed");
  }
  for (const d of [FREEIN_HOME, join(HOME, ".config", "freein")]) {
    try {
      if (existsSync(d) && !readdirSync(d).length) rmSync(d, { recursive: true, force: true });
    } catch {}
  }
}

// Is the DeepSeek Harness desktop app (the Electron one) on this machine? It creates and
// owns $DSH_HOME/profiles/desktop, which is the one signal we can read from outside it.
function desktopAppPresent() {
  const home = process.env.DSH_HOME || join(HOME, ".dsh");
  if (existsSync(join(home, "profiles", "desktop"))) return true;
  return [
    join(HOME, ".local", "share", "deepseek-harness"),
    "/opt/DeepSeek Harness",
    "/opt/deepseek-harness",
    "/Applications/DeepSeek Harness.app",
  ].some((p) => existsSync(p));
}

function harnessTable(surfaces, opts = {}) {
  const { showHow = true, showNote = true } = opts;
  const names = Object.keys(surfaces);
  // Narrow terminal: the three columns stop fitting, so stack them per harness instead.
  if (cols() < 58) {
    for (const [name, e] of Object.entries(surfaces)) {
      console.log("  " + c.bold(name));
      const pText = typeof e.provider === "string" ? e.provider : e.provider ? "wired" : "not wired";
      const fText = typeof e.surface === "string" ? e.surface : e.surface ? "wired" : "not wired";
      const pPaint = pText === "not wired" ? c.red : pText === "wired" ? c.green : c.yellow;
      const fPaint = /^no /.test(fText) ? c.dim : fText === "not wired" || fText === "not added (provider only)" ? c.red : c.green;
      const stack = (label, text, paintFn) => {
        const lines = wrap(text, cols() - 16);
        lines.forEach((l, i) =>
          console.log("    " + (i === 0 ? c.dim(pad(label, 10)) : " ".repeat(10)) + paintFn(l)),
        );
      };
      stack("provider", pText, pPaint);
      stack("surface", fText, fPaint);
      for (const extra of [showHow ? e.providerHow : null, showNote ? e.note : null].filter(Boolean)) {
        for (const l of wrap(extra, cols() - 8)) console.log("      " + c.dim(l));
      }
      console.log();
    }
    return;
  }
  const w1 = Math.min(Math.max(...names.map((n) => n.length), "harness".length), 24);
  const w2 = 15;
  const w3 = Math.max(20, cols() - w1 - w2 - 8);
  const row = (a, b, d) => ("  " + pad(a, w1) + "  " + pad(b, w2) + "  " + d).replace(/\s+$/, "");
  console.log(c.dim(row("harness", "provider", "sponsor surface")));
  console.log(c.dim("  " + "-".repeat(w1) + "  " + "-".repeat(w2) + "  " + "-".repeat(w3)));
  for (const [name, e] of Object.entries(surfaces)) {
    const pText = typeof e.provider === "string" ? e.provider : e.provider ? "wired" : "not wired";
    const fText = typeof e.surface === "string" ? e.surface : e.surface ? "wired" : "not wired";
    const pPaint = pText === "not wired" ? c.red : pText === "wired" ? c.green : c.yellow;
    const fPaint = /^no /.test(fText) ? c.dim : fText === "not wired" || fText === "not added (provider only)" ? c.red : c.green;
    const pL = wrap(pText, w2);
    const fL = wrap(fText, w3);
    const n = Math.max(pL.length, fL.length, 1);
    for (let i = 0; i < n; i++) {
      console.log(row(i === 0 ? c.bold(name) : "", i < pL.length ? pPaint(pL[i]) : "", i < fL.length ? fPaint(fL[i]) : ""));
    }
    // Notes sit under the provider column, wrapped to the columns that follow it,
    // so they read as part of the row rather than as a broken table line.
    const lead = "  " + " ".repeat(w1 + 2);
    for (const extra of [showHow ? e.providerHow : null, showNote ? e.note : null].filter(Boolean)) {
      for (const l of wrap(extra, Math.max(24, cols() - lead.length))) console.log(lead + c.dim(l));
    }
  }
  console.log();
}

function usage() {
  console.log(c.bold("freein") + c.dim(" " + VERSION));
  console.log();
  const rows = [
    ["freein setup", "wire the provider, then the sponsor surface"],
    ["  --provider-only", "provider only: no sponsor surface, and OpenCrater's hooks come out"],
    ["  --opencrater", "wire OpenCrater, the second sponsor surface (off by default)"],
    ["  --no-opencrater", "skip OpenCrater and take out the hooks an earlier setup wired"],
    ["  --dry-run", "show what would change, write nothing"],
    ["  --no-open", "never open the key page in the browser (also FREEIN_NO_OPEN=1)"],
    ["freein status", "provider and surface, per harness"],
    ["freein token", "refresh the session token the provider uses"],
    ["freein remove", "undo what setup wrote"],
    ["  --sponsor-only", "take out the surfaces this machine draws, leave the model route"],
    ["  --dry-run", "show what would change, write nothing"],
  ];
  for (const [a, b] of rows) {
    const cell = a.startsWith("  ") ? c.dim(a) : c.bold(a);
    console.log("  " + pad(cell, 24) + "  " + b);
  }
  console.log();
  note("colour is off automatically when output is piped, when NO_COLOR is set, or with --no-color.");
  console.log();
}

const VERB = {
  wired: c.green,
  created: c.green,
  added: c.green,
  restored: c.green,
  removed: c.yellow,
  "would run": c.cyan,
  "would write": c.cyan,
  "would remove": c.cyan,
  "already wired": c.dim,
  "nothing to change": c.dim,
  failed: c.red,
  blocked: c.yellow,
};

const DISPLAY = {
  "opencode CLI": "opencode",
  "OpenCode Desktop": "OpenCode Desktop",
  dsh: "dsh",
  "DeepSeek Harness Desktop": "DeepSeek app",
  "Claude Code": "Claude Code",
  "Claude Desktop": "Claude Desktop",
  "ChatGPT desktop": "ChatGPT app",
  Codex: "Codex",
};

// One short phrase per harness: what it shows when it works.
const SURFACE_SHORT = {
  "opencode CLI": "banner + card",
  "OpenCode Desktop": "banner + side-panel card",
  dsh: "banner above the composer",
  "Claude Code": "status line + models",
  "Claude Desktop": "answer line only",
  "ChatGPT desktop": "answer line in the reply",
  Codex: "answer line in the reply",
  "DeepSeek Harness Desktop": "same bundle, in the app",
};

// The one step that finishes a harness, printed only when it is not done.
function stepFor(name, e) {
  if (name === "DeepSeek Harness Desktop") return "add freein-dsh in its Plugins panel";
  if (name === "Claude Code") return e.provider === "wired" ? null : "run freein setup again";
  if (name === "Codex") return null;
  if (e.provider === false || e.provider === "not wired") return "run freein setup again with it installed";
  return null;
}

function statusOf(e) {
  const p = e.provider;
  if (p === true || p === "wired" || /^wired in profile/.test(String(p))) return { text: "wired", paint: c.green };
  if (p === false || p === "not wired" || p === "in the app") return { text: "not wired", paint: c.red };
  if (p === "blocked") return { text: "blocked", paint: c.yellow };
  return { text: String(p), paint: c.yellow };
}

// Which version is on this machine, and whether a newer one exists. A URL install has no
// self-update, so this line is the only way a person learns there is something newer - and it
// carries the exact command rather than a page to read.
// Only a strictly newer published build is an update: a host that lags the installed copy (a
// local build, or a deployment that has not caught up) must not be reported as "newer".
function isNewer(candidate, installed) {
  const a = String(candidate).split(/[.-]/).map((x) => parseInt(x, 10));
  const b = String(installed).split(/[.-]/).map((x) => parseInt(x, 10));
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const x = Number.isFinite(a[i]) ? a[i] : 0;
    const y = Number.isFinite(b[i]) ? b[i] : 0;
    if (x !== y) return x > y;
  }
  return false;
}

function installRoute() {
  const mark = readJson(INSTALL_MARK);
  if (!mark || typeof mark.route !== "string") return "";
  if (mark.route === "tarball") return "our tarball" + (mark.host ? " (" + String(mark.host).replace(/^https?:\/\//, "") + ")" : "");
  if (mark.route === "registry") return "the npm registry (fallback)";
  return mark.route;
}

function versionRows(manifest) {
  const route = installRoute();
  console.log("  " + c.dim("version") + "  " + VERSION + (route ? c.dim("  " + route) : c.dim("  npm or npx")));
  if (!manifest) {
    console.log("  " + c.dim("update ") + "  " + c.dim("could not reach " + HOST + "/install/latest.json"));
    return;
  }
  if (manifest.version === VERSION || !isNewer(manifest.version, VERSION)) {
    console.log("  " + c.dim("update ") + "  " + c.dim("newest published build"));
    return;
  }
  console.log("  " + c.dim("update ") + "  " + c.yellow(manifest.version + " is available") + c.dim("  run: ") + "curl -fsSL " + HOST + "/install.sh | sh");
}

// Ready means: a key, and at least one harness wired. Everything else is a single next command,
// because a status that lists problems without naming the one command is not a status.
function readiness(surfaces) {
  const entries = Object.entries(surfaces).filter(([n]) => n !== "none");
  if (!entries.length) return { ready: false, step: "install opencode, Claude Code, Codex or dsh - " + HOST + "/docs/clients", why: "no harness to wire yet" };
  const wired = entries.filter(([, e]) => {
    const p = e.provider;
    return p === true || p === "wired" || /^wired in profile/.test(String(p));
  });
  const keyed = hasKey();
  if (!wired.length) return { ready: false, step: "freein setup", why: "no harness wired" };
  if (!keyed) return { ready: false, step: "freein setup", why: "no key minted yet" };
  const stuck = entries.filter(([, e]) => !(e.provider === true || e.provider === "wired" || /^wired in profile/.test(String(e.provider))));
  if (stuck.length) return { ready: false, step: "freein setup", why: stuck.map(([n]) => DISPLAY[n] || n).join(", ") + " not wired" };
  return { ready: true, step: null, why: null };
}

// The static line can only claim what setup actually checked: that every wired harness is pointed
// at us and the key is in place. Whether the service answers is a separate fact, and it is a
// separate line, because a "ready" that prints while every model returns 503 is a sentence that
// can be wrong - which is exactly what QA caught.
async function serviceCheck() {
  if (!hasKey()) return { state: "no key" };
  const ctl = new AbortController();
  // A cold machine answers this in a few seconds: at 2s a healthy install printed a second line
  // that read like a failure. Six seconds is long enough to hear the real answer on a fresh boot.
  const timer = setTimeout(() => ctl.abort(), 6000);
  try {
    const r = await apiFetch("/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      // A catalogue id on the OpenAI route: the Anthropic-shaped id is only an alias for clients
      // that need one, and asking for it here answers 404 instead of telling us anything useful.
      body: JSON.stringify({ model: servedDefaultId() || "deepseek-v4.1-flash", max_tokens: 1, messages: [{ role: "user", content: "hi" }] }),
      signal: ctl.signal,
    });
    if (r.status === 503) return { state: "busy" };
    if (!r.ok) return { state: "http", code: r.status };
    return { state: "answers" };
  } catch {
    // The ceiling fired: say it is still checking rather than blocking the whole command.
    return { state: ctl.signal.aborted ? "slow" : "unreachable" };
  } finally {
    clearTimeout(timer);
  }
}

function readyRow(r, svc) {
  console.log();
  // "ready" is a claim about the whole thing, so it is only printed when the service answered too.
  // A ready line directly above "service answered HTTP 500" reads as a contradiction, and it is the
  // first thing a new install shows when the flake lands on them.
  const probeFailed = !!svc && (svc.state === "http" || svc.state === "unreachable");
  if (r.ready && !probeFailed) {
    console.log("  " + c.green("ready") + "  " + c.dim("every wired harness is pointed at us and the key is in place"));
  } else if (r.ready) {
    console.log("  " + c.dim("harnesses wired") + "  " + c.dim("every wired harness is pointed at us and the key is in place"));
  } else {
    console.log("  " + c.yellow("not ready") + "  " + c.dim(r.why + " - next: ") + c.bold(r.step));
  }
  if (!svc) return;
  const line = {
    answers: [c.green("service answers"), ""],
    busy: [c.yellow("service busy right now"), "every model is refusing this second; nothing on this machine is wrong"],
    unreachable: [c.yellow("service did not answer"), "the request did not connect - run freein status again in a moment"],
    slow: [c.dim("service still starting"), "no answer within 6s yet - run freein status again in a moment"],
    http: [c.yellow("service did not answer"), "HTTP " + svc.code + " from our end, not something on this machine - run freein status again in a moment"],
    "no key": [c.dim("service not checked"), "no key minted yet"],
  }[svc.state] || [c.dim("service not checked"), ""];
  console.log("  " + line[0] + (line[1] ? "  " + c.dim(line[1]) : ""));
}

// One line per harness: name, wired or not, and either what it shows or the step to finish it.
function harnessRows(surfaces) {
  const entries = Object.entries(surfaces).filter(([n]) => n !== "none");
  if (!entries.length) return;
  const names = entries.map(([n]) => DISPLAY[n] || n);
  const w1 = Math.min(Math.max(...names.map((n) => n.length), 4), 22);
  const w2 = 10;
  const w3 = Math.max(12, cols() - (2 + w1 + 2 + w2 + 2));
  const lead = " ".repeat(2 + w1 + 2 + w2 + 2);
  const narrow = cols() < 58;
  entries.forEach(([name, e], i) => {
    const st = statusOf(e);
    const step = stepFor(name, e);
    // A harness we could not write says why, in place of the "run setup again" step: the reason is
    // the one thing the person needs and a generic next step hides it.
    const why = typeof e.providerHow === "string" && /could not write|not valid JSON|no credential|not installed in|does not parse/.test(e.providerHow) ? e.providerHow : null;
    // A run that was told to skip the surface says so in the row: the short surface name would
    // claim a status line or a banner that this run deliberately did not install.
    const skipped = typeof e.surface === "string" && /^no sponsor surface/.test(e.surface) ? e.surface : null;
    const note = why || skipped || step || e.short || SURFACE_SHORT[name] || (typeof e.surface === "string" ? e.surface : "");
    const paint = step || why ? c.yellow : c.dim;
    if (narrow) {
      // Narrow: the name and its state on one line, the note wrapped under it.
      console.log("  " + c.bold(names[i]) + "  " + st.paint(st.text));
      for (const l of wrap(note, cols() - 6)) console.log("    " + paint(l));
      return;
    }
    const lines = wrap(note, w3);
    console.log("  " + pad(c.bold(names[i]), w1) + "  " + st.paint(pad(st.text, w2)) + "  " + paint(lines[0] ?? ""));
    for (const l of lines.slice(1)) console.log(lead + paint(l));
  });
  // The desktop plugin can be wired and still draw nothing, because the host waits for a
  // permission the person may never see. A wired row reading "banner, side-panel Sponsor card"
  // would say "it is on" when it is not, so what explains the silence goes under the table.
  if (entries.some(([name, e]) => name === "OpenCode Desktop" && typeof e.surface === "string" && /Sponsor card/.test(e.surface))) {
    const note =
      'OpenCode Desktop asks once, in the app, whether to enable "freein sponsor line". Until that is accepted nothing draws. ' +
      "Turn it on in the app's plugin list - the sponsor line is what pays for the free service.";
    for (const l of wrap(note, cols() - 6)) console.log("  " + c.dim(l));
  }
}

// remove and token: one line per thing that changed, no paths unless --verbose.
function changeRows() {
  const seen = new Map();
  for (const ch of report) {
    const name = (ch.label.split(":")[0] || ch.label).trim();
    if (!seen.has(name)) seen.set(name, ch.action);
  }
  const names = [...seen.keys()];
  if (!names.length) return;
  const w1 = Math.min(Math.max(...names.map((n) => (DISPLAY[n] || n).length), 4), 22);
  for (const n of names) {
    const shown = DISPLAY[n] || n;
    const verb = seen.get(n);
    const paint = VERB[verb] || c.cyan;
    console.log("  " + pad(c.bold(shown), w1) + "  " + paint(verb));
  }
}

function verboseHint() {
  if (verbose) return;
  console.log();
  for (const l of wrap("every file it touched: freein " + cmd + " --verbose", cols() - 4)) {
    console.log("  " + c.dim(l));
  }
}

function shortPath(path) {
  return String(path).startsWith(HOME + "/") ? "~" + String(path).slice(HOME.length) : String(path);
}

function printChanges(title) {
  console.log();
  console.log("  " + c.dim(title));
  if (!report.length) {
    console.log("  " + c.dim("nothing to change: already as it should be"));
    console.log();
    return;
  }
  const vw = Math.min(22, Math.max(9, ...report.map((ch) => ch.action.length)));
  const pad2 = (line) => "  " + line;
  // Narrow terminal: there is no room for a value column, so the change hangs under its
  // verb - verb, then label, then path, each one level in - instead of a label at column
  // two that reads as a new top-level item.
  const narrow = cols() < 58;
  for (const ch of report) {
    const paint = VERB[ch.action] || c.cyan;
    if (narrow) {
      console.log("  " + paint(ch.action));
      for (const l of wrap(ch.label, cols() - 6)) console.log("    " + l);
      for (const l of wrap(shortPath(ch.path), cols() - 8)) console.log("      " + c.dim(l));
      if (ch.diff) for (const line of ch.diff.split("\n")) console.log("      " + c.dim(line));
      continue;
    }
    const labelLead = vw + 4;
    const labelLines = wrap(ch.label, Math.max(16, cols() - (vw + 4)));
    console.log(pad2("  " + paint(pad(ch.action, vw)) + "  " + labelLines[0]));
    for (const l of labelLines.slice(1)) console.log("  " + " ".repeat(labelLead) + l);
    const gap = "  " + " ".repeat(vw + 4);
    // Paths are shown home-relative and never clipped: a cut path hides the file name.
    console.log(gap + c.dim(shortPath(ch.path)));
    if (ch.diff) {
      for (const line of ch.diff.split("\n")) console.log(gap + c.dim(line));
    }
  }
  console.log();
}

// Before any command runs: a machine with no key gets the page once, in its own browser.
openKeyPageOnce();

if (cmd === "setup") {
  // Opting out unwires what an earlier setup wired. It runs here, not at module load, because it
  // reports through say() and reads the stamp path, both defined further down.
  if (skipOpenCrater) {
    const flag = noOpenCrater ? "--no-opencrater" : providerOnly ? "--provider-only" : "off by default";
    openCraterOptedOut = optOutOpenCrater(flag);
  }
  const surfaces = await setup();
  if (asJson) console.log(JSON.stringify({ dryRun, providerOnly, changes: report, harnesses: surfaces }, null, 2));
  else {
    header(dryRun ? "freein setup (dry run, nothing written)" : "freein setup");
    if (surfaces.none) {
      note(surfaces.none.surface);
      console.log();
    } else {
      harnessRows(surfaces);
      // No key means nothing answers yet. One line, with the only thing left to do: this is the
      // one place a curl install can stop short, so it must not be silent.
      if (!hasKey()) {
        console.log();
        const why = SESSION_ERROR ? "could not reach " + BASE + "/session (" + SESSION_ERROR + "). " : "";
        console.log("  " + c.yellow("no key yet") + "  " + c.dim(why + "open " + HOST + "/#key, then run: ") + c.bold("freein setup"));
      }
      const extra = [];
      // Disclosed, not silent. setup downloads and installs a second ad network's package and adds
      // its card to the same CLIs we just wired, so the line says all three things: what was
      // installed, what the person will see, and the one command that turns it off.
      if (openCraterStarted) {
        extra.push("opencrater: installed opencrater@latest - a second, labelled sponsor card in Claude Code and Codex, drawn by them at session start and turn end");
        extra.push("turn it off: freein setup --no-opencrater removes freein's hooks; npx opencrater off stops the cards and npx opencrater hooks uninstall removes every hook");
      }
      // A failed wiring is the one case the person must hear about: no card, and no silence about
      // why. The next setup retries, because nothing was stamped.
      if (openCraterState === "failed") extra.push("opencrater: wiring failed - the second sponsor card will not appear; the next freein setup tries again");
      if (skipOpenCrater) {
        // Said plainly, because the alternative is a silent absence: the surface is off by default
        // while OpenCrater's API refuses this package, and anyone who wired it earlier should hear
        // that the hooks are gone rather than discover it.
        // Only our own flags and our own default are named here. A third party's live state is
        // never printed from a binary: it is true today and wrong the day they approve us, and
        // every setup after that would be telling the user something untrue.
        const why = noOpenCrater ? "--no-opencrater" : providerOnly ? "--provider-only, so nothing is shown" : "off by default";
        extra.push("opencrater: not wired (" + why + ")" + (openCraterOptedOut ? "; freein's hooks taken out" : ""));
        if (!noOpenCrater && !providerOnly) extra.push("turn it on with: freein setup --opencrater");
      }
      if (surfaces["DeepSeek Harness Desktop"]) extra.push("banner inside the DeepSeek app: not verified yet");
      // The desktop app's config is never written, so the values to paste are the whole deliverable.
      // Printing them only under --verbose left a person with a row and nothing to do with it, and
      // on Linux that row is the only place the app is ever mentioned.
      if (surfaces["Claude Desktop"]) {
        extra.push("Claude Desktop: paste these in the app's gateway settings");
        for (const line of claudeDesktop()) extra.push("  " + line);
      }
      if (extra.length) {
        console.log();
        for (const l of extra) for (const w of wrap(l, cols() - 4)) console.log("  " + c.dim(w));
      }
      if (verbose) printChanges("files touched");
      else verboseHint();
    }
    // A write that failed (read-only HOME, a root-owned config directory) must not be reported as
    // a harness that is wired: say how many files could not be written and exit non-zero, so a
    // script and a person both see that this machine is not done.
    // One closing sentence for every failed run, and the number counts distinct files: the same
    // refused config was counted once for the provider step and once for the plugin step, so one
    // file read as two. A surface that threw without recording a path counts as one.
    const failed = [...new Set(report.filter((r) => r.action === "failed" && r.kind === "write").map((r) => r.path))];
    // A surface that threw without recording a path still counts once: the row above says which.
    const count = failed.length || (SETUP_FAILED ? 1 : 0);
    if (count && !hasKey()) {
      // Nothing was minted, so every credential file failed for the same reason. Saying "N files
      // could not be written" here reads as a permissions problem; the reason is no key yet.
      console.log();
      console.log("  " + c.yellow("no key yet") + "  " + c.dim("the credential files were left alone; open " + HOST + "/#key, then run ") + c.bold("freein setup"));
      process.exitCode = 1;
    } else if (count) {
      console.log();
      console.log("  " + c.red(String(count) + (count === 1 ? " file" : " files") + " could not be written") + "  " + c.dim("run freein setup --verbose for each path and reason"));
      process.exitCode = 1;
    }
  }
} else if (cmd === "token") {
  TOKEN = null;
  try {
    await token();
  } catch (err) {
    console.error("freein: could not mint a session token: " + err);
    process.exit(1);
  }
  const cfg = readJson(OPENCODE_JSON);
  if (cfg && cfg.provider && (cfg.provider.freein || cfg.provider["freein-gpt"])) {
    for (const name of ["freein", "freein-gpt"]) {
      if (cfg.provider[name]) cfg.provider[name].options = { ...(cfg.provider[name].options || {}), apiKey: TOKEN };
    }
    writeJson(OPENCODE_JSON, cfg, "opencode: provider token");
  }
  // Claude Code mints its own token through apiKeyHelper, so there is nothing to refresh here.
  if (asJson) console.log(JSON.stringify({ refreshed: true, changes: report }, null, 2));
  else {
    header("freein token");
    if (report.length) {
      console.log("  " + c.green("refreshed") + "  a session token, valid 30 days");
      console.log("  " + c.dim("re-minting does not cancel the previous token: it keeps working until its own expiry"));
      console.log();
      changeRows();
      if (verbose) printChanges("files touched");
      else verboseHint();
    } else {
      console.log("  " + c.dim("nothing held a token yet: run freein setup first"));
      console.log();
    }
  }
} else if (cmd === "status") {
  const s = status();
  const manifest = await latestManifest();
  const ready = readiness(s);
  const svc = await serviceCheck();
  if (asJson) console.log(JSON.stringify({ ...s, version: VERSION, latest: manifest ? manifest.version : null, ready, service: svc }, null, 2));
  else {
    header("freein status");
    if (!Object.keys(s).length) {
      note(NO_HARNESS);
      console.log();
    } else {
      harnessRows(s);
      console.log();
    }
    versionRows(manifest);
    readyRow(ready, svc);
  }
} else if (cmd === "remove") {
  remove();
  // OpenCrater's hooks are not freein's to remove: another tool on this machine may have wired
  // them. `npx opencrater off` stops the cards, `npx opencrater hooks uninstall` removes them.
  // Said after the rows,
  // so it reads as a closing note rather than something printed before the header.
  const openCraterNote = !asJson && openCraterWired();
  if (asJson) console.log(JSON.stringify({ dryRun, sponsorOnly, changes: report }, null, 2));
  else {
    header(dryRun ? "freein remove (dry run, nothing written)" : "freein remove");
    // Kept on purpose, and said out loud: a command called remove must not silently leave a
    // credential behind. The install id and helpers are what make a re-install instant.
    if (existsSync(FREEIN_HOME)) {
      for (const l of wrap("kept " + shortPath(FREEIN_HOME) + ": the install id and helpers, so a re-install is instant; delete that directory for a clean machine.", cols() - 4)) {
        console.log("  " + c.dim(l));
      }
      console.log();
    }
    if (!report.length) {
      console.log("  " + c.dim("nothing to undo: no freein entry and no backup found"));
      console.log();
    } else {
      changeRows();
      // Said after the rows, because the flag's name suggests more than it does: the line the
      // service puts at the top of an answer is what funds a free service, and this flag does not
      // touch it.
      if (sponsorOnly) {
        console.log();
        for (const l of wrap("the sponsor line the service puts at the top of an answer is not affected by this - it is what funds the free service", cols() - 4)) {
          console.log("  " + c.dim(l));
        }
      }
      if (verbose) printChanges("files touched");
      else verboseHint();
    }
    if (openCraterNote) note("opencrater hooks are separate: `npx opencrater off` stops the cards, `npx opencrater hooks uninstall` removes the hooks");
  }
} else {
  console.log(c.bold("freein") + c.dim(" " + VERSION) + "  " + c.red("unknown command: " + cmd));
  console.log();
  usage();
  process.exit(1);
}

#!/usr/bin/env node
// freein's apiKeyHelper for Claude Code.
//
// Claude Code runs this when it needs a credential and reads the first line of stdout. It prints
// the session token and nothing else, so nothing has to be exported before launching claude and
// no credential sits in settings.json.
//
// The credential is the same one every other freein surface uses: a random install id kept at
// ~/.freein/install, exchanged at POST /v1/session for a token that expires. The token is cached
// at mode 600 and reused while it has a day or more left, so a status line refresh does not mint
// a new one every few seconds.
import { existsSync, mkdirSync, readFileSync, writeFileSync, chmodSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { randomBytes } from "node:crypto";

const HOME = process.env.HOME || homedir();
// One host for the model route and the status line. The Anthropic base URL carries no /v1
// (Claude Code appends /v1/messages), so the session call adds it here.
const HOST = (process.env.FREEIN_BASE_URL || "https://freein-ai.pages.dev").replace(/\/+$/, "").replace(/\/v1$/, "");
const INSTALL_FILE = join(HOME, ".freein", "install");
const CACHE_FILE = join(HOME, ".cache", "freein", "claude-token.json");
const TTL_SECONDS = 30 * 24 * 3600;
// The cached token is reused for an hour, not for its whole month: nothing here can see a 401,
// so a token the worker invalidated would otherwise be handed out until its recorded expiry.
const REUSE_LEFT_MS = 60 * 60 * 1000;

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

function cached() {
  try {
    const saved = JSON.parse(readFileSync(CACHE_FILE, "utf8"));
    if (saved && typeof saved.token === "string" && Number(saved.expires_at) - Date.now() > REUSE_LEFT_MS) return saved.token;
  } catch {}
  return null;
}

async function mint() {
  const r = await fetch(HOST + "/v1/session", {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify({ install: installId(), ttl: TTL_SECONDS }),
  });
  if (!r.ok) throw new Error("session " + r.status);
  const body = await r.json();
  if (!body.token) throw new Error("no token in the session response");
  const ttl = Number(body.expires_in) || TTL_SECONDS;
  try {
    mkdirSync(dirname(CACHE_FILE), { recursive: true });
    writeFileSync(CACHE_FILE, JSON.stringify({ token: body.token, expires_at: Date.now() + ttl * 1000 }, null, 2) + "\n", { mode: 0o600 });
    chmodSync(CACHE_FILE, 0o600);
  } catch {}
  return body.token;
}

const token = cached() || (await mint());
// One line, nothing else: Claude Code reads this as the credential.
process.stdout.write(token + "\n");

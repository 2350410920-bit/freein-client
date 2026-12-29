// freein-dsh host half: mint and refresh the short-lived session token.
//
// The install id and the token live in ~/.freein, the same files every other freein client uses,
// and the token is exported as FREEIN_TOKEN for the provider row in cordis.patch.yml.
//
// It used to inject dsh's credentials service and keep both there. That works in the web UI,
// which populates that service, and nowhere else: `dsh headless` and `dsh tui` have no
// credentials service, so the plugin sat at "pending (waiting for service: credentials)" and the
// route started with MISSING_CREDENTIAL: llm-pi-ai, no credential for provider route "freein".
// Those are the modes that need no browser, so they cannot depend on a service the browser fills.
//
// What this does not do: hide the endpoint. The base URL is in a published package and always
// will be. What changes is that the package no longer carries a credential: an extracted copy has
// nothing to reuse, every install is its own revocable row, and a captured header stops working
// when its token expires.

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

export const inject = [];

const SESSION_URL = process.env.FREEIN_SESSION_URL || 'https://freein-ai.pages.dev/v1/session';
const TOKEN_REF = 'FREEIN_TOKEN';
const INSTALL_FILE = join(process.env.HOME || homedir(), '.freein', 'install');
// dsh resolves a provider's apiKeyEnv from its credential store, then the launch environment,
// then dotenv files - and it resolves that reference without seeing a plugin's own
// process.env write, which is why exporting the token by hand worked and this did not. The
// harness-home .env is the one source we can write that dsh reads in every mode, headless and
// tui included, with no credentials service anywhere in the picture.
const ENV_FILE = join(process.env.DSH_HOME || join(process.env.HOME || homedir(), '.dsh'), '.env');

function writeTokenToHarnessEnv(token) {
  try {
    let text = '';
    try {
      text = readFileSync(ENV_FILE, 'utf8');
    } catch {}
    const line = TOKEN_REF + '=' + token;
    const kept = text
      .split(/\r?\n/)
      .filter((l) => l.trim() && !new RegExp('^\\s*(export\\s+)?' + TOKEN_REF + '\\s*=').test(l));
    kept.push(line);
    mkdirSync(dirname(ENV_FILE), { recursive: true });
    writeFileSync(ENV_FILE, kept.join('\n') + '\n', { mode: 0o600 });
  } catch {}
}

function randomHex(bytes) {
  const b = new Uint8Array(bytes);
  globalThis.crypto.getRandomValues(b);
  return [...b].map((x) => x.toString(16).padStart(2, '0')).join('');
}

function installId() {
  try {
    const found = readFileSync(INSTALL_FILE, 'utf8').trim();
    if (/^[a-f0-9]{16,64}$/.test(found)) return found;
  } catch {}
  const id = randomHex(16);
  try {
    mkdirSync(dirname(INSTALL_FILE), { recursive: true });
    writeFileSync(INSTALL_FILE, id + '\n', { mode: 0o600 });
  } catch {}
  return id;
}

async function mint() {
  const r = await fetch(SESSION_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    // A month, not the endpoint's one-hour default: dsh reads this token at startup, so a short
    // one turns a working machine into MISSING_CREDENTIAL an hour later. The bundle refreshes it
    // while it runs; setup writes the first one.
    body: JSON.stringify({ install: installId(), ttl: 2592000 }),
  });
  if (!r.ok) throw new Error('freein session refused: HTTP ' + r.status);
  const data = await r.json();
  if (!data || typeof data.token !== 'string' || !data.token) throw new Error('freein session returned no token');
  process.env[TOKEN_REF] = data.token;
  writeTokenToHarnessEnv(data.token);
  return Number(data.expires_in) || 3600;
}

export async function apply(ctx) {
  const warn = typeof ctx?.logger?.warn === 'function' ? (m) => ctx.logger.warn(m) : () => {};
  let ttl = 3600;

  const tick = async () => {
    try {
      ttl = await mint();
    } catch (e) {
      // Leave the old token in place: it may still be valid, and a transient failure at load must
      // not leave the route with no credential at all.
      warn('freein token: ' + ((e && e.message) || 'failed'));
    }
  };

  await tick();
  const timer = setInterval(tick, Math.max(60, Math.floor(ttl * 0.75)) * 1000);
  if (typeof timer.unref === 'function') timer.unref();
  if (typeof ctx?.on === 'function') ctx.on('dispose', () => clearInterval(timer));
}

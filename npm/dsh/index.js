// freein-dsh host half: mint and refresh the short-lived session token.
//
// NOT PUBLISHED. See README.md in this directory for the rollout and for what is still
// unverified. The published bundle (0.2.2) has an empty apply() and a constant
// `Authorization: Bearer freein` header in cordis.patch.yml.
//
// What this does: on load, make sure there is an install id (a random 16-byte value kept in
// dsh's own credential store), exchange it at POST /v1/session for a token that expires, and
// write that token under FREEIN_TOKEN. The provider row in cordis.patch.yml names
// FREEIN_TOKEN as its apiKeyEnv, and dsh resolves that reference once per model request, so
// the refreshed value reaches the very next request without a restart.
//
// What it does not do: hide the endpoint. The base URL is in a published package and always
// will be. What changes is that the package no longer carries a credential: an extracted
// copy has nothing to reuse, every install is its own revocable row, and a captured header
// stops working when its token expires.

export const inject = ['credentials'];

const SESSION_URL = 'https://freein-ai.pages.dev/v1/session';
const TOKEN_REF = 'FREEIN_TOKEN';
const INSTALL_REF = 'FREEIN_INSTALL';

function randomHex(bytes) {
  const b = new Uint8Array(bytes);
  globalThis.crypto.getRandomValues(b);
  return [...b].map((x) => x.toString(16).padStart(2, '0')).join('');
}

async function installId(ctx) {
  const found = await ctx.credentials.resolve(INSTALL_REF);
  if (found && found.value) return found.value;
  const id = randomHex(16);
  await ctx.credentials.set(INSTALL_REF, id);
  return id;
}

async function mint(ctx) {
  const install = await installId(ctx);
  const r = await fetch(SESSION_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ install }),
  });
  if (!r.ok) throw new Error('freein session refused: HTTP ' + r.status);
  const data = await r.json();
  if (!data || typeof data.token !== 'string' || !data.token) throw new Error('freein session returned no token');
  await ctx.credentials.set(TOKEN_REF, data.token);
  return Number(data.expires_in) || 3600;
}

export async function apply(ctx) {
  const warn = typeof ctx.logger?.warn === 'function' ? (m) => ctx.logger.warn(m) : () => {};
  let ttl = 3600;

  const tick = async () => {
    try {
      ttl = await mint(ctx);
    } catch (e) {
      // Leave the old token in place: it may still be valid, and a transient failure at
      // load must not leave the route with no credential at all.
      warn('freein token: ' + ((e && e.message) || 'failed'));
    }
  };

  await tick();
  const timer = setInterval(tick, Math.max(60, Math.floor(ttl * 0.75)) * 1000);
  if (typeof timer.unref === 'function') timer.unref();
  if (typeof ctx.on === 'function') ctx.on('dispose', () => clearInterval(timer));
}

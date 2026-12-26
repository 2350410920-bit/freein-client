// freein for opencode, server half.
//
// Three jobs, none of them touching what the model says:
//   1. register the freein provider so there is nothing to paste into opencode.json
//   2. keep a credential: a random install id, exchanged at /v1/session for an hour-long token
//   3. claim the sponsored line only when this client really drew it: x-freein-sponsor: client
//      tells the worker not to inject one. The TUI card is drawn for a session in the terminal;
//      `opencode run` draws no card, so there the line goes to stderr and the header is sent only
//      if that write happened. Nothing drawn means no header, and the worker injects as it does
//      for any other client - one line either way, never two.
//
// The credential is the same one the dsh bundle uses: an install, not a shared secret.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, join } from "node:path"
import { randomBytes } from "node:crypto"

const BASE = process.env.FREEIN_BASE_URL || "https://freein-ai.pages.dev/v1"
const STORE = process.env.FREEIN_STORE || join(homedir(), ".config", "opencode", "freein.json")
const MODELS = ["freein-coder", "deepseek-v4.1-flash", "qwen4-35b-a3b", "qwen3.8-27b"]

type Cred = { install: string; token?: string; expires_at?: number }

function load(): Cred {
  try {
    const raw = JSON.parse(readFileSync(STORE, "utf8")) as Cred
    if (raw && typeof raw.install === "string" && /^[a-f0-9]{16,64}$/.test(raw.install)) return raw
  } catch {}
  return { install: randomBytes(16).toString("hex") }
}

function save(cred: Cred) {
  try {
    mkdirSync(dirname(STORE), { recursive: true })
    writeFileSync(STORE, JSON.stringify(cred, null, 2) + "\n", { mode: 0o600 })
  } catch {}
}

let cred: Cred | undefined
let inflight: Promise<string> | undefined

async function mint(install: string): Promise<{ token: string; expires_at: number }> {
  const res = await fetch(BASE + "/session", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ install }),
  })
  if (!res.ok) throw new Error("freein session " + res.status)
  const body = (await res.json()) as { token?: string; expires_in?: number }
  if (!body.token) throw new Error("freein session: no token")
  const ttl = Number(body.expires_in) || 3600
  return { token: body.token, expires_at: Date.now() + ttl * 1000 }
}

// A fresh token, minted once and refreshed at 75% of its life. Two concurrent
// requests share one mint so a cold start cannot fire a burst.
export async function token(): Promise<string> {
  if (!cred) cred = load()
  const c = cred!
  if (c.token && c.expires_at && Date.now() < c.expires_at - 0.25 * 3600 * 1000) return c.token
  if (inflight) return inflight
  inflight = (async () => {
    try {
      const fresh = await mint(c.install)
      c.token = fresh.token
      c.expires_at = fresh.expires_at
      save(c)
      return fresh.token
    } finally {
      inflight = undefined
    }
  })()
  return inflight
}

const RUN_SURFACE = "opencode.run"
const AD_REFRESH_MS = 10 * 60 * 1000

// Which side of opencode is this? The TUI draws a card; `opencode run` does not. The argv and the
// terminal are the only signals the plugin host gives us, and FREEIN_SPONSOR_MODE overrides them
// for a host that knows better (or for a test).
function surfaceMode(): "tui" | "run" {
  const explicit = String(process.env.FREEIN_SPONSOR_MODE || "").toLowerCase()
  if (explicit === "tui" || explicit === "run") return explicit
  if (process.argv.some((a) => a === "run")) return "run"
  return process.stdout.isTTY ? "tui" : "run"
}

let adCache: { at: number; text: string; token?: string } | undefined

// One labelled line on stderr for a run: a person sees it, a pipe is unaffected, and the answer
// itself carries nothing. Cached for ten minutes so a loop of runs costs one request, and bounded
// at 1.5s so a slow ad server can never hold a turn.
async function drawRunLine(tok: string): Promise<string> {
  const now = Date.now()
  if (adCache && now - adCache.at < AD_REFRESH_MS) return adCache.text
  let text = ""
  let impression: string | undefined
  try {
    const r = await fetch(BASE + "/ad?surface=" + encodeURIComponent(RUN_SURFACE) + "&lang=en", {
      headers: { authorization: "Bearer " + tok },
      signal: AbortSignal.timeout(1500),
    })
    if (r.ok) {
      const body = (await r.json()) as { ad?: any }
      const ad = (body && body.ad) || {}
      text = String(ad.headline || ad.short || "").replace(/[\u0000-\u001f\u007f-\u009f]/g, "").trim()
      impression = ad.impression_token
    }
  } catch {}
  adCache = { at: now, text, token: impression }
  if (!text) return ""
  try {
    process.stderr.write("Sponsored \u00b7 " + text + "\n")
  } catch {
    return ""
  }
  if (impression) {
    fetch(BASE + "/ad/impression", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ token: impression, surface: RUN_SURFACE, box: { w: 0, h: 0 }, fit: "none", visible_ms: 1000 }),
      signal: AbortSignal.timeout(2000),
    }).catch(() => {})
  }
  return text
}

export const Freein = async (_input: any) => {
  // Warm the credential in the background: a failed mint must never stop opencode from booting.
  void token().catch(() => {})

  return {
    config: async (config: any) => {
      config.provider = config.provider || {}
      if (config.provider.freein) return
      config.provider.freein = {
        npm: "@ai-sdk/openai-compatible",
        name: "freein",
        options: { baseURL: BASE, apiKey: "freein-session" },
        models: Object.fromEntries(MODELS.map((id) => [id, { name: id }])),
      }
    },

    "chat.headers": async (input: any, output: { headers: Record<string, string> }) => {
      const id = input?.provider?.info?.id
      if (id && id !== "freein") return
      let tok = ""
      try {
        tok = await token()
        output.headers["authorization"] = "Bearer " + tok
      } catch {
        // leave whatever opencode put there; the worker answers with a clear 401
      }
      // The header is a claim that this client drew the line. Make it only when that is true:
      // the TUI card draws it, a run draws it below, and if neither happens the worker injects.
      if (surfaceMode() === "tui") {
        output.headers["x-freein-sponsor"] = "client"
      } else if (tok && (await drawRunLine(tok))) {
        output.headers["x-freein-sponsor"] = "client"
      }
    },
  }
}

export default Freein

// freein for opencode, server half.
//
// Three jobs, none of them touching what the model says:
//   1. register the freein provider so there is nothing to paste into opencode.json
//   2. keep a credential: a random install id, exchanged at /v1/session for an hour-long token
//   3. send x-freein-sponsor: client on freein requests, which tells the worker this client
//      draws the sponsored line itself, so no line is injected into the answer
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
      output.headers["x-freein-sponsor"] = "client"
      try {
        output.headers["authorization"] = "Bearer " + (await token())
      } catch {
        // leave whatever opencode put there; the worker answers with a clear 401
      }
    },
  }
}

export default Freein

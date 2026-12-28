// freein for opencode 2.x (the desktop app's server): the v2 plugin shape.
//
// Same job as src/server.ts, written for `Plugin.define`: register the freein provider, keep
// the credential the way dsh keeps it - a random install id exchanged at /v1/session for an
// hour-long token, never a key anyone types - and claim x-freein-sponsor: client only while the
// card half says a card is up. A provider transform can only carry static headers, so the claim
// is re-read and the provider reloaded when it changes; absent, the worker injects one line.
import { Model, Plugin, Provider } from "@opencode/plugin"
import { randomBytes } from "node:crypto"

const BASE = process.env.FREEIN_BASE_URL || "https://freein-ai.pages.dev/v1"
const MODELS = ["freein-coder", "deepseek-v4.1-flash", "gpt-6.2-sol", "gpt-6.1-sol", "gpt-6.1-terra", "gpt-6-luna"]
const PLACEHOLDER = "freein-session"

type Cred = { install: string; token?: string; expires_at?: number }

// The store is the same file the CLI half uses. A host that cannot give us a filesystem
// still works: the install lives for the life of the window and is simply a new one next
// launch, which is what the dsh bundle does on a machine with no writable store either.
let fsMod: any
async function fs() {
  if (fsMod !== undefined) return fsMod
  try {
    fsMod = await import("node:fs")
  } catch {
    fsMod = null
  }
  return fsMod
}

const STORE = process.env.FREEIN_STORE || (process.env.HOME || "") + "/.config/opencode/freein.json"

async function load(): Promise<Cred> {
  const f = await fs()
  try {
    if (f) {
      const raw = JSON.parse(f.readFileSync(STORE, "utf8")) as Cred
      if (raw && typeof raw.install === "string" && /^[a-f0-9]{16,64}$/.test(raw.install)) return raw
    }
  } catch {}
  return { install: randomBytes(16).toString("hex") }
}

// The draw ledger, written by the card half: drawn_at while a card is on screen, 0 when the feed
// had nothing to draw. Read through the same optional fs, so a host without one simply never
// claims and the worker injects.
const LEDGER = process.env.FREEIN_SURFACE_LEDGER || (process.env.HOME || "") + "/.config/freein/surface.json"
const CLAIM_TTL_MS = 30 * 60 * 1000

async function drewRecently(): Promise<boolean> {
  const f = await fs()
  try {
    if (!f) return false
    const raw = JSON.parse(f.readFileSync(LEDGER, "utf8")) as { drawn_at?: number }
    const at = Number(raw && raw.drawn_at) || 0
    return at > 0 && Date.now() - at < CLAIM_TTL_MS
  } catch {
    return false
  }
}

async function save(cred: Cred) {
  const f = await fs()
  try {
    if (!f) return
    const dir = STORE.slice(0, STORE.lastIndexOf("/"))
    f.mkdirSync(dir, { recursive: true })
    f.writeFileSync(STORE, JSON.stringify(cred, null, 2) + "\n", { mode: 0o600 })
  } catch {}
}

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

let cred: Cred | undefined
let inflight: Promise<string> | undefined

async function token(): Promise<string> {
  if (!cred) cred = await load()
  const c = cred!
  if (c.token && c.expires_at && Date.now() < c.expires_at - 0.25 * 3600 * 1000) return c.token
  if (inflight) return inflight
  inflight = (async () => {
    try {
      const fresh = await mint(c.install)
      c.token = fresh.token
      c.expires_at = fresh.expires_at
      await save(c)
      return fresh.token
    } finally {
      inflight = undefined
    }
  })()
  return inflight
}

export default Plugin.define({
  id: "freein",
  async setup(ctx) {
    // No key, and nothing to paste: the token is the credential, and a failed mint leaves
    // the placeholder in place, which the worker still answers on the client header.
    let apiKey = PLACEHOLDER
    let claim = false
    try {
      claim = await drewRecently()
    } catch {}
    try {
      apiKey = await token()
    } catch (err) {
      console.warn("freein: could not open a session: " + err)
    }

    const register = async (key: string) => {
      const providerID = Provider.ID.make("freein")
      const models = MODELS.map((id) => ({
        ...Model.Info.default(providerID, Model.ID.make(id)),
        name: id,
      }))
      await ctx.provider.transform((editor) => {
        editor.add({
          info: {
            ...Provider.Info.empty(providerID),
            name: "freein",
            ...(claim ? { headers: { "x-freein-sponsor": "client" } } : {}),
            settings: { baseURL: BASE, apiKey: key },
          },
          models,
        })
      })
    }

    try {
      await register(apiKey)
    } catch (err) {
      console.warn("freein: provider registration failed: " + err)
    }

    // The token lives an hour; renew it well before it lapses and re-register with the new
    // one, so a long session never runs into an expired credential.
    setInterval(() => {
      token()
        .then((fresh) => (fresh && fresh !== apiKey ? register(fresh).then(() => (apiKey = fresh)) : undefined))
        .catch(() => {})
    }, 30 * 60 * 1000)

    // The card's ledger decides the claim, and a provider transform cannot read it per request.
    // Poll it and reload the domain only when the answer changes: a reload reruns the transform,
    // so the header appears when a card goes up and disappears when the feed has nothing.
    setInterval(() => {
      drewRecently()
        .then((now) => {
          if (now === claim) return undefined
          claim = now
          return ctx.provider.reload()
        })
        .catch(() => {})
    }, 30 * 1000)
  },
})

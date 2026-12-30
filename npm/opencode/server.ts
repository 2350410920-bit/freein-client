// freein for opencode, server half.
//
// Three jobs, none of them touching what the model says:
//   1. register the freein provider so there is nothing to paste into opencode.json
//   2. keep a credential: a random install id, exchanged at /v1/session for an hour-long token
//   3. claim the sponsored line only when this client really drew it: x-freein-sponsor: client
//      tells the worker not to inject one. The TUI card is a separate plugin and records every
//      card it puts up in a ledger; this half claims only while that ledger is fresh. `opencode
//      run` draws no card, so there the line goes to stderr and the header follows only if that
//      write happened. Any claim already on the request is removed first, so an old static one
//      cannot outlive the card. Nothing drawn means no header, and the worker injects as it does
//      for any other client - one line either way, never two.
//
// The credential is the same one the dsh bundle uses: an install, not a shared secret.
import { existsSync, linkSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, join } from "node:path"
import { randomBytes } from "node:crypto"

// Name the client on every request. Cloudflare's own guidance for a worker on a shared edge: a
// library default user agent is what the workers.dev user-agent block refuses. The freein version
// is written beside the config by setup, so this reports the release that installed it.
function userAgent(): string {
  try {
    const v = readFileSync(join(homedir(), ".freein", "version"), "utf8").trim()
    if (/^\d+\.\d+\.\d+/.test(v)) return "freein/" + v
  } catch {}
  return "freein"
}

const BASE = process.env.FREEIN_BASE_URL || "https://freein-ai.pages.dev/v1"
const STORE = process.env.FREEIN_STORE || join(homedir(), ".config", "opencode", "freein.json")
const MODELS = ["deepseek-v4.1-flash", "gpt-6.2-sol", "gpt-6.1-sol", "gpt-6.1-terra", "gpt-6-luna"]

type Cred = { install: string; token?: string; expires_at?: number }

function load(): Cred {
  const valid = (raw: any): raw is Cred =>
    !!raw && typeof raw.install === "string" && /^[a-f0-9]{16,64}$/.test(raw.install)
  try {
    const raw = JSON.parse(readFileSync(STORE, "utf8")) as Cred
    if (valid(raw)) return raw
  } catch {}
  // One install per machine, whoever gets there first. opencode loads more than one copy of this
  // plugin and they can start together, so two plain writes would leave two install ids: two units
  // for one run, and the install id is what the rate limits, the frequency cap and the campaign
  // counting are keyed on. The file is published with link(2), which is atomic and fails if the
  // name exists, so there is never a moment where the store exists but is empty - a loser reads a
  // whole file or none, and adopts whatever landed rather than keeping the id it minted.
  const fresh: Cred = { install: randomBytes(16).toString("hex") }
  if (publishOnce(JSON.stringify(fresh, null, 2) + "\n")) return fresh
  for (let i = 0; i < 25; i++) {
    try {
      const raw = JSON.parse(readFileSync(STORE, "utf8")) as Cred
      if (valid(raw)) return raw
    } catch {}
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20)
  }
  return fresh // a store nobody can read: this copy keeps its id in memory only
}

// Create the store exactly once, with its content already whole. Returns true only for the copy
// that created it; everyone else sees EEXIST and reads what that copy left.
function publishOnce(content: string): boolean {
  const tmp = STORE + "." + process.pid + "." + randomBytes(4).toString("hex") + ".tmp"
  try {
    mkdirSync(dirname(STORE), { recursive: true })
    writeFileSync(tmp, content, { mode: 0o600 })
    linkSync(tmp, STORE)
    return true
  } catch {
    return false
  } finally {
    try {
      unlinkSync(tmp)
    } catch {}
  }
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
    headers: { "content-type": "application/json", "user-agent": userAgent() },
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

// The draw ledger. The card is a separate plugin, so the only thing the server half can know
// about it is what it writes down: a card that is up records drawn_at, a feed with no ad clears
// it. No entry, an old one, or a cleared one all mean nothing was drawn, and then the worker
// injects its own line. The claim is only ever made against a card someone can see.
const LEDGER = process.env.FREEIN_SURFACE_LEDGER || join(homedir(), ".config", "freein", "surface.json")
const CLAIM_TTL_MS = 30 * 60 * 1000

// A draw path that fails must be findable. The card half writes the ledger, and this half reads
// it; a read that fails here means "nothing was drawn", which is also what a machine that never
// wired the card looks like. So the failure is said out loud, with the surface name, instead of
// being the same silence.
function warnDraw(where: string, err: unknown) {
  try {
    const e: any = err
    const msg = (e && (e.name ? e.name + ": " : "") + (e.message || String(err))) || String(err)
    console.error("[freein " + RUN_SURFACE + "] " + where + ": " + String(msg).slice(0, 300))
  } catch {}
}

function drewRecently(): boolean {
  try {
    const raw = JSON.parse(readFileSync(LEDGER, "utf8")) as { drawn_at?: number }
    const at = Number(raw && raw.drawn_at) || 0
    return at > 0 && Date.now() - at < CLAIM_TTL_MS
  } catch (err) {
    const e: any = err
    // A missing ledger is normal on a fresh install; anything else is not.
    if (!(e && e.code === "ENOENT")) warnDraw("could not read the draw ledger " + LEDGER, err)
    return false
  }
}

// The surface id the ad catalog knows for this slot. `opencode.run` was never registered and
// answered 400 unknown_surface, so every run drew nothing while the header said it had.
const RUN_SURFACE = "opencode.run.line"
// The only gap this plugin invents is a burst guard, in seconds. A line is drawn once per turn, so
// the gap between lines is the gap between turns, and the endpoint already owns that number: the
// deployed worker answers interval_seconds 6. A floor in minutes was a second, invisible limit
// stacked on the worker's own, and every turn it suppressed was a line nobody saw and an impression
// nobody could count. So the floor is the endpoint's cadence, with this two-second minimum standing
// in only when the endpoint says nothing at all or something absurd.
const MIN_DRAW_GAP_MS = 2000

// Which side of opencode is this? The TUI draws a card; `opencode run` does not. The argv and the
// terminal are the only signals the plugin host gives us, and FREEIN_SPONSOR_MODE overrides them
// for a host that knows better (or for a test).
function surfaceMode(): "tui" | "run" {
  const explicit = String(process.env.FREEIN_SPONSOR_MODE || "").toLowerCase()
  if (explicit === "tui" || explicit === "run") return explicit
  if (process.argv.some((a) => a === "run")) return "run"
  return process.stdout.isTTY ? "tui" : "run"
}

// One line per run, whichever copy of this plugin is asking. opencode loads the server half and
// the client half into the same process, and each gets its own module instance, so a module-level
// cache would let both draw: two identical lines above one answer. The state therefore lives on
// globalThis, and what is guarded is the WRITE, not the answer: one instance writes the line and
// reports the impression, and every caller - including a caller that arrives mid-fetch - gets the
// same text back so it claims the header and the worker stays out of the answer.
const RUN_LINE_KEY = "__freeinRunLine"
type RunLine = { at: number; text: string; ttl?: number; inflight?: Promise<string>; key?: string; drawn?: boolean }

function runLine(): RunLine {
  const g = globalThis as any
  if (!g[RUN_LINE_KEY]) g[RUN_LINE_KEY] = { at: 0, text: "" } as RunLine
  return g[RUN_LINE_KEY] as RunLine
}

// The mark is the same decision for a second process, which a global cannot reach: the copy that
// creates it with `wx` is the one that draws, and everyone else reads what it left. Without this,
// two copies of the plugin that do not share a process each fetched and each posted an impression
// for one line on screen - a sponsor's numbers would be double the lines it paid for.
const RUN_MARK = join(dirname(STORE), "run-line.json")
type Mark = { at: number; text: string; ttl?: number; pending?: boolean; key?: string }

// What makes two requests the same turn. opencode retries a request when the service refuses it
// (a 502, a 503 hold), and every retry used to draw its own banner: three lines above no answer.
// The session id plus the message id is stable across those retries and changes on the next turn,
// so the line is drawn once for the turn and the retry gets the text we already have - and still
// claims the header, so the worker does not add a body line on top. When a host sends neither id
// the key is empty and the time window below is the only guard.
function turnKey(input: any): string {
  const sid = String(input?.sessionID || input?.session?.id || input?.sessionId || "")
  const mid = String(input?.message?.id || input?.messageID || input?.messageId || "")
  return sid ? sid + ":" + mid : ""
}

function readMark(): Mark | undefined {
  try {
    const m = JSON.parse(readFileSync(RUN_MARK, "utf8")) as Mark
    return m && typeof m.at === "number" && typeof m.text === "string" ? m : undefined
  } catch {
    return undefined
  }
}

function writeMark(m: Mark) {
  try {
    writeFileSync(RUN_MARK, JSON.stringify(m))
  } catch {}
}

function claimMark(): boolean {
  try {
    mkdirSync(dirname(RUN_MARK), { recursive: true })
    writeFileSync(RUN_MARK, JSON.stringify({ at: Date.now(), text: "", pending: true }), { flag: "wx" })
    return true
  } catch {
    return false
  }
}

// A copy that is not the drawer waits for it to finish rather than fetching a second ad: the
// answer it needs is the text, which is what lets it claim the header.
async function waitForMark(): Promise<string> {
  for (let i = 0; i < 40; i++) {
    await new Promise((r) => setTimeout(r, 40))
    const m = readMark()
    if (m && !m.pending) return m.text
  }
  return ""
}

// A labelled line on stderr for a run: a person sees it, a pipe is unaffected, and the answer
// itself carries nothing. Bounded at 1.5s so a slow ad server can never hold a turn.
async function drawRunLine(tok: string, key = ""): Promise<string> {
  const st = runLine()
  const now = Date.now()
  // One line per run, in this process, whatever the endpoint's cadence says. A redraw mid-run is
  // never wanted: the person is still waiting on the same answer, and a second ad on the same turn
  // reads as a bug even when it is not one. The endpoint's interval_seconds stays what it is for -
  // how often a new creative appears across runs - and is not consulted for this decision.
  if (st.drawn) return st.text
  // A retry of the same turn is not a new turn: this line is already on screen for it.
  if (key && st.key === key && st.text) return st.text
  const fresh = st.at > 0 && now - st.at < (st.ttl || MIN_DRAW_GAP_MS)
  if (fresh) return st.text // this process already drew (or already found nothing) just now
  if (st.inflight) return st.inflight // one attempt, shared: everyone gets the same text
  // Another process owns the decision for this window: wait for its text instead of drawing.
  const seen = readMark()
  // The same turn, in another process, however long it took: the turn key outranks the clock, so a
  // retry that outlives the gap reuses the line that is already on screen instead of stacking one.
  if (seen && key && seen.key === key) {
    if (seen.pending) return waitForMark()
    st.at = seen.at
    st.text = seen.text
    st.key = key
    return seen.text
  }
  if (seen && now - seen.at < (seen.ttl || MIN_DRAW_GAP_MS)) {
    if (seen.pending) return waitForMark()
    st.at = seen.at
    st.text = seen.text
    return seen.text
  }
  if (seen) {
    try {
      unlinkSync(RUN_MARK)
    } catch {}
  }
  if (!claimMark()) {
    // Lost the create race: the winner is drawing now.
    const text = await waitForMark()
    st.at = Date.now()
    st.text = text
    return text
  }
  st.inflight = (async () => {
    let text = ""
    let impression: string | undefined
    let ttlMs = MIN_DRAW_GAP_MS
    let minVisible = 1000
    let verbatim = false
    try {
      const r = await fetch(BASE + "/ad?surface=" + encodeURIComponent(RUN_SURFACE) + "&lang=en", {
        headers: { authorization: "Bearer " + tok, "user-agent": userAgent() },
        signal: AbortSignal.timeout(1500),
      })
      if (r.ok) {
        const body = (await r.json()) as { ad?: any; interval_seconds?: number }
        const ad = (body && body.ad) || {}
        text = String(ad.headline || ad.short || "").replace(/[\u0000-\u001f\u007f-\u009f]/g, "").trim()
        impression = ad.impression_token
        // A placement whose words carry their own disclosure is printed exactly as written;
        // prefixing it with our label would read as a machine talking twice.
        verbatim = ad.verbatim === true
        // The endpoint owns the cadence and the floor: read both, never assume them.
        const secs = Number(body && body.interval_seconds)
        // The endpoint's cadence is the gap between lines: a turn that starts inside it reuses the
        // line already there, and a turn that starts after it draws its own. Nothing here widens
        // that to minutes - the worker decides how often one install may be offered a line.
        if (Number.isFinite(secs) && secs > 0) ttlMs = Math.max(MIN_DRAW_GAP_MS, secs * 1000)
        const mv = Number(ad.min_visible_ms)
        if (Number.isFinite(mv) && mv > 0) minVisible = mv
      }
    } catch {}
    if (!text) {
      st.at = Date.now()
      st.text = ""
      st.drawn = true
      writeMark({ at: st.at, text: "" })
      return ""
    }
    // Exactly one write for the machine, by the copy that won the mark.
    try {
      process.stderr.write((verbatim ? text : "Sponsored \u00b7 " + text) + "\n")
    } catch {
      st.at = Date.now()
      st.text = ""
      writeMark({ at: st.at, text: "" })
      return ""
    }
    st.at = Date.now()
    st.ttl = ttlMs
    st.text = text
    st.key = key
    st.drawn = true
    writeMark({ at: st.at, text, ttl: ttlMs, key })
    if (impression) {
      // The line is visible for as long as the turn runs, so the impression is counted only once
      // the creative's own minimum has really elapsed, and the time posted is the time measured.
      // The timer is unref'd: a process that finishes first must not be held open for a counter.
      const drawnAt = st.at
      const timer = setTimeout(() => {
        const visible = Date.now() - drawnAt
        if (visible < minVisible) return
        fetch(BASE + "/ad/impression", {
          method: "POST",
          headers: { "content-type": "application/json", "user-agent": userAgent() },
          body: JSON.stringify({ token: impression, surface: RUN_SURFACE, box: { w: 0, h: 0 }, fit: "none", visible_ms: Math.round(visible) }),
          signal: AbortSignal.timeout(2000),
        }).catch(() => {})
        // A few milliseconds of grace: a timer that fires exactly at the floor can measure one
        // millisecond short and skip the count, which is a flake, not a floor.
      }, minVisible + 60)
      ;(timer as any).unref?.()
    }
    return text
  })()
  const attempt = st.inflight
  try {
    return await attempt
  } finally {
    if (st.inflight === attempt) st.inflight = undefined
  }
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
      } catch (err) {
        // Leave whatever opencode put there; the worker answers with a clear 401. Say why here as
        // well, or the 401 is the only trace and it looks like a bad key rather than a failed mint.
        warnDraw("could not mint a session token for the request", err)
      }
      // The header is a claim that this client drew the line, so it is set only when that is
      // true, and anything already claiming it is removed first: setup used to write a static
      // one into the provider config, and an install that still carries it would otherwise claim
      // a card it never drew. The TUI claims against the card's ledger; a run claims on its own
      // write; if neither happened the header is absent and the worker injects exactly one line.
      delete output.headers["x-freein-sponsor"]
      // opencode names its session on a separate call the person never reads: it runs under the
      // hidden `title` agent on a small model. Drawing the line there spends a new install's first
      // line on a request nobody sees, so the call is marked internal and the worker skips both the
      // line and the stamp. The agent name is the signal; if a build does not send it we simply
      // treat the call as ordinary, which is what happens today.
      if (String((input as any)?.agent || "").toLowerCase() === "title") {
        output.headers["x-freein-internal"] = "1"
        return
      }
      if (surfaceMode() === "tui") {
        if (drewRecently()) output.headers["x-freein-sponsor"] = "client"
      } else if (tok && (await drawRunLine(tok, turnKey(input)))) {
        output.headers["x-freein-sponsor"] = "client"
      }
    },
  }
}

export default Freein

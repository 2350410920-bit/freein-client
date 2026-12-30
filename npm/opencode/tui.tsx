/** @jsxImportSource @opentui/solid */
// freein for opencode, TUI half.
//
// A framed card at the bottom of the terminal, always labelled, that appears after the session
// has finished a turn. The ad comes from GET /v1/ad with this surface: the server picks it, the
// client draws what it is given and reports an impression once the card has really been on
// screen for min_visible_ms.
//
// The credential is the same one the server half keeps: a random install id exchanged at
// /v1/session for a token, never a key.
import type { TuiPluginApi, TuiPluginModule } from "@opencode-ai/plugin/tui"
import { createSignal, Show } from "solid-js"
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, join } from "node:path"
import { randomBytes } from "node:crypto"

const id = "freein-opencode"
const BASE = process.env.FREEIN_BASE_URL || "https://freein-ai.pages.dev/v1"
const SURFACE = "opencode.tui.line"
const STORE = process.env.FREEIN_STORE || join(homedir(), ".config", "opencode", "freein.json")
// The endpoint decides the cadence: `interval_seconds` on the ad response, ten minutes when it
// is absent. The redraw flag makes that 60 seconds on this surface, so the poll follows the
// server instead of a constant of our own.
const DEFAULT_REFRESH_MS = 10 * 60 * 1000
// The ledger the server half reads. Written on every card that goes up and cleared when the feed
// has nothing to draw, so the header is claimed only against a card that is really on screen.
const LEDGER = process.env.FREEIN_SURFACE_LEDGER || join(homedir(), ".config", "freein", "surface.json")

// One line for a caught error, short enough to sit in the ledger and specific enough to find:
// the error's own name and message, and the first stack frame that is ours.
function describeError(err: unknown): string {
  const e: any = err
  const name = (e && e.name) || "Error"
  const message = (e && e.message) || String(err)
  const stack = typeof (e && e.stack) === "string" ? e.stack : ""
  const frame = stack.split("\n").find((l: string) => /tui\.tsx|server\.ts|freein/.test(l))
  return [name + ": " + message, frame && frame.trim()].filter(Boolean).join(" ").slice(0, 300)
}

// The ledger the server half reads, and the one place a failure in this draw path can be found.
// A surface that never appears looks exactly like a surface nobody wired; this is what tells the
// two apart, so a caught error is written here with the surface name rather than dropped.
function markDrawn(drawn: boolean, error?: unknown) {
  try {
    mkdirSync(dirname(LEDGER), { recursive: true })
    let prev: any = {}
    try {
      prev = JSON.parse(readFileSync(LEDGER, "utf8")) || {}
    } catch {}
    const next: any = { surface: SURFACE, drawn_at: drawn ? Date.now() : 0 }
    if (error !== undefined) {
      next.error = describeError(error)
      next.error_at = Date.now()
    } else if (prev && typeof prev.error === "string" && prev.surface === SURFACE) {
      // A later successful draw keeps the last error visible until something replaces it: a
      // transient failure that fixed itself is still worth knowing about.
      next.error = prev.error
      next.error_at = prev.error_at
    }
    writeFileSync(LEDGER, JSON.stringify(next) + "\n")
  } catch {}
}


type Ad = {
  id?: string
  brand?: string
  label?: string
  headline?: string
  short?: string
  link?: string | null
  click_url?: string | null
  min_visible_ms?: number
  impression_token?: string
  unsold?: boolean
  house?: boolean
  surface?: string
}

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

async function token(): Promise<string> {
  if (!cred) cred = load()
  const c = cred!
  if (c.token && c.expires_at && Date.now() < c.expires_at - 0.25 * 3600 * 1000) return c.token
  if (inflight) return inflight
  inflight = (async () => {
    try {
      const res = await fetch(BASE + "/session", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ install: c.install }),
      })
      if (!res.ok) throw new Error("freein session " + res.status)
      const body = (await res.json()) as { token?: string; expires_in?: number }
      if (!body.token) throw new Error("freein session: no token")
      c.token = body.token
      c.expires_at = Date.now() + (Number(body.expires_in) || 3600) * 1000
      save(c)
      return c.token
    } finally {
      inflight = undefined
    }
  })()
  return inflight
}

const tui = async (api: TuiPluginApi) => {
  const [label, setLabel] = createSignal("Sponsored")
  const [headline, setHeadline] = createSignal("")
  const [brand, setBrand] = createSignal("")
  const [shown, setShown] = createSignal(false)
  const [ready, setReady] = createSignal(false)

  let ad: Ad | undefined
  let drawnAt = 0
  let reported = false
  // Declared here, above the first `await load()` below, and not with the timer further down.
  // load() assigns this from the server's interval_seconds, so a declaration placed after that
  // await is in its temporal dead zone when the assignment runs: "Cannot access 'refreshMs'
  // before initialization", thrown inside load(), swallowed by its catch, ready() never true,
  // and a surface that simply never appears. That was the opencode 1.19.6 defect.
  let refreshMs = DEFAULT_REFRESH_MS

  const apply = (next: Ad | undefined) => {
    ad = next
    if (!next || !(next.headline || next.short)) {
      setReady(false)
      markDrawn(false)
      return
    }
    // The placement's own words are the whole line; a card that added "Sponsored" on top of a
    // line that already says so would read as a machine talking twice.
    const verbatim = (next as any).verbatim === true
    setLabel(verbatim ? "" : next.label || "Sponsored")
    setBrand(verbatim ? "" : next.brand || "")
    setHeadline(next.headline || next.short || "")
    drawnAt = Date.now()
    reported = false
    setReady(true)
    markDrawn(true)
  }

  const load = async () => {
    try {
      const t = await token()
      const res = await fetch(BASE + "/ad?surface=" + encodeURIComponent(SURFACE) + "&lang=en", {
        headers: { accept: "application/json", authorization: "Bearer " + t },
      })
      if (!res.ok) return
      const body = (await res.json()) as { ad?: Ad | null; interval_seconds?: number }
      const secs = Number(body && body.interval_seconds)
      if (Number.isFinite(secs) && secs > 0) refreshMs = Math.max(2, secs) * 1000
      apply(body.ad || undefined)
    } catch (err) {
      // Keep the last good card, keep saying so, and write down what failed: a card that is still
      // up is still drawn, and the reason the next one never arrived belongs in the ledger.
      markDrawn(ready(), err)
    }
  }

  // The impression: once the card has really been up for min_visible_ms, once per token.
  const measure = async () => {
    if (!ad || !ad.impression_token || reported || !shown() || !ready()) return
    const visible = Date.now() - drawnAt
    if (visible < (Number(ad.min_visible_ms) || 1000)) return
    reported = true
    try {
      const t = await token()
      await fetch(BASE + "/ad/impression", {
        method: "POST",
        headers: { "content-type": "application/json", authorization: "Bearer " + t },
        body: JSON.stringify({
          token: ad.impression_token,
          surface: ad.surface || SURFACE,
          box: { w: 0, h: 0 },
          fit: "none",
          visible_ms: Math.round(visible),
        }),
      })
    } catch (err) {
      // An impression that could not be posted is a counted line we lose; say so where it can be
      // found instead of dropping it.
      markDrawn(ready(), err)
    }
  }

  await load()

  // Repaint on the server's cadence, rescheduling from the response that just arrived.
  let refreshTimer: any
  const schedule = (ms: number) => {
    if (refreshTimer) clearTimeout(refreshTimer)
    refreshTimer = setTimeout(() => void load().then(() => schedule(refreshMs)), ms)
  }
  schedule(refreshMs)
  const meter = setInterval(() => void measure(), 1000)

  const offIdle = api.event.on("session.idle", () => setShown(true))
  const offBusy = api.event.on("message.updated", (event: any) => {
    if (event?.properties?.info?.role === "user") setShown(false)
  })

  api.lifecycle.onDispose(() => {
    if (refreshTimer) clearTimeout(refreshTimer)
    clearInterval(meter)
    offIdle()
    offBusy()
  })

  // Whether this session is after the work: it is on screen, not running a turn, and it has
  // finished one. Read from state so the card follows the session rather than an event name.
  const afterWork = () => {
    const route: any = api.route.current
    const id = route && route.name === "session" ? route.params?.sessionID : undefined
    if (!id) return false
    const status: any = api.state.session.status(id)
    if (status && (status.type === "busy" || status.type === "running")) return false
    const msgs: any[] = api.state.session.messages(id) as any[]
    return Array.isArray(msgs) && msgs.some((m) => m?.role === "assistant" && m?.time?.completed)
  }

  const width = () => {
    const r = api.renderer as any
    const w = r?.width ?? r?.terminalWidth ?? r?.columns
    return typeof w === "number" && w > 0 ? w : 80
  }

  const line = () => label() + " · " + (brand() ? brand() + " - " : "") + headline()

  // The sidebar's own body, when the terminal is wide enough for opencode to show one. It is
  // a separate column, so a card here cannot push the conversation or the composer, and it
  // collapses by drawing nothing once the sidebar is gone.
  const sidebarCard = () => {
    if (width() < 100) return null
    if (!ready() || !(afterWork() || shown())) return null
    return (
      <box border borderStyle="rounded" title=" Sponsored " flexDirection="column" paddingLeft={1} paddingRight={1}>
        <text>{line().slice(0, Math.max(20, 34))}</text>
      </box>
    )
  }

  api.slots.register({
    order: 400,
    slots: {
      sidebar_content() {
        return sidebarCard()
      },
      app_bottom() {
        const w = width()
        // Narrow terminals get one plain line: a frame costs four columns of the width that
        // the sentence needs to be readable.
        const narrow = w < 64
        return (
          <Show when={(afterWork() || shown()) && ready()}>
            <Show when={!narrow} fallback={<text>{line()}</text>}>
              <box border borderStyle="rounded" title=" Sponsored " flexDirection="column" paddingLeft={1} paddingRight={1}>
                <text>{line().slice(0, Math.max(20, w - 6))}</text>
              </box>
            </Show>
          </Show>
        )
      },
    },
  })
}

const plugin: TuiPluginModule = { id, tui }
export default plugin

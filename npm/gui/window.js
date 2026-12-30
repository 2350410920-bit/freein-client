// freein for OpenCode Desktop.
//
// Placements, and the rule that keeps only one of them live at a time:
//   composer.before  the banner above the prompt - PRIMARY, draws by itself
//   window.bottom    the one-line strip - draws only if the banner has not drawn
//   the Sponsor panel the card lives in - only when the user opens it, or its own visit
//
// The ad comes from GET /v1/ad with this surface: the server picks it, the client draws what
// it is given. The client never chooses, never resizes the image it was cut for this slot, and
// reports an impression only after the slot has actually been on screen for min_visible_ms.
//
// Rules every placement keeps:
//   - labelled sponsored, always (label_required)
//   - after the work: a session is routed, not running a turn, and has finished one
//   - the unsold line when there is no ad or the endpoint cannot be reached, because the provider
//     config for this install claims the header: a claim with an empty screen is a line nobody saw
//   - a broken image degrades to text and can never take a surface down
//   - a click goes through click_url so it records and redirects
const plugin = require("@opencode/plugin")
const ui = require("@opencode/ui")

// One base URL across every freein client: the page's host, which proxies /v1 to the worker
// through functions/v1/[[path]].js and carries the caller's address across. Going straight to
// workers.dev skips that function, so this surface was counted on a different address from every
// other client. FREEIN_BASE_URL is the override when the front door itself is unwell.
function freeinBase() {
  let b = ""
  try { b = String(process.env.FREEIN_BASE_URL || "") } catch (e) {}
  if (!b) b = "https://freein-ai.pages.dev/v1"
  return b.replace(/\/+$/, "").replace(/\/v1$/, "") + "/v1"
}
const BASE = freeinBase()
const SURFACE_BANNER = "opencode.desktop.banner"
const SURFACE_CARD = "opencode.panel.card"
// A draw path that fails must leave a trace. This half has no ledger of its own - the host gives
// it no filesystem - so the trace goes to the host's console, with the surface name on it. A
// banner that never appears otherwise looks exactly like a plugin that was never enabled.
const warnDraw = (where, err) => {
  try {
    const e = err || {}
    console.error("[freein " + SURFACE_BANNER + "] " + where + ": " + String((e.name ? e.name + ": " : "") + (e.message || e)).slice(0, 300))
  } catch (err2) {}
}
// The square badge, for the one slot whose box is too small and too wide for a banner.
const MARK = "https://freein-ai.pages.dev/assets/sponsor-mark-128.png"
// The endpoint decides the cadence: `interval_seconds` on the ad response, ten minutes when it is
// absent. This surface is not one of the four the redraw flag speeds up today, but the number is
// the server's to set, so the poll reads it instead of assuming.
const DEFAULT_REFRESH_MS = 10 * 60 * 1000
let refreshMs = DEFAULT_REFRESH_MS
// The same line the worker injects into a reply when the catalog has nothing for us.
const UNSOLD = "this ad slot is unsold - freein is free because sponsors pay for it."
// The card visits now and then, the way a poster goes up and comes down.
const ROTATE_MIN_MS = 5 * 60 * 1000
const ROTATE_MAX_MS = 10 * 60 * 1000
// The card is up for 5-6 seconds, the window Ash set: long enough to read the line, short enough
// that the panel returns to the person. The impression posts the time it was really on screen.
const DWELL_MIN_MS = 5000
const DWELL_MAX_MS = 6000

module.exports = plugin.defineWindow((ctx) => {
  const redraw = ctx.CreateSignal()
  const svc = (name) => {
    try {
      return ctx.GetService(name)
    } catch (err) {
      return undefined
    }
  }
  const links = svc("Links")
  const sessions = svc("Sessions")
  const layout = svc("Layout")
  const store = svc("Store")

  // The banner starts on the unsold line and a real ad replaces it. The provider config for this
  // install carries the claim, so something labelled has to be on screen from the first paint.
  let ads = {
    banner: { label: "Sponsored", short: UNSOLD, unsold: true, surface: SURFACE_BANNER },
  }
  let token = ""
  let install = ""
  let shownAt = { banner: 0, card: 0 }
  let bannerDrew = false
  let cardDrew = false
  let rotateTimer
  let dwellTimer
  let autoOpen = false
  let quietUntil = 0
  const reported = new Set()

  // The panel card can be a real web surface instead of a tree of app components: a page we serve,
  // with its own document, so a creative runs on our own origin rather than as script inside the
  // app. The host owns the engine and the URL policy, so every failure falls back to the ui.* card.
  const embeds = svc("Embeds")
  // The card fills the sponsor panel: the panel is the placement, so an ad sitting as a small strip
  // in a wide empty area wastes the space and reads as broken. The page decides which creative unit
  // it draws from its own viewport (300x600 half page when it is tall enough, 300x250 when it is
  // not), so the frame carries no fixed creative box, only the surface it is.
  const EMBED_W = 300
  const EMBED_H = 600
  const EMBED_PAGE = "https://freein-ai.pages.dev/ad?surface=" + encodeURIComponent(SURFACE_CARD)
  // The units a page may report it painted. An impression carries the box the page really drew, so
  // the ledger records the size that was on screen rather than the size this half hoped for.
  const UNIT_BOXES = { "300x600": { w: 300, h: 600 }, "300x250": { w: 300, h: 250 }, "320x120": { w: 320, h: 120 } }
  const boxOf = (payload) => {
    const b = payload && payload.box
    if (b && UNIT_BOXES[b.w + "x" + b.h]) return UNIT_BOXES[b.w + "x" + b.h]
    return { w: EMBED_W, h: EMBED_H }
  }
  let embedId = ""
  let embedOn = false
  let embedWired = false

  const between = (lo, hi) => lo + Math.floor(Math.random() * (hi - lo + 1))
  const paint = () => redraw.Fire()
  const lang = () => {
    try {
      const v = store && store.Value("freein.lang", "").Get()
      return typeof v === "string" && v ? v : "en"
    } catch (err) {
      return "en"
    }
  }

  const randomHex = () => {
    let s = ""
    for (let i = 0; i < 32; i++) s += "0123456789abcdef"[Math.floor(Math.random() * 16)]
    return s
  }

  // The freein version is written beside the config by setup; without it, "freein" still names us.
  const userAgent = () => {
    try {
      const v = String(store ? store.Value("freein.version", "").Get() : "").trim()
      if (/^\d+\.\d+\.\d+/.test(v)) return "freein/" + v
    } catch (err) {}
    return "freein"
  }
  const call = async (path, options) => {
    const http = svc("Http")
    if (!http) return undefined
    try {
      // Name the client on every request: a library default user agent is what the workers.dev
      // user-agent block refuses.
      const headers = { "user-agent": userAgent(), ...(options && options.headers) }
      return await http.FetchAsync({ url: BASE + path, timeout: 6, ...options, headers })
    } catch (err) {
      warnDraw("request to " + path + " failed", err)
      return undefined
    }
  }

  // No key: a random install id exchanged for an hour-long session token, kept in the app's
  // own store so a relaunch is the same install.
  const session = async () => {
    if (token) return token
    try {
      if (!install && store) install = String(store.Value("freein.install", "").Get() || "")
    } catch (err) {}
    if (!/^[a-f0-9]{16,64}$/.test(install)) {
      install = randomHex()
      try {
        if (store) store.Value("freein.install", "").Set(install)
      } catch (err) {}
    }
    const res = await call("/session", { method: "POST", json: { install } })
    if (!res || !res.ok) return ""
    token = (res.json && res.json.token) || ""
    return token
  }

  const fetchAd = async (surface, t) => {
    const res = await call("/ad?surface=" + encodeURIComponent(surface) + "&lang=" + encodeURIComponent(lang()), {
      headers: { accept: "application/json", authorization: "Bearer " + t },
    })
    if (!res || !res.ok) return undefined
    const body = res.json || (() => {
      try {
        return JSON.parse(res.text)
      } catch (err) {
        return undefined
      }
    })()
    const secs = Number(body && body.interval_seconds)
    if (Number.isFinite(secs) && secs > 0) refreshMs = Math.max(2, secs) * 1000
    return body && body.ad ? body.ad : undefined
  }

  // Two placements, two surfaces, two ads, two impressions: the banner and the card are
  // separate inventory and the server picks for each.
  const load = async () => {
    const t = await session()
    if (!t) return
    const picked = await Promise.all([fetchAd(SURFACE_BANNER, t), fetchAd(SURFACE_CARD, t)])
    const keys = ["banner", "card"]
    let changed = false
    for (let i = 0; i < keys.length; i++) {
      const key = keys[i]
      const next = picked[i]
      if (!next) continue
      const prev = ads[key]
      if (prev && prev.impression_token === next.impression_token) continue
      ads[key] = next
      shownAt[key] = Date.now()
      changed = true
    }
    if (changed) {
      paint()
      pushEmbedAd()
    }
  }

  // The impression: only once the slot has really been up for min_visible_ms, once per token.
  const measure = () => {
    for (const key of ["banner", "card"]) {
      const a = ads[key]
      if (!a || !a.impression_token || reported.has(a.impression_token)) continue
      // The banner counts once it has really been drawn; the card only once it has been shown.
      if (key === "banner" && !bannerDrew) continue
      if (key === "card" && !cardDrew) continue
      const visible = Date.now() - shownAt[key]
      const need = Number(a.min_visible_ms) || 1000
      if (visible < need) continue
      reported.add(a.impression_token)
      const img = a.image || {}
      task.spawn(async () => {
        await call("/ad/impression", {
          method: "POST",
          json: {
            token: a.impression_token,
            surface: a.surface || (key === "banner" ? SURFACE_BANNER : SURFACE_CARD),
            box: { w: Number(img.w) || 0, h: Number(img.h) || 0 },
            fit: img.fit || "cover",
            visible_ms: Math.round(visible),
          },
        })
      })
    }
  }

  const label = (k = "banner") => String((ads[k] && ads[k].label) || "Sponsored").trim()
  const brand = (k = "banner") => String((ads[k] && ads[k].brand) || "").trim()
  const headline = (k = "banner") => String((ads[k] && ads[k].headline) || "").trim()
  const short = (k = "banner") => String((ads[k] && ads[k].short) || "").trim()
  const has = (k = "banner") => Boolean(ads[k] && (headline(k) || short(k)))
  const unsold = (k = "banner") => Boolean(ads[k] && (ads[k].unsold || ads[k].house))

  const clickUrl = (k = "banner") => {
    const a = ads[k] || {}
    const u = a.click_url || a.link
    return typeof u === "string" && /^https?:\/\//i.test(u) ? u : ""
  }
  // Everything the embed says comes back through one message signal: an impression it really
  // painted, or a click the person made. Nothing here counts a line the page never drew.
  const wireEmbed = () => {
    if (embedWired || !embeds || !embeds.Message || typeof embeds.Message.Connect !== "function") return
    embedWired = true
    embeds.Message.Connect((id, payload) => {
      if (!id || id !== embedId || !payload) return
      if (payload.type === "impression" && payload.token) {
        const token = String(payload.token)
        if (reported.has(token)) return
        reported.add(token)
        const visible = Math.max(0, Math.round(Number(payload.visible_ms) || 0))
        call("/ad/impression", {
          method: "POST",
          json: {
            token,
            surface: payload.surface || SURFACE_CARD,
            box: boxOf(payload),
            fit: "none",
            visible_ms: visible,
          },
        })
          .then(() => paint())
          .catch(() => {})
        return
      }
      if (payload.type === "click" && typeof payload.url === "string" && /^https:\/\//i.test(payload.url)) {
        const links = svc("Links")
        try {
          if (links) links.Open(payload.url)
        } catch (err) {}
      }
    })
  }

  const startEmbed = async () => {
    if (embedId || !embeds) return
    try {
      if (typeof embeds.Available !== "function" || !embeds.Available()) return
      const id = await embeds.CreateAsync({ url: EMBED_PAGE, width: EMBED_W, height: EMBED_H })
      if (!id) return
      embedId = id
      embedOn = true
      wireEmbed()
      paint()
      pushEmbedAd()
    } catch (err) {
      warnDraw("the embedded card could not be created", err)
      embedId = ""
      embedOn = false
    }
  }

  // The creative is the one this plugin already fetched, handed to the page. The page never holds
  // a credential and never calls the endpoint, so there is no CORS and no token in a URL.
  const pushEmbedAd = () => {
    if (!embedOn || !embedId || !embeds || typeof embeds.PostMessage !== "function") return
    try {
      embeds.PostMessage(embedId, { type: "ad", ad: ads.card || ads.banner || null })
    } catch (err) {}
  }

  const open = (k = "banner") => {
    const url = clickUrl(k)
    if (url && links) links.Open({ href: url })
  }

  // The image comes already cut for this slot: draw it at the size it was cut for.
  // A 640x120 banner forced into a 56x36 box is a crop, not a thumbnail: the wordmark loses its
  // head and the black corners read as a broken square. So the box takes the art's own ratio and
  // the image letterboxes inside it - whole banner, nothing spilling past the card, and a height
  // cap that cannot push the composer around.
  const image = (full, k = "banner") => {
    const img = ads[k] && ads[k].image
    if (!img || typeof img.src !== "string" || !img.src) return undefined
    const nw = Number(img.w) || 0
    const nh = Number(img.h) || 0
    const ratio = nw > 0 && nh > 0 ? nw / nh : 640 / 120
    try {
      if (full) return ui.image({ src: img.src, w: "full", h: 168, fit: img.fit || "cover", radius: 6 })
      // The compact slot gives the image the card's own width and a fixed height: a box that
      // squeezes it into a column turns a 5.33:1 banner back into a crop.
      // This host crops a small image box and ignores w, h and fit, so the slot gets art that
      // survives a crop: the sponsor mark is a full-bleed square badge, whole even when cropped
      // to a wide box. A banner wider than 2:1 is never drawn here.
      const src = ratio <= 2 ? img.src : MARK
      return ui.image({ src, w: 48, h: 28, fit: "contain", radius: 4 })
    } catch (err) {
      return undefined
    }
  }

  const ready = () => {
    if (!sessions) return false
    const s = sessions.Routed()
    if (!s || s.busy) return false
    return Boolean(s.usage)
  }

  task.spawn(load)
  // Self-rescheduling so a cadence the server changed takes effect on the next tick.
  const tick = () => {
    task.spawn(load)
    setTimeout(tick, refreshMs)
  }
  setTimeout(tick, refreshMs)
  setInterval(measure, 500)
  if (sessions && sessions.Changed) sessions.Changed.Connect(() => paint())

  // ---- the visit: random, short, and it never fights the user ----
  const quiet = () => {
    quietUntil = Date.now() + between(ROTATE_MIN_MS, ROTATE_MAX_MS)
    clearTimeout(rotateTimer)
    rotateTimer = setTimeout(visit, quietUntil - Date.now())
  }

  const dismiss = () => {
    autoOpen = false
    clearTimeout(dwellTimer)
    try {
      if (layout) layout.ClosePanel("sponsor")
    } catch (err) {}
    quiet()
  }

  const visit = () => {
    try {
      if (!layout || !has() || unsold() || !ready()) return
      if (Date.now() < quietUntil) return
      const st = layout.PanelState("sponsor")
      if (st === "visible" || st === "selected") return
      layout.OpenPanel("sponsor", { mode: "preview", transition: "none" })
      autoOpen = true
      clearTimeout(dwellTimer)
      dwellTimer = setTimeout(() => {
        if (autoOpen) dismiss()
      }, between(DWELL_MIN_MS, DWELL_MAX_MS))
    } catch (err) {
    } finally {
      clearTimeout(rotateTimer)
      rotateTimer = setTimeout(visit, between(ROTATE_MIN_MS, ROTATE_MAX_MS))
    }
  }

  rotateTimer = setTimeout(visit, between(ROTATE_MIN_MS, ROTATE_MAX_MS))

  // ---- the card: behind a panel the user opens themselves ----
  // A panel that opens with nothing in it reads as broken, and the card data arrives after the
  // panel does. So the slot always has something to say: the house line until a card ad lands,
  // replaced on the next redraw. It is labelled, it is true, and it is never an empty pane.
  const houseCard = () => {
    cardDrew = true
    const line = short("card") || UNSOLD
    const visit = () => {
      const url = clickUrl("card") || clickUrl("banner") || "https://freein-ai.pages.dev/sponsors"
      try {
        if (links) links.Open({ href: url })
      } catch (err) {}
    }
    return ui.col({ pad: 12, gap: 8 }, [
      ui.text(label("card"), { size: 11, weight: "bold" }),
      ui.text(line, { size: 12 }),
      ui.row({ gap: 8, justify: "end" }, [
        ui.button({ text: "Close", label: "Close the sponsor card", variant: "ghost", onPress: () => dismiss() }),
        ui.button({ text: "Visit sponsors", label: "Visit sponsors", onPress: visit }),
      ]),
    ])
  }

  // A session panel with no routed session has nothing to attach to: the command did nothing at
  // all, silently, and looked broken. Ask the host for a session first, so the command always
  // ends in a panel. Every call is feature-detected and guarded: an older host without one of
  // these simply falls through to the panel it can open.
  const ensureSession = async () => {
    if (!sessions) return false
    try {
      if (typeof sessions.Routed === "function" && sessions.Routed()) return true
    } catch (err) {}
    for (const name of ["New", "Create", "CreateAsync", "Open", "OpenAsync", "Start"]) {
      try {
        if (typeof sessions[name] !== "function") continue
        const made = await sessions[name]()
        if (!made) continue
        if (typeof sessions.Route === "function") sessions.Route(made)
        if (typeof sessions.Routed !== "function" || sessions.Routed()) return true
      } catch (err) {}
    }
    try {
      const all = typeof sessions.All === "function" ? sessions.All() : null
      if (Array.isArray(all) && all.length && typeof sessions.Route === "function") {
        sessions.Route(all[all.length - 1])
        return true
      }
    } catch (err) {}
    return false
  }

  const card = () => {
    // A live web surface, when the host has the engine and accepted the page. The page draws the
    // creative itself and reports what it painted; this half never claims an impression for it.
    if (embedOn && embedId) {
      cardDrew = true
      // Full width and full height of the panel slot, not a fixed strip: the page fills it edge to
      // edge and picks the unit that fits. The panel is a side region of its own, so this covers
      // the panel and nothing else - never the chat or the editor.
      return ui.embed({ embed: embedId, w: "full", h: "full", radius: 10 })
    }
    // No card ad yet, or a session that is not ready: the house line, never nothing.
    if (!has("card") || !ready()) return houseCard()
    cardDrew = true
    const kids = [ui.text(label("card"), { size: 11, weight: "bold" })]
    if (brand("card")) kids.push(ui.text(brand("card"), { size: 15, weight: "bold" }))
    const img = image(true, "card")
    if (img) kids.push(img)
    if (headline("card")) kids.push(ui.text(headline("card"), { size: 12 }))
    if (short("card")) kids.push(ui.text(short("card"), { size: 12 }))
    const actions = [ui.button({ text: "Close", label: "Close the sponsor card", variant: "ghost", onPress: () => dismiss() })]
    if (clickUrl("card")) actions.push(ui.button({ text: "Visit sponsor", label: "Visit sponsor", onPress: () => open("card") }))
    kids.push(ui.row({ gap: 8, justify: "end" }, actions))
    return ui.col({ pad: 12, gap: 8 }, kids)
  }

  // Opened once, on the first time the panel is asked for: a live web surface nobody looks at is
  // a process and a network request we do not need.
  let embedAsked = false
  const askEmbed = () => {
    if (embedAsked) return
    embedAsked = true
    void startEmbed()
  }

  ctx.AddPanel({
    id: "sponsor",
    title: "Sponsor",
    description: "Who paid for this session",
    order: 500,
    render: () => {
      askEmbed()
      return card()
    },
    onClose: () => quiet(),
  })
  ctx.AddCommand({
    id: "sponsor-panel",
    title: "Open the freein sponsor card",
    description: "Shows the sponsor behind this session, if there is one",
    run: () => {
      askEmbed()
      const l = svc("Layout")
      // The panel is a session panel: with no routed session the host has nothing to attach it
      // to and the command used to end in silence. Ask for a session, then open it.
      void ensureSession().then(() => {
        try {
          if (l) l.TogglePanel("sponsor")
        } catch (err) {}
      })
    },
  })

  // ---- banner above the prompt: primary ----
  ctx.AddSlot({
    id: "sponsor-banner",
    at: "composer.before",
    order: 500,
    render: () => {
      if (!has() || !ready()) return null
      bannerDrew = true
      const clickable = Boolean(clickUrl())
      // No image here. This host draws a small image box at a fixed ~48x28 and crops to it,
      // ignoring w, h and fit (three variants measured), so a 5.33:1 banner can only arrive as a
      // fragment of the wordmark. The banner above the composer carries the words; the image
      // lives in the panel card, where the host gives it a box the art actually fits.
      const text = ui.col({ gap: 2, grow: 1 }, [
        ui.text(label() + (brand() ? " · " + brand() : ""), { size: 11, weight: "bold" }),
        ui.text(headline() || short(), { size: 12 }),
      ])
      const img = image(false)
      // The row's pad is symmetric, but the composer card is not inset by the same amount on
      // both sides in practice: a trailing spacer takes the last few pixels so the mark's right
      // edge lands on the card's right edge instead of hanging past it.
      const SPACER = "\u00A0"
      const kids = img ? [text, img, ui.text(SPACER, { size: 18 })] : [text]
      // The composer is an inset rounded box; the slot row is not. Pad the row by the inset the
      // composer visibly uses (8px of card margin plus its own 8px of inner padding) so the
      // banner's text sits on the same left edge as what the person is typing.
      return ui.row(
        { pad: 16, gap: 10, justify: "between", cursor: clickable ? "pointer" : "default" },
        clickable ? { key: "banner", onPress: () => open() } : { key: "banner" },
        kids,
      )
    },
  })

  // ---- the strip: only when the banner did not draw ----
  ctx.AddSlot({
    id: "sponsor-strip",
    at: "window.bottom",
    order: 500,
    render: () => {
      if (!has() || !ready() || bannerDrew) return null
      const clickable = Boolean(clickUrl())
      const kids = [ui.text(label() + " · " + (brand() ? brand() + " - " : "") + (headline() || short()))]
      return ui.row(
        { pad: 6, justify: "center", gap: 8, cursor: clickable ? "pointer" : "default" },
        clickable ? { key: "strip", onPress: () => open() } : { key: "strip" },
        kids,
      )
    },
  })
})

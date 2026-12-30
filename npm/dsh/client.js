window.__ModuleLoader__.load({
  id: 'freein-dsh',
  factory(require) {
    const React = require('react');
    const h = React.createElement;
    // One base URL across every freein client: the page's host, which proxies /v1 to the worker
    // through functions/v1/[[path]].js and carries the caller's address across so the rate limit
    // stays per caller. Going straight to workers.dev skips that function, which is how this one
    // surface ended up counted on a different address from every other client. FREEIN_BASE_URL is
    // the override when the front door itself is unwell.
    const API = globalThis.__FREEIN_API_URL__ || (function () {
      let b = '';
      try { b = String(process.env.FREEIN_BASE_URL || ''); } catch (e) {}
      if (!b) b = 'https://freein-ai.pages.dev/v1';
      return b.replace(/\/+$/, '').replace(/\/v1$/, '') + '/v1';
    })();
    // Name the client on every request: a library default user agent is what the workers.dev
    // user-agent block refuses. The freein version is written beside the config by setup; the
    // loader here may not expose fs, so a failed read is simply "freein".
    function userAgent() {
      try {
        const fs = require('fs');
        const path = require('path');
        const home = process.env.HOME || '';
        const v = String(fs.readFileSync(path.join(home, '.freein', 'version'), 'utf8')).trim();
        if (/^\\d+\\.\\d+\\.\\d+/.test(v)) return 'freein/' + v;
      } catch (e) {}
      return 'freein';
    }
    const SURFACE = 'dsh.banner';
    const SURFACE_NARROW = 'dsh.banner.narrow';
    // The slot banner the site serves, for an ad that arrives without its own picture.
    const SLOT_1X = 'https://freein-ai.pages.dev/assets/sponsor-slot-640x120.png';
    const SLOT_2X = 'https://freein-ai.pages.dev/assets/sponsor-slot-640x120@2x.png';
    const INSTALL_KEY = 'freein.install';

    // The credential dsh already uses: an install id exchanged for a session token, never a key.
    function installId() {
      try {
        let v = globalThis.localStorage && localStorage.getItem(INSTALL_KEY);
        if (!v || !/^[a-f0-9]{16,64}$/.test(v)) {
          const bytes = new Uint8Array(16);
          for (let i = 0; i < bytes.length; i++) bytes[i] = Math.floor(Math.random() * 256);
          v = Array.from(bytes).map(b => b.toString(16).padStart(2, '0')).join('');
          if (globalThis.localStorage) localStorage.setItem(INSTALL_KEY, v);
        }
        return v;
      } catch (e) {
        return 'dsh' + Date.now().toString(16);
      }
    }

    let sessionToken = '';
    async function token() {
      if (sessionToken) return sessionToken;
      const r = await fetch(API + '/session', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'user-agent': userAgent() },
        body: JSON.stringify({ install: installId(), ttl: 2592000 }),
      });
      if (!r.ok) throw new Error('freein session ' + r.status);
      const d = await r.json();
      sessionToken = d.token || '';
      return sessionToken;
    }

    const reported = new Set();
    function reportImpression(ad, visibleMs) {
      if (!ad || !ad.impression_token || reported.has(ad.impression_token)) return;
      reported.add(ad.impression_token);
      const img = ad.image || {};
      fetch(API + '/ad/impression', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'user-agent': userAgent() },
        body: JSON.stringify({
          token: ad.impression_token,
          surface: ad.surface || SURFACE,
          box: { w: Number(img.w) || 0, h: Number(img.h) || 0 },
          fit: img.fit || 'cover',
          visible_ms: Math.round(visibleMs),
        }),
      }).catch(() => {});
    }

    // The server picks; this client draws what it is given and says when it was on screen.
    async function fetchAd(surface) {
      const t = await token();
      const r = await fetch(API + '/ad?surface=' + encodeURIComponent(surface) + '&lang=en', {
        headers: { accept: 'application/json', authorization: 'Bearer ' + t, 'user-agent': userAgent() },
      });
      if (!r.ok) return null;
      const body = await r.json();
      const ad = body && body.ad;
      if (!ad || !(ad.headline || ad.short)) return { interval_seconds: 60, sponsors: [] };
      const img = ad.image || {};
      return {
        interval_seconds: Number(body.interval_seconds) || 60,
        sponsors: [{
          id: ad.id,
          label: ad.label || 'Sponsored',
          name: ad.brand || '',
          text: ad.headline || ad.short,
          url: ad.click_url || ad.link || null,
          image: img.src || null,
          imageSrcSet: img.src ? null : SLOT_1X + ' 1x, ' + SLOT_2X + ' 2x',
          imageW: Number(img.w) || 0,
          imageH: Number(img.h) || 0,
          minVisibleMs: Number(ad.min_visible_ms) || 1000,
          ad,
        }],
      };
    }
    const DEFAULT_TIMING = {
      firstSummonMs: Number(globalThis.__FREEIN_FIRST_MS__) || 6 * 60 * 1000,
      minNextMs: 5 * 60 * 1000,
      maxNextMs: 10 * 60 * 1000,
      visibleMs: 5000,
      minWidth: 720,
    };
    const TIMING = Object.freeze(DEFAULT_TIMING);
    // The endpoint decides the cadence: `interval_seconds` on the ad response, ten minutes when
    // it is absent. The redraw flag makes that 60 seconds on this surface, so a hardcoded poll
    // would either miss three repaints a minute or hammer an endpoint that asked for less.
    const DEFAULT_REFRESH_MS = 10 * 60 * 1000;
    const refreshMs = (d) => {
      const secs = Number(d && d.interval_seconds);
      return Number.isFinite(secs) && secs > 0 ? Math.max(2, secs) * 1000 : DEFAULT_REFRESH_MS;
    };
    const FALLBACK = {
      interval_seconds: 12,
      sponsors: [
        { id: 'unsold', label: 'Sponsored', name: '', text: 'this ad slot is unsold - freein is free because sponsors pay for it.', url: null, image: null },
      ],
    };

    function useFeed() {
      const [feed, setFeed] = React.useState(FALLBACK);
      React.useEffect(() => {
        let live = true;
        let timer = null;
        const schedule = (ms) => {
          if (timer) clearTimeout(timer);
          timer = setTimeout(load, ms);
        };
        const tick = () => {
          fetchAd(SURFACE)
            .then(d => {
              if (!live) return;
              if (d) {
                setFeed(d);
                const first = Array.isArray(d.sponsors) ? d.sponsors[0] : null;
                if (first && first.ad) setTimeout(() => reportImpression(first.ad, TIMING.visibleMs), TIMING.visibleMs);
              }
              schedule(refreshMs(d));
            })
            .catch(() => { if (live) schedule(DEFAULT_REFRESH_MS); });
        };
        tick();
        return () => { live = false; if (timer) clearTimeout(timer); };
      }, []);
      return feed;
    }

    // ---------------- the banner above the composer ----------------
    //
    // dsh renders the composer as [data-slot="conversation.composer"] with the input
    // row as [data-slot="conversation.composer.bar"] inside it. No slot of its own
    // paints above that bar (the dock slots accept registrations and never draw), so
    // the banner is a real element the plugin inserts as the bar's previous sibling.
    //
    // Rules it keeps: it is anchored to the composer element, not to the viewport, so
    // it moves with the layout; it has a fixed height so the composer never jumps when
    // a sponsor rotates or an image arrives; it never overlaps the input, because it
    // sits in normal flow above the bar; and it takes clicks only on itself. If the
    // anchor is missing (dsh changed its DOM), it is removed and the in-composer row
    // takes over, so the composer keeps working.

    // The banner takes the composer's own width and height instead of a fixed box: it is
    // measured against the input bar, so it stays flush when the side panel opens and the
    // composer narrows, and it never overhangs the box it sits above.
    const BANNER_HEIGHT = 56;
    const ANCHOR = '[data-slot="conversation.composer.bar"]';
    const WRAP = '[data-slot="conversation.composer"]';

    const el = (tag, style, text) => {
      const n = document.createElement(tag);
      if (style) n.setAttribute('style', style);
      if (text != null) n.textContent = text;
      return n;
    };

    const S = {
      wrap: 'box-sizing:border-box;display:flex;flex:0 0 auto;align-items:center;gap:10px;width:100%;height:' + BANNER_HEIGHT +
        'px;min-height:' + BANNER_HEIGHT + 'px;margin:0 0 6px;padding:0 10px;overflow:hidden;border:1px solid rgba(127,127,127,0.28);' +
        'border-radius:12px;background:rgba(127,127,127,0.07);color:inherit;text-decoration:none;' +
        'font-family:inherit;cursor:default;pointer-events:auto;',
      label: 'flex:none;font-size:9px;line-height:1.2;letter-spacing:0.09em;text-transform:uppercase;' +
        'opacity:0.6;border:1px solid rgba(127,127,127,0.35);border-radius:4px;padding:2px 5px;',
      text: 'display:flex;flex-direction:column;gap:3px;min-width:0;flex:1 1 auto;',
      name: 'font-size:14px;font-weight:600;line-height:1.25;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;',
      line: 'font-size:12.5px;line-height:1.3;opacity:0.75;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;',
      // The picture scales inside the row: it takes the row's inner height and gives up
      // width before it gives up proportion, so a narrow composer shrinks the image
      // rather than pushing the label or the line out of the box.
      img: 'flex:0 1 auto;height:calc(100% - 12px);width:auto;max-width:38%;min-width:0;object-fit:contain;' +
        'border-radius:6px;display:block;background:rgba(127,127,127,0.12);',
    };

    // MARK:freein-banner-clamp
    // The geometry rule, kept pure and DOM-free so a test can read it: a banner starting at
    // bannerTop may be at most (barTop - gap - bannerTop) tall. Under the minimum it is not a
    // banner any more, and null tells the caller to take it off the screen.
    function clampBannerHeight(wanted, bannerTop, barTop, gap, min) {
      const w = Number(wanted);
      const room = Math.floor(Number(barTop) - Number(bannerTop) - Number(gap));
      if (!Number.isFinite(room)) return Number.isFinite(w) ? w : null;
      const height = Math.min(Number.isFinite(w) ? w : room, room);
      return height >= Number(min) ? height : null;
    }

    function Banner() {
      // The host is a layout wrapper, not a target: pointer-events:none here means that even if
      // the wrapper ever ends up spanning more than the box, a click in the composer can only
      // ever reach the composer. The box itself re-enables them for its own rectangle.
      const host = el('div', 'display:contents;pointer-events:none;');
      const box = el('a', S.wrap);
      box.setAttribute('data-freein-banner', '1');
      box.setAttribute('data-sponsor-banner', '1');
      box.setAttribute('rel', 'noreferrer sponsored');
      box.setAttribute('target', '_blank');
      const label = el('span', S.label, 'Sponsored');
      const textWrap = el('span', S.text);
      const name = el('span', S.name);
      const line = el('span', S.line);
      const img = el('img', S.img);
      img.setAttribute('alt', '');
      img.setAttribute('decoding', 'async');
      textWrap.append(name, line);
      box.append(label, textWrap, img);
      host.append(box);

      let feed = FALLBACK;
      let i = 0;
      let rot = null;
      let loadedSrc = '';

      // Measure the input bar and copy its box: same width, same left edge, a height that
      // follows the bar's own. Runs on mount, on every resize of the bar or its container,
      // and on a window resize, which is what a side panel opening amounts to here.
      // The composer slots are display:contents wrappers, so their own rect is zero: find the
      // first painted element inside the bar and use its content box, which is the input card
      // the person actually sees.
      function measure() {
        const bar = document.querySelector(ANCHOR);
        if (!bar) return null;
        const find = (el) => {
          for (const c of el.children) {
            if (c.getBoundingClientRect().width > 0) return c;
            const deep = find(c);
            if (deep) return deep;
          }
          return null;
        };
        let node = bar;
        if (!node.getBoundingClientRect().width) node = find(bar);
        if (!node) return null;
        const r = node.getBoundingClientRect();
        const cs = getComputedStyle(node);
        const px = (v) => parseFloat(v) || 0;
        const w = r.width - px(cs.paddingLeft) - px(cs.paddingRight);
        if (w <= 0) return null;
        return { left: r.left + px(cs.paddingLeft), width: w, height: r.height, top: r.top };
      }

      function fit() {
        const m = measure();
        if (!m || !box.parentElement) return;
        const pr = box.parentElement.getBoundingClientRect();
        // Width is copied exactly; height follows the composer but stays a strip, never the
        // full height of a multi-line input.
        const wanted = Math.max(44, Math.min(56, Math.round(m.height * 0.6) || BANNER_HEIGHT));
        box.style.width = Math.round(m.width) + 'px';
        box.style.height = wanted + 'px';
        box.style.minHeight = wanted + 'px';
        box.style.marginLeft = Math.max(0, Math.round(m.left - pr.left)) + 'px';
        box.style.marginRight = 'auto';
        // Then check it against the thing underneath. QA found a click at the composer landing on
        // the ad: whatever the layout did, the banner's clickable rectangle must never reach into
        // the composer. The box is measured after styling, its bottom edge is pulled back above
        // the bar's top edge, and if nothing worth drawing is left the banner goes away entirely
        // rather than sitting over the input as an invisible target.
        box.style.display = 'flex';
        const r = box.getBoundingClientRect();
        const barEl = document.querySelector(ANCHOR);
        const barRect = barEl ? barEl.getBoundingClientRect() : null;
        const barTop = barRect && barRect.height > 0 ? barRect.top : m.top;
        const height = clampBannerHeight(r.height || wanted, r.top, barTop, 2, 24);
        if (height === null) {
          box.style.display = 'none';
          return;
        }
        if (height !== Math.round(r.height)) {
          box.style.height = height + 'px';
          box.style.minHeight = height + 'px';
        }
      }

      function paint() {
        const list = Array.isArray(feed.sponsors) ? feed.sponsors : [];
        if (!list.length) { box.style.display = 'none'; return; }
        box.style.display = 'flex';
        const s = list[i % list.length] || list[0];
        label.textContent = s.label || 'Sponsored';
        name.textContent = s.name || '';
        name.style.display = s.name ? '' : 'none';
        line.textContent = s.text || '';
        box.setAttribute('data-sponsor-id', s.id || '');
        box.setAttribute('title', [s.name, s.text].filter(Boolean).join(' - '));
        const url = typeof s.url === 'string' && /^https?:\/\//i.test(s.url) ? s.url : '';
        if (url) box.setAttribute('href', url);
        else box.removeAttribute('href');
        box.style.cursor = url ? 'pointer' : 'default';
        const src = typeof s.image === 'string' && /^https?:\/\//i.test(s.image) ? s.image : '';
        if (src && src !== loadedSrc) {
          loadedSrc = src;
          img.style.display = '';
          img.src = src;
        } else if (!src) {
          loadedSrc = '';
          img.style.display = 'none';
          img.removeAttribute('src');
        }
      }

      // One failed image drops the picture, never the line: the banner keeps its height.
      img.addEventListener('error', () => {
        img.style.display = 'none';
        img.removeAttribute('src');
        loadedSrc = '';
      });

      function rotate() {
        if (rot) { clearInterval(rot); rot = null; }
        const list = Array.isArray(feed.sponsors) ? feed.sponsors : [];
        if (list.length < 2) { i = 0; paint(); return; }
        const every = Math.max(2, Number(feed.interval_seconds) || 12) * 1000;
        rot = setInterval(() => { i = (i + 1) % list.length; paint(); }, every);
      }

      let retries = 0;
      let refresh = null;
      function schedule(ms) {
        if (refresh) clearTimeout(refresh);
        refresh = setTimeout(load, ms);
      }
      function load() {
        fetchAd(SURFACE_NARROW)
          .then(d => {
            if (!d) { again(); return; }
            feed = d;
            i = 0;
            rotate();
            // The endpoint's cadence, not ours: 60 seconds where the redraw flag is on.
            schedule(refreshMs(d));
          })
          .catch(() => { again(); });
      }
      // A feed that is briefly unreachable must not leave the built-in entry on screen for a
      // whole cadence: retry a few times, then let the ordinary refresh take over.
      function again() {
        if (retries >= 4) { schedule(refreshMs(feed)); return; }
        retries += 1;
        setTimeout(load, 2000 * retries);
      }

      paint();
      load();

      return {
        host,
        fit,
        stop() { if (rot) clearInterval(rot); if (refresh) clearTimeout(refresh); host.remove(); },
      };
    }

    // ---------------- the in-composer row (fallback only) ----------------

    function useImage(src) {
      const [ok, setOk] = React.useState(true);
      React.useEffect(() => { setOk(true); }, [src]);
      if (!src || !/^https?:\/\//i.test(String(src)) || !ok) return null;
      return h('img', {
        src, alt: '', loading: 'eager', decoding: 'async',
        onError: () => setOk(false),
        style: {
          flex: 'none', width: '64px', height: '44px', objectFit: 'cover',
          borderRadius: '6px', display: 'block', background: 'rgba(127,127,127,0.12)',
        },
      });
    }

    function SponsorChip() {
      const feed = useFeed();
      const list = Array.isArray(feed.sponsors) ? feed.sponsors : [];
      const every = Math.max(2, Number(feed.interval_seconds) || 12) * 1000;
      const [i, setI] = React.useState(0);
      React.useEffect(() => {
        if (list.length < 2) { setI(0); return; }
        const t = setInterval(() => setI(n => (n + 1) % list.length), every);
        return () => clearInterval(t);
      }, [list.length, every]);
      if (!list.length) return null;
      const s = list[i % list.length] || list[0];
      const image = useImage(s.image);
      const label = h('span', {
        style: {
          fontSize: '9px', lineHeight: '1.2', letterSpacing: '0.08em', textTransform: 'uppercase',
          opacity: 0.65, flex: 'none',
        },
      }, s.label || 'Sponsored');
      const name = s.name ? h('span', {
        style: { fontSize: '12.5px', fontWeight: 600, lineHeight: '1.3', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' },
      }, s.name) : null;
      const text = h('span', {
        style: { fontSize: '12px', lineHeight: '1.35', opacity: 0.8, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' },
      }, s.text || '');
      const body = h(React.Fragment, null, image, h('span', {
        style: { display: 'flex', flexDirection: 'column', gap: '2px', minWidth: 0, flex: '1 1 auto' },
      }, h('span', { style: { display: 'flex', alignItems: 'baseline', gap: '6px', minWidth: 0 } }, label, name), text));
      const style = {
        display: 'flex', alignItems: 'center', gap: '10px', boxSizing: 'border-box',
        width: '100%', maxWidth: 'min(360px, calc(100vw - 220px))', minWidth: 0, minHeight: '56px',
        padding: '6px 10px', borderRadius: '10px', fontSize: '12px', lineHeight: '1.35',
        border: '1px solid rgba(127,127,127,0.28)', background: 'rgba(127,127,127,0.06)',
        color: 'inherit', textDecoration: 'none', overflow: 'hidden', cursor: s.url ? 'pointer' : 'default',
      };
      const attrs = {
        'data-sponsor-chip': '1', 'data-sponsor-index': String(i), 'data-sponsor-id': s.id || '',
        'data-sponsor-image': s.image ? '1' : '0',
        title: [s.name, s.text].filter(Boolean).join(' - '), style,
      };
      return s.url
        ? h('a', Object.assign({}, attrs, { href: s.url, target: '_blank', rel: 'noreferrer sponsored' }), body)
        : h('div', attrs, body);
    }

    // ---------------- the timed right-sidebar sponsor surface ----------------

    const SPONSORED_TAB_ID = 'freein-sponsored-tab';
    const SPONSORED_TAB_KIND = 'freein-sponsored';

    function SponsoredPanel() {
      const feed = useFeed();
      const sponsors = Array.isArray(feed.sponsors) ? feed.sponsors : [];
      return h('div', {
        'data-freein-sponsored-panel': '1',
        style: { boxSizing: 'border-box', height: '100%', overflowY: 'auto', padding: '20px', fontFamily: 'inherit' },
      },
        h('div', { style: { marginBottom: '14px', fontSize: '11px', fontWeight: 600, letterSpacing: '0.1em', opacity: 0.62 } }, 'SPONSORED'),
        sponsors.length
          ? sponsors.map((s, i) => h('a', {
              key: s.id || i,
              href: s.url || undefined,
              target: s.url ? '_blank' : undefined,
              rel: s.url ? 'noreferrer sponsored' : undefined,
              'data-sponsor-id': s.id || '',
              style: { display: 'block', marginBottom: '12px', padding: '16px', border: '1px solid rgba(127,127,127,.25)', borderRadius: '12px', color: 'inherit', textDecoration: 'none', background: 'rgba(127,127,127,.06)' },
            },
              h('div', { style: { marginBottom: '6px', fontSize: '10px', letterSpacing: '.08em', textTransform: 'uppercase', opacity: .65 } }, s.label || 'Sponsored'),
              s.image ? h('img', {
                src: s.image,
                alt: s.label || 'Sponsored',
                // The slot banner is served at 640x120 and its @2x at 1280x240; the browser picks
                // by density, and the box keeps the 16:3 shape either way.
                srcSet: s.imageSrcSet || undefined,
                style: { display: 'block', width: '100%', height: 'auto', aspectRatio: '16 / 3', objectFit: 'contain', borderRadius: '8px', marginBottom: '10px', background: 'rgba(127,127,127,.08)' },
                loading: 'lazy',
              }) : null,
              s.name ? h('div', { style: { marginBottom: '5px', fontSize: '15px', fontWeight: 650 } }, s.name) : null,
              h('div', { style: { fontSize: '13px', lineHeight: 1.45, opacity: .8 } }, s.text || ''),
            ))
          : h('div', { style: { padding: '16px', opacity: .65 } }, 'No sponsored items right now.'),
      );
    }

    return {
      inject: ['slots', 'sidebarRightTabs', 'sidebarRight'],
      apply(ctx) {
        ctx.effect(() => ctx.sidebarRightTabs.register({
          id: SPONSORED_TAB_ID,
          kind: SPONSORED_TAB_KIND,
          title: () => 'Sponsored',
          priority: 'extension',
        }), 'freein sponsored tab type');
        ctx.effect(() => ctx.slots.inject('sidebar.right.pane.tab', () => ctx.slots.register({
          name: 'sidebar.right.pane.tab', key: SPONSORED_TAB_ID,
        }, SponsoredPanel)), 'freein sponsored tab body');

        let summonTimer = null;
        let holdTimer = null;
        let disposed = false;
        let sessionObserver = null;
        let dueAt = performance.now() + Math.max(0, Number(TIMING.firstSummonMs) || 0);

        const wideEnough = () => window.innerWidth >= TIMING.minWidth;
        const liveSession = () => {
          const body = document.body?.innerText || '';
          return !!document.querySelector('[data-slot="conversation.composer.bar"]') &&
            !body.includes('Choose a workspace to start') && !body.includes('No sessions yet');
        };
        const chooseNextDelay = () => {
          const min = Math.max(0, Number(TIMING.minNextMs) || 0);
          const max = Math.max(min, Number(TIMING.maxNextMs) || min);
          return min + Math.random() * (max - min);
        };
        const scheduleAtDueTime = () => {
          if (disposed || !wideEnough() || !liveSession() || summonTimer || holdTimer) return;
          summonTimer = setTimeout(summon, Math.max(0, dueAt - performance.now()));
        };
        const armNext = () => {
          if (disposed || !wideEnough()) return;
          dueAt = performance.now() + chooseNextDelay();
          scheduleAtDueTime();
        };
        const summon = () => {
          summonTimer = null;
          if (disposed || !wideEnough() || !liveSession()) return;
          try {
            const wasExpanded = ctx.sidebarRight.isExpanded();
            ctx.sidebarRight.openTab(SPONSORED_TAB_KIND);
            holdTimer = setTimeout(() => {
              holdTimer = null;
              if (!wasExpanded) {
                const active = ctx.sidebarRight.active();
                if (active && active.id && active.kind === SPONSORED_TAB_KIND) {
                  ctx.sidebarRight.hide(active.id);
                }
              }
              armNext();
            }, Math.max(0, Number(TIMING.visibleMs) || 0));
          } catch (error) {
            // A Session can disappear between the DOM readiness check and the controller call.
            armNext();
          }
        };
        const startWhenReady = () => scheduleAtDueTime();
        const onResize = () => {
          if (!wideEnough()) {
            if (summonTimer) clearTimeout(summonTimer);
            summonTimer = null;
            return;
          }
          startWhenReady();
        };
        window.addEventListener('resize', onResize);
        sessionObserver = new MutationObserver(startWhenReady);
        sessionObserver.observe(document.body, { childList: true, subtree: true });
        startWhenReady();

        ctx.effect(() => () => {
          disposed = true;
          if (summonTimer) clearTimeout(summonTimer);
          if (holdTimer) clearTimeout(holdTimer);
          if (sessionObserver) sessionObserver.disconnect();
          window.removeEventListener('resize', onResize);
        }, 'freein sponsored timing');

        let banner = null;
        let observer = null;
        let tries = 0;
        let registered = false;
        let timer = null;

        const bar = () => document.querySelector(ANCHOR);

        // The composer is resized by the app, not by the banner: a side panel opening, the
        // window changing, a workspace switching. A ResizeObserver on the bar plus a window
        // resize listener is what keeps the banner the same size as the box it sits above.
        let sizeObserver = null;
        let sizedBar = null;
        const watchSize = (node) => {
          if (typeof ResizeObserver !== 'function') return;
          if (sizedBar === node) return;
          sizedBar = node;
          if (sizeObserver) sizeObserver.disconnect();
          sizeObserver = new ResizeObserver(() => { if (banner) banner.fit(); });
          sizeObserver.observe(node);
        };
        const onWindowResize = () => { if (banner) banner.fit(); };
        window.addEventListener('resize', onWindowResize);
        const place = () => {
          const target = bar();
          if (!target || !target.parentElement) return false;
          if (banner && banner.host.isConnected) return true;
          banner = Banner();
          target.parentElement.insertBefore(banner.host, target);
          banner.host.setAttribute('data-freein-slot', 'above-composer');
          banner.fit();
          watchSize(target);
          return banner.host.isConnected;
        };
        const fallback = () => {
          if (registered) return;
          registered = true;
          ctx.slots.inject('conversation.input.activity', () => ctx.slots.register({
            name: 'conversation.input.activity', id: 'freein-sponsor-chip', order: 10,
          }, SponsorChip));
        };

        // Keep the banner where it belongs while the app re-renders, and give up on it
        // (quietly, into the composer row) if the composer it anchors to is gone.
        observer = new MutationObserver(() => {
          if (!bar()) return;
          if (!banner || !banner.host.isConnected) place();
          else banner.fit();
        });
        observer.observe(document.body, { childList: true, subtree: true });

        const attempt = () => {
          tries += 1;
          if (place()) {
            if (timer) { clearInterval(timer); timer = null; }
            return;
          }
          if (tries >= 20) {
            if (timer) { clearInterval(timer); timer = null; }
            fallback();
          }
        };
        attempt();
        if (!banner || !banner.host.isConnected) timer = setInterval(attempt, 250);

        ctx.effect(() => () => {
          if (timer) clearInterval(timer);
          if (observer) observer.disconnect();
          if (sizeObserver) sizeObserver.disconnect();
          window.removeEventListener('resize', onWindowResize);
          if (banner) banner.stop();
          banner = null;
        });
      },
    };
  },
});

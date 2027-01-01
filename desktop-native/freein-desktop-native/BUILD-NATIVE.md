# freein desktop, native (egui)

No webview, no Tauri, no system packages beyond a window system and a GL driver.
egui draws every pixel. The engine, tools, approvals, audit log and key store are the
same Rust code the Tauri build used.

## What has been built and run

Linux only. Debug build run under Xvfb, real API, every screen seen:

- invite: six-character invite code or a key, claimed with POST /api/app/claim
  (the same call the mobile app's InviteGate.kt makes). A wrong code shows the
  server's own sentence: "That code is not one of ours."
- chat: real turn, tool call, tool card with output
- approval: absolute path on the card before anything runs, Allow / Deny
- refusal: a path outside the folder is refused in words, no tool call, nothing written
- Recent: past chats, Open
- Settings: model, invite present, folder, writes toggle, version, change invite, new chat
- layout checked at 800x600 as well as 1000x760

Not built or run: macOS, Windows. A build is not a run.

## Facts worth keeping

- `/v1/models` is public: 200 with no Authorization header and with a made-up bearer.
  It cannot be used to check a key. A bad key shows up on the first turn.
- `/api/app/claim` with `{"code":"ZZZZZZ"}` returns 403
  `{"ok":false,"code":"unknown","error":"That code is not one of ours."}`
- Open question: whether `/v1/chat/completions` accepts a claimed invite code as the
  bearer credential. The app stores the code as the credential; untested without a
  valid code.
- Data lives at `~/.local/share/ai.freein.desktop/` (`key.json` 600, `chats.json`,
  `audit.jsonl`).

## Ad slot: built as a helper, and what was measured

Two binaries:

- `freein-desktop`: egui, no GTK, no WebKit. `readelf -d` shows no webkit and no gtk
  entry at all.
- `freein-adslot` (crate `freein-desktop-adslot`, 539,336 bytes): GTK + WebKit. Its
  NEEDED list is libwebkit2gtk-4.1.so.0, libjavascriptcoregtk-4.1.so.0, libgtk-3.so.0.

The app looks for `freein-adslot` beside its own executable and starts it only when
`ldconfig -p` lists both libwebkit2gtk-4.1.so and libgtk-3.so.0. `FREEIN_ADSLOT=1` or
`0` overrides that check for testing, and `FREEIN_ADSLOT_FILE=<html>` makes the helper
load a local page instead of the Koah one.

Contract, and how each part was checked:

- exits when the main app dies: stdin EOF ends it, and it also watches `--pid` and exits
  when that process is gone. Checked: window up, then the watched pid killed, helper
  gone within 4 seconds.
- never blocks the window or a turn: the app spawns it from the UI loop, writes geometry
  and never waits on it. Checked: a full turn ran with the helper started and dying
  underneath it.
- a crash is invisible: the app reaps the helper with try_wait, drops the slot, and the
  strip takes no space at all. Checked: with the helper present and failing to start a
  webview, the chat layout was exactly the layout with no ad, and the turn completed.
- geometry: one `x y w h` line on stdin moves and resizes it. Checked: moved from
  60,120 360x100 to 60,400 300x120 and the window followed.
- Wayland: a client cannot place its own window there, so `outer_rect` has no origin and
  no slot is started. The house line is what shows.

Not proven here: an actual rendered webview. This sandbox has the webkit2gtk-4.1
libraries but not its helper processes at the compiled-in path
(`/usr/lib/x86_64-linux-gnu/webkit2gtk-4.1/WebKitNetworkProcess`), so WebKit aborts when
it tries to spawn one. A desktop with webkit2gtk-4.1 installed has those files. Until
someone sees an ad render on such a machine, treat "the ad fills" as unproven and "the ad
never breaks the app" as proven.

Why not in-process `wry` (0.58), which does embed the OS webview with no browser stack:

- binary cost is tiny: 5,122,296 bytes with wry vs 5,107,344 without, same profile
  (release, opt-level=s, lto, strip). 14,952 bytes, because the OS webview is loaded
  at runtime.
- but the linked binary gains a hard DT_NEEDED on libgtk-3.so.0, so GTK3 becomes a
  startup requirement for everyone to serve one ad.
- and wry on Linux needs GTK initialised in the process: a probe panicked with
  "GDK has not been initialized. Call gdk::init or gtk::init first.", so embedding
  means gtk::init plus pumping the GTK main loop next to winit's, two toolkits in one
  window.

## Build

    cargo build --release          # the app
    cd freein-desktop-adslot && cargo build --release   # the helper, needs GTK and WebKit dev

Debug binary used for the screenshots: `target/debug/freein-desktop`, launched with
`FREEIN_WORKSPACE` pointing at the folder to work in. `HOME` is read from `HOME` /
`USERPROFILE` / `HOMEDRIVE`+`HOMEPATH`, so Windows works without a shell.

The webview probe (only for the size numbers above) needs the webkit dev sysroot:

    PKG_CONFIG_PATH=<sysroot pkgconfig dirs>
    RUSTFLAGS="-L <sysroot>/usr/lib/x86_64-linux-gnu -L <sysroot>/lib/x86_64-linux-gnu"

# freein desktop

A local AI agent for the desktop, in the same design language as the Android
app. It is not a chat window and not a wrapper around the website: it reads and
writes files in a folder the person chooses, and runs commands there, asking
first before anything changes.

All of the logic is Rust: the workspace, the four tools, the path policy, the
approval gate, the call to freein and the tool loop. The window is hand-written
HTML, CSS and JS with no framework and no npm: it draws state pushed from Rust,
sends back intents over one narrow command surface, and is given no network of
its own (the CSP allows `connect-src 'none'`), so the front end cannot reach the
model or the disk even if something in it went wrong.

## Screens

Five, all drawn in the Android app's own design values:

- Invite: first run with no key. Paste a key, it is checked against /v1/models
  before it is stored, then the app opens on Home. "Get a key" opens the site.
- Home: the wordmark, "Hi", "What can I help with?" and two suggestions.
- Chat: the transcript, a card per tool call, the answer, the sponsored line.
- Recent: saved chats, newest first, with Open. Chats are written when a turn
  ends, capped at 30, and Open restores the conversation and continues it.
- Settings: model, whether a key was found, the folder, the per-folder write
  allowance, whether the ad SDK loaded, the version, and Start a new chat.

## The key

Read in this order: key.json in the app's own data directory (mode 600, written
by the Invite screen after the endpoint accepts it), then FREEIN_TOKEN, then the
installer's ~/.config/freein/session.json. The app never shows a key back.

## Tools and approvals

    list_dir(path)                 no prompt; shown as a card
    read_file(path)                no prompt; shown as a card
    write_file(path, content)      asks every time, exact path and byte count in the card
    run_shell(command)             asks every time, exact command in the card

Every path resolves inside the chosen folder; a path that escapes it, by `..` or
by symlink, is refused before anything runs. Deny is the default: a card that is
dismissed or a window that closes while a card is waiting counts as a refusal.
One setting per folder, "allow writes in this folder", skips the prompt for
write_file only; run_shell always asks, and while the setting is on a badge sits
in the header so a person is never surprised by a write that did not ask.

Every tool call that ran, and every one refused, is appended to
`audit.jsonl` in the app's own data directory with the time, the tool, the exact
path or command and whether it was approved.

## Ads

The chat view is a webview, so Koah's JavaScript SDK runs in it. `KOAH` at the
top of `web/app.js` holds the script tag and the slot name; `requestKoahAd` runs
once per answer with the confirmed field names (`target` is the answer's own
element, and `external_conversation_id` lives inside `context`, which the SDK
forwards verbatim - a misspelled key there is ignored server-side with no
error). The element exists from the moment the answer starts and is
`display:none` until a fill: a no-fill removes it, so nothing is reserved. A
fill removes the house sponsor line for that answer, so the two never stack, and
a result that arrives after the answer has left the transcript is dropped.

The CSP is widened for exactly this and nothing else: `script-src` and
`connect-src` add only `https://app.koah.ai`, `img-src` allows `https:` because
the creative comes from whichever advertiser won, and `style-src` adds
`'unsafe-inline'` because the SDK injects style nodes. Tools, approvals and the
API call stay in Rust and are not reachable from the webview.

## Tool-call protocol

OpenAI-style `tools` on `/v1/chat/completions`. freein passes them through: a
real request returned `finish_reason: "tool_calls"` with a proper `tool_calls`
array, so there is no text protocol and no parser. The loop caps at 8 rounds.

It lives in the client repo, next to the installer, because it is code that runs
on a user's machine:

    desktop/                    this directory
    .github/workflows/desktop.yml   builds it on Linux, macOS and Windows

## What the shell adds over a browser tab

- its own window and taskbar icon, no browser chrome, no tab cleanup killing a long answer
- its own webview storage, so the invite code a person types stays in the app
- a menu that jumps to Console, Playground, Docs, Get a key, Sponsors
- links off the site open in the person's real browser instead of taking over the app

It is only as good as the site: nothing works offline, and it cannot do anything
the website cannot do. The pages, including every string in them, belong to the
site; the shell does not fork any of that copy.

## Theme, and how it cannot drift

`theme/tokens.json` is the Android app's own design values, pulled from
`ui/shell/Design.kt` and `ui/Theme.kt`. `scripts/sync-theme.py` regenerates
`web/tokens.css` from it, and a CI job runs the script with `--check` and fails
when the committed CSS differs. A token changed on Android turns the desktop job
red until the desktop matches. The Mali and wordmark fonts are copied from the
Android repo's `res/font`, not re-downloaded or eyeballed.

Mirror `D` (dark only), not `Theme.kt`: the theme file carries a light palette no
Android screen uses, so the desktop app has no light mode either. There is no
accent colour: a state is a word plus a filled or empty mark.

## Build on a normal Linux box

    sudo apt install libwebkit2gtk-4.1-dev libgtk-3-dev librsvg2-dev build-essential
    curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh
    cd src-tauri
    cargo build --release
    ./target/release/freein-desktop

Node and the Tauri CLI are not needed: the window is created in Rust
(`src-tauri/src/main.rs`), so plain `cargo build` produces the binary.

Build outside a mounted or network-backed directory if you can. On the agent
sandbox, a build inside the mounted workspace crawled; the same build in /tmp
finished in minutes.

## Headless runs

`FREEIN_WORKSPACE=/path/to/folder` preloads the workspace at startup, which is
what a scripted run needs so it does not have to drive a GTK folder dialog. The
picker in the header still changes it. `FREEIN_TOKEN` overrides the key.

## Start page

Defaults to `https://freein-ai.pages.dev/app` (the invite console). Override with
the `FREEIN_URL` environment variable, for example
`FREEIN_URL=https://freein-ai.pages.dev/play`.

## Platform-specific code, and what is still unproven

Two places were Linux-only until they were fixed, and both would have failed at
runtime on the other platforms while still compiling:

- Opening a URL in the person's browser: `xdg-open` on Linux, `open` on macOS,
  `cmd /C start` on Windows (`open_external` in main.rs).
- Running a command: `sh -c` everywhere except Windows, which has no `sh` and
  uses `cmd /C` (tools.rs).

Neither the macOS nor the Windows build has been compiled or launched here. A
cross-check from this machine is not possible either: the Windows target needs
the MSVC toolchain (`ring`'s build script wants `lib.exe`), and macOS needs the
Apple SDKs. GitHub's runners are the first place either will be known.

## macOS and Windows

The same source targets both. What has actually happened, so far:

- Linux: built and launched by a person, and it held a conversation.
- macOS: never built, never launched.
- Windows: never built, never launched.

The workflow at `.github/workflows/desktop.yml` builds all three and uploads the
binary as an artifact, but it has not been run yet either. A green run would
still only prove that a machine compiled it, not that the window opens.

What each platform needs:

- macOS: Xcode command line tools. `macos-latest` is Apple silicon, so the
  artifact is arm64; Intel Macs need a second job with an explicit target.
  **Without signing and notarising, a macOS user who downloads the app gets a
  Gatekeeper warning and has to right-click the app and choose Open the first
  time.** That is the step to add before this is handed to anyone.
- Windows: MSVC build tools at build time, WebView2 at run time (present on
  Windows 10 and 11). Without code signing, SmartScreen warns about an unknown
  publisher.

## Layout

    src-tauri/src/main.rs      the whole app: window, menu, external links
    src-tauri/tauri.conf.json  product name, identifier, no bundling yet
    src-tauri/capabilities/    default window capability (core only)
    src-tauri/icons/icon.png   placeholder mark, replace with the real one
    web/index.html             only used as the build's local fallback page
    BUILD-SANDBOX.md           how it was built in the agent sandbox, not part of the product

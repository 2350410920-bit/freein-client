# freein desktop, native build, 0.2.0 (Linux x86_64)

The app is a native window drawn by egui. No Electron, no WebView, no bundled browser.
The agent runs on your machine: it reads and writes files in the folder you choose, and
runs commands, and every write and every command asks you first.

## Install

    tar xzf freein-desktop-native-0.2.0-linux-x86_64.tar.gz
    cd freein-desktop-native-0.2.0-linux-x86_64
    ./install-native.sh

Installs `freein-desktop` (and `freein-adslot` if present) into `~/.local/bin`. No root,
no system packages. `--prefix /usr/local` installs system-wide if you want that.

What you need: a window system (X11 or Wayland) and a working GL driver. Nothing else.

## The ad slot

`freein-adslot` is a separate, optional program. The app starts it only when
`webkit2gtk-4.1` and `gtk3` are installed, and only on X11. It is what draws the Koah
slot.

- Without those libraries the app is unchanged and the sponsor line under the answer is
  what shows.
- If the helper crashes, the slot disappears and nothing else changes.
- On Wayland the slot never appears. This is not a bug and not a choice: a Wayland client
  cannot ask for a position on screen, and the window system gives the app no way to learn
  its own position. Every Wayland compositor is like this. XWayland counts as X11 and
  works.

## What has been proven, and what has not

Proven on Linux, run, with screenshots:

- invite code or key, claimed and stored; a wrong code is refused with the server's own
  sentence
- a real turn against the API, tool calls, the tool card with its output
- an approval card showing the full path before anything runs, Allow and Deny, and the
  file written only after Allow
- a path outside the folder refused in words, with no workaround and nothing written
- Recent and Settings, chat history kept across restarts, layout checked at 800x600
- the app has no GTK and no WebKit in its dynamic dependencies at all

Not proven, stated plainly:

- **the ad never fills in the sandbox this was built in.** The libraries are there but
  WebKit's helper processes are not installed, so WebKit aborts before drawing. The
  helper's window, its positioning, its exit when the app dies and the app's survival
  when it crashes were all seen; an actual Koah ad rendering was not.
- **macOS and Windows have never been run.** The code is written for all three and the
  Tauri build did run on all three in CI, but this native build has only ever been built
  and run on Linux. A build is not a run.

## Where your data lives

`~/.local/share/ai.freein.desktop`: `key.json` (mode 600, your token), `chats.json`,
`audit.jsonl` (every tool call, whether it was allowed, and in which folder).

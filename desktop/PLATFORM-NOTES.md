# What a macOS or Windows user will hit that Linux never shows

Written before either platform has been built. Everything here is either a fact
about the platform or a place in our own code that assumes Linux, marked so the
first build can confirm or knock it down. Nothing here is a claim that it works.

## Already fixed, because reading the source found them

- **Opening a URL.** `xdg-open` everywhere would have done nothing on macOS and
  Windows, so the website, Docs and Get-a-key actions would have been dead. Now
  `open` on macOS, `cmd /C start` on Windows, `xdg-open` on Linux.
- **Running a command.** `sh -c` everywhere; Windows has no `sh`, so the shell
  tool would have failed on every call. Now `cmd /C` on Windows.
- **Finding the key the installer minted.** We looked the session file up under
  `HOME`, which is usually unset on Windows. The app would have opened on the
  invite screen on a machine that already had a key. Now `HOME` then
  `USERPROFILE` then `HOMEDRIVE`+`HOMEPATH`.

## Where the app keeps its files

The data directory is per platform, and every support answer has to use the
right one:

- Linux: `~/.local/share/ai.freein.desktop/`
- macOS: `~/Library/Application Support/ai.freein.desktop/`
- Windows: `%APPDATA%\ai.freein.desktop\`

Inside it: `key.json`, `chats.json`, `audit.jsonl`, plus the webview's own
storage. On macOS that directory is included in Time Machine; on Windows it
roams if the profile roams, which means a key could follow a person between
machines. Worth a decision rather than a discovery.

## The key file

`key.json` is written with mode 600, but that call is `#[cfg(unix)]`: on Windows
there is no mode and the file inherits the ACL of `%APPDATA%`, which is normally
per-user. That is probably fine and it is unverified. If the app is ever
installed for all users, this is the file to check.

The installer's own session file is `~/.config/freein/session.json` from the
client's point of view, which on Windows is `%USERPROFILE%\.config\freein\`.
Our fallback now looks there correctly, but the client writing it and us reading
it have never met on Windows.

## The folder picker

- macOS: `NSOpenPanel`. Unsandboxed, so the path it returns is usable directly.
  If the app is ever shipped through the Mac App Store with the sandbox on, every
  chosen folder needs a security-scoped bookmark and
  `startAccessingSecurityScopedResource`, or reads fail with permission errors
  that look like our path policy refusing them.
- Windows: `IFileOpenDialog`. Two things to check: a folder on a network share
  comes back as a UNC path, and paths over 260 characters need the `\\?\`
  prefix. `canonicalize` returns that prefix for existing paths and our policy
  keeps it, so writes should work, but this is exactly the kind of thing that
  only a real run answers.
- macOS `/tmp` is a symlink to `/private/tmp`, so a folder picked as `/tmp/x`
  canonicalizes to `/private/tmp/x`. Both sides of our containment check are
  canonicalized, so it holds, but any error message will show the long form.

## The shell tool

`cmd /C` and `sh -c` are different worlds, and the model is not told which one it
is in. Today there is no system message at all: the conversation starts with the
person's prompt. On Windows a model will happily try `ls -la` or `grep` and get
"not recognized". **This is the biggest known gap for Windows** and the fix is a
system message stating the platform, the workspace root, and the four tools,
before any user turn. Recommended before Windows users touch it, not after.

Also: PowerShell 5.1 and 7 differ, `cmd` is what we call, and any command that
needs a different shell will behave differently than the model expects.

## A tool the model asks for that does not exist on this platform

Two different cases, and the code answers them differently:

- **A tool name we never offered.** The model can only call the four functions
  in the schema, but a malformed or hallucinated call is possible. The card is
  drawn with the name as it came in, `needs_approval` returns false because the
  name is not one of ours, so nothing asks, and `execute` returns
  `no tool named <name>`. That string goes back to the model as the tool result
  and the turn continues, so the model sees its own mistake and can correct it.
  It is also written to `audit.jsonl` like any other call.
- **A real tool that cannot work here.** `run_shell` on Windows is the live
  example: the tool runs, `cmd` prints `'ls' is not recognized...` to stderr,
  and we return the stderr plus `[exit 1]` to the model. Same for a missing
  binary on any platform, or a permission error from `write_file`. Nothing
  throws; the model gets the platform's own words back and usually adapts.

What neither case does is tell the person anything. The card shows the failure
inside the transcript and the turn moves on. On the first Windows run that is
worth watching: if the model keeps retrying Unix commands, the fix is the system
message, not the tool layer.

Unverified by a real model call: the first case needs a hallucinated tool name,
which I cannot force on demand. The code path is what is described above, read
from `tools.rs` and `agent.rs`, not observed.

## Text and line endings

`write_file` writes exactly the bytes the model produced. On Windows a `.bat` or
`.cmd` needs CRLF, and the model will produce LF. Text files are fine; scripts
are not. Worth a note in the system message too.

## The webview

- macOS: WKWebView, Safari's engine. Windows: WebView2, Edge's engine. Both
  enforce CSP, so the policy we set is enforced on both, but `'self'` resolves
  to a different origin: `tauri://localhost` on macOS and Linux,
  `https://tauri.localhost` on Windows. Everything else in our policy is an
  absolute origin, so it is unaffected.
- Storage: WebKit on macOS and WebView2 on Windows both keep localStorage and
  cookies per app, so the Koah state and our own UI state persist. Third-party
  cookies are blocked by default on both (ITP on Safari, Edge's default), which
  is why their header-based state matters; that is their design, not ours.
- Fonts are bundled TTFs, so no system font is required, but text will not
  render pixel-identical to the Android app or to Linux. Expect small metric
  differences, not layout breaks.
- `img-src https:` in our CSP is enforced by both engines. Nothing else in the
  page loads a remote image.

## Window, menu, chrome

- Accelerators: `CmdOrCtrl` maps to Cmd on macOS and Ctrl on Windows, as
  intended.
- macOS draws traffic lights in the title bar and our header sits below them;
  there is no custom title bar and no drag region, so the window is moved by the
  system title bar only. Same on Windows with caption buttons.
- The macOS app menu should be the first menu and carry About/Hide/Quit; ours
  has Quit and a name, which is the minimum, not the convention.

## Signing, and what an unsigned build looks like

- macOS: without signing and notarising, Gatekeeper refuses the first launch and
  the person has to right-click the app and choose Open. A notarised build also
  needs the hardened runtime, which forbids some JIT and unsigned libraries;
  check that our webview and the ad SDK still work under it.
- Windows: an unsigned exe gets SmartScreen's "unknown publisher". Beyond the
  warning, an unsigned binary that runs shell commands is exactly what endpoint
  security flags, so quarantine on a corporate machine is a real possibility and
  not a bug in our code.

## What a green CI run will not prove

It proves the code compiles for that target. It does not prove the window opens,
the picker returns a usable path, the webview loads our assets, the CSP behaves,
the shell tool runs a command, the key is found, or the ad SDK loads. Those are
the checklist for the first real launch:

1. App opens and draws Home.
2. Folder picked with the native dialog, chip shows it.
3. `list_dir` and `read_file` on that folder.
4. A write that asks, allowed, file appears on disk.
5. A command that asks: allowed once, refused once, both in `audit.jsonl`.
6. Key found on a machine where the installer ran, invite screen on one where it
   did not.
7. Recent lists the chats after a restart.
8. Settings shows the ad SDK row: loaded or blocked.
9. Close and reopen: window state, chats and key all still there.

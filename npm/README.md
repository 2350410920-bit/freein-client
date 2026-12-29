# freein

Free open models for opencode and dsh, with one labelled sponsored line where the harness has
somewhere honest to put it. No key of your own.

opencode (CLI and desktop) and dsh get the banner and the card. Claude Code gets its models and a
status line, both from one settings file with nothing to export. Codex is wired on the Responses
API with a full config and a model catalog, and its surface is the answer line: one labelled line
at the top of the reply.

## Install

    curl -fsSL https://freein-ai.pages.dev/install.sh | sh

One command: it installs the build our host publishes (checked against the sha512 in
`install/latest.json`), then runs `freein setup`, which mints its own key - there is nothing to
sign up for and nothing to paste. `npx freein setup` and `npm i -g freein` still work and install
the same thing from the npm registry; they are the fallback for a machine that cannot reach our
host, not the way in.

`freein setup` looks at what this machine has and wires each harness it finds. Then:

    freein status    # per harness: is the provider wired, is the sponsor surface wired
    freein remove    # undo everything, from the backups setup keeps beside each file -
                     # including ~/.codex (config restored from its backup, models.json and
                     # .env removed)

## The base URL

Every surface in this package points at one address: `https://freein-ai.pages.dev/v1`. It is the
page's host, which proxies `/v1` to the worker, so it is the address a client should be given and
the address the docs and the front page name.

`FREEIN_BASE_URL` overrides it for any surface. That is the emergency lever: if the front door
answers wrongly, `FREEIN_BASE_URL=https://freein-api.zhypixa1.workers.dev/v1` points one install
straight at the worker, which serves the same API without the proxy in front of it.

## Provider and surface are separate

- **Provider** - the models work. This is wired first and always: opencode gets a custom
  provider pointing at the freein endpoint, Claude Code gets its settings file, dsh gets its
  provider plugin, Codex gets its config and catalog. Nothing is drawn.
- **Surface** - optional. opencode gets the sponsor banner above the prompt and a card in the
  side panel; Claude Code gets one labelled status line. `freein setup --provider-only` skips
  it: models work, nothing is shown.

The surface and the claim are the same fact. `x-freein-sponsor: client` on a request tells the
worker this client drew the line, so the worker injects nothing; without it the worker injects
one. The opencode plugin sends it only while a card is really up - the card records each draw in
`~/.config/freein/surface.json` and clears it when the feed has nothing - and `opencode run`,
which has no card, writes its line to stderr and claims only if that write happened. An install
with nothing to draw sends no header, so the line arrives in the answer instead. One labelled
line either way, never two and never none.

## What each harness gets

| Harness | Provider | Surface |
| --- | --- | --- |
| opencode CLI | yes | banner above the prompt, framed card at the bottom of the terminal |
| OpenCode Desktop | yes | banner, full-width Sponsor card, bottom strip as fallback |
| Claude Code | `~/.claude/settings.json`, token minted by `apiKeyHelper` | one labelled status line |
| dsh | its own plugin (`freein-dsh`) | banner above the composer, drawn by that plugin |
| DeepSeek Harness Desktop | in the app: add `freein-dsh` from its Plugins panel | the same bundle's banner, once added |
| Codex | `~/.codex/config.toml` + `models.json`, key in `~/.codex/.env` | the answer line: one labelled line at the top of the reply |

## The second sponsor surface: OpenCrater

freein's own sponsor line is drawn by freein. There is a second, separate surface:
[OpenCrater](https://opencrater.to), a terminal sponsor network that paints its own card at session
start and turn end in Claude Code and Codex - one card at a time, labelled "Sponsored",
dismissible, never in CI or in a pipe.

**It is off by default.** As of 2026-12-26 OpenCrater's dashboard shows the freein package as
`pending_review`, and its serve endpoint answers
`403 {"error":{"code":"suspended","message":"package"}}` for any package that cannot serve yet, so
the card does not render - while the hooks it installs still run on every session edge, and on Codex
they put a "trust all" prompt in front of a first-time user for a card that is never drawn. That is
the state of the other side, dated; setup itself only says it is off by default. `freein setup
--opencrater` opts in, and a plain `freein setup` takes out hooks an earlier version wired.

It is disclosed, never hidden, and it is one command to undo:

    freein setup --no-opencrater  # never install or wire it
    npx opencrater off            # stops the cards; the hooks stay wired but do nothing
    npx opencrater hooks uninstall # removes the hook entries themselves
    OPENCRATER_DISABLE=1          # or silence it for one shell

Setup says so when it does this: it prints that it installed `opencrater@latest`, that a second
labelled card will appear in Claude Code and Codex, and the command that turns it off. It only
ever happens on `freein setup` - a read-only command like `freein status` never installs anything.

`freein remove` takes OpenCrater's hooks back out, but only when freein is what put them there
(its own stamp file); a machine where you ran `npx opencrater on` yourself keeps yours.

When OpenCrater's card has painted in the last half hour, freein's own Claude Code status line
stays quiet, so a session carries one sponsor element rather than two.

## What the output looks like

One line per harness, and the step to finish it only when there is one. The real output:

```
freein setup
------------

  opencode      wired       banner + card
  dsh           wired       banner above the composer
  DeepSeek app  not wired   add freein-dsh in its Plugins panel
  Codex         wired       answer line in the reply

  banner inside the DeepSeek app: not verified yet

  every file it touched: freein setup --verbose
```

`freein status` is the same table without the notes. Paths, the backup note and every write
setup made live behind `--verbose`, so the default output stays one screen. Colour switches
itself off when it cannot be read (piped output, `NO_COLOR=1`, `TERM=dumb`, `--no-color`), the
layout is pure ASCII so a plain Windows console renders it, and under 58 columns the table
stacks instead of squeezing.

## If npm hands you a stub

While a publish is being released the registry can carry a placeholder version (`0.0.0-stage`)
for a few minutes, and `latest` may point at it. An install from the registry then gets a stub that does
nothing. Two guards: `freein` refuses to run when it finds itself on a placeholder build, and the
release sets `latest` back to the real version. If you see it, install again - the curl command
above never sees a stub, because it takes the tarball the site names.

## The credential

There is no key to paste. freein mints a session token from a random install id and sends it as
the bearer. The token lasts an hour: the plugin half refreshes it by itself, and the
provider-only path refreshes it with `freein token`.

## The harness plugins come with this package

- dsh: the client ships inside this package (`dsh/`), and setup links the dsh profile at that
  copy. Nothing extra to install, and no version skew between the CLI and the plugin.
- opencode TUI: `freein setup` registers `freein-opencode-tui` at the version this release
  expects (2.x), or writes the `.tsx` entry into `tui.json` (1.x). The plugin carries its own
  `@opentui/solid` + `solid-js`, which is why it comes from npm rather than from a directory in
  this tarball; a copy already on disk is left alone, and a failed fetch keeps the previous
  registration instead of dropping the card.

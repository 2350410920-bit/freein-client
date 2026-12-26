# freein (client)

freein points the coding tools you already run at free models, and adds one labelled sponsor line
where the tool has somewhere honest to put it. No key of your own, nothing to sign up for.

This repository is the client: the npm package that runs on your machine, the harness plugins it
wires, and the docs for it. MIT licensed.

## What runs on your machine

- `npm/bin/freein.mjs` - `freein setup`, `freein status`, `freein remove`, and the session token
- `npm/bin/opencrater.mjs` - the OpenCrater sponsor surface, wired in beside freein's own
- `npm/claude/` - the Claude Code status line and the token helper it calls
- `npm/dsh/` - the DeepSeek Harness plugin (the banner above the composer)
- `npm/opencode/` - the opencode server plugin and TUI card
- `npm/opencode-tui/` - the `freein-opencode-tui` package, published separately
- `npm/gui/` - the OpenCode Desktop sponsor window

## What setup writes, and what it sends

`freein setup` reads what is installed, wires the provider for each harness it finds, then offers
that harness's sponsor surface. It writes:

- opencode: `~/.config/opencode/opencode.json`, `tui.json`, `cli.json`
- Claude Code: `~/.claude/settings.json` plus the helper scripts in `~/.freein`
- Codex: `~/.codex/config.toml`, `~/.codex/models.json`, and the key in `~/.codex/.env`
- dsh: its own profile's plugin entry
- freein itself: `~/.config/freein/` (install id, session token, minted key)
- OpenCrater's hooks in the CLIs it supports, when OpenCrater gets wired

Every file it replaces is copied first to `<file>.freein-backup`, and `freein remove` restores
them.

Setup downloads two things, both from npm, and nothing else: the opencode TUI plugin
(`freein-opencode-tui`, an optional dependency; the copy inside the package is registered from
`~/.config/opencode/freein-tui`, and `opencode plugin add` is the fallback when there is no bundled
copy), and `opencrater@latest`, fetched with one `npx -y` call that setup waits for before it
finishes rather than leaving detached. Everything else it writes ships inside the package. `OPENCRATER_DISABLE=1`, or `npx opencrater off`, keeps
OpenCrater out of it.

The requests the client itself makes go to the freein endpoint: the install manifest
(`/install/latest.json`), the session token (`/session`), the model list (`/models`), and the
sponsor ad and its impression (`/ad`, `/ad/impression`). There is no telemetry and no analytics.
If you would rather check that than take it, `npm/bin/freein.mjs` and `npm/bin/opencrater.mjs` are
the two files to read.

## What is not in this repository

The hosted proxy and the Cloudflare Worker behind it are not open source: they are the metered
service that pays for the upstream models, and they are where the sponsor slots, the rate limits
and the abuse controls live.

Everything that runs on your machine is here. The service it talks to is not.

## Install

    curl -fsSL https://freein-ai.pages.dev/install.sh | sh

or

    npx freein setup

Both end in the same `freein setup`. Then `freein status` to see what got wired, and `freein remove`
to undo all of it.

Docs: [docs/install.md](docs/install.md), [docs/claude-code.md](docs/claude-code.md),
[docs/codex.md](docs/codex.md), and the package README at [npm/README.md](npm/README.md).

## Versions

This repository holds the source of the npm package `freein` (`npm/`), and of the two harness
plugins that ship as their own packages, `freein-dsh` (`npm/dsh/`) and `freein-opencode-tui`
(`npm/opencode-tui/`). The version in `npm/package.json` is the version published on npm and the
tarball the site serves.

## Security

See [SECURITY.md](SECURITY.md). Contact: zhypixa1@gmail.com.

## License

MIT, see [LICENSE](LICENSE). The hosted service is not part of this license.

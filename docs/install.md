# Installing freein

Two commands, one machine. Both end in the same `freein setup`, which is the only thing that
writes anything:

```
curl -fsSL https://freein-ai.pages.dev/install.sh | sh
npx freein setup
```

The curl route checks that node is 18 or newer, checks npm, then installs the build our own host
publishes - it reads `install/latest.json`, checks the sha512 of the tarball named there, and
installs that tarball. That tarball is the published package with `optionalDependencies` removed,
so the one-liner never reaches the registry for the TUI package; it is the same version and the
same files, but a different artifact with its own sha512, and the number in `latest.json` is the
one that matters for this route. A registry install gets `dist.integrity` from npm instead. No version is resolved and the npm registry is not asked anything. That is
deliberate: pnpm 12 refuses any version published in the last 24 hours and quietly installs an
older one, so anything that resolves a version can hand back yesterday's build. If our host cannot
be reached the script falls back to `npm install -g freein` from the registry, so a filtered
network still gets installed, possibly a version behind. It never uses sudo and it never writes outside the npm global prefix and
`~/.freein` (plus each harness's own config, which setup backs up first). The npx route skips the
global install and runs setup straight from the fetched package.

The first opencode run takes about a minute to its first token on a cold machine - nearly all of
it opencode's own start-up, not this install. It is working; wait it out rather than reinstalling.

Then it runs `freein setup`, which mints its own key from our endpoint - no trip to the site, no
copying a key - and writes it where each harness expects it. Setup reuses a key it already minted
and never overwrites one someone pasted in themselves. If minting fails (offline, rate limited) it
says so in one line and names the site's key page as the only thing left to do.

Either way the same setup runs, so either way the same harnesses get wired: Codex (its
`config.toml`, the top-level `model_catalog_json` key and the catalog file), Claude Code (its
`settings.json` plus the helper scripts in `~/.freein`), opencode (CLI or desktop, depending on
which one is installed), dsh, and Claude Desktop's paste-in values. Nothing is wired by one route
and missed by the other, because neither route knows how to wire anything itself.

## The one difference worth knowing

The curl route installs whatever npm's `latest` is at that moment. npm publishes take a few
minutes to become visible, so for those few minutes after a release the curl route installs the
previous version, and a fix that was published a minute ago is not there yet. The npx route has
the same property - it fetches `latest` too - but it is the one to reach for when someone wants
the newest version without a global install to clean up.

If a fresh install looks like it is missing something that was just released, check the version
first (`freein status` prints it) and run the command again once the publish has settled. It is
not a broken install.

## Knowing whether there is a newer build

A URL install has no self-update, so `freein status` carries it: the version on this machine, and
either "newest published build" or the newer version with the one command that installs it. It
ends with a readiness line - ready, or not ready and the single next command - so a machine that
installed but cannot answer never looks finished.

## Installing dsh itself

freein wires dsh only if dsh is already on the machine. Two things about dsh's own packaging are
worth knowing, because they look like our failure and are not:

Its npm `latest` tag points at a prerelease (`0.3.0-rc.4` at the time of writing), and its
`engines` field asks for node 24 or newer. A bare `npx @deepseek-ai/dsh web` therefore fails with
`ETARGET` on npm versions that will not install a prerelease from a tag, and warns about the engine
on older node. Name the version and you get past it:

```
npm i -g @deepseek-ai/dsh@0.3.0-rc.4
dsh web
```

Once dsh is on PATH, `freein setup` wires the plugin from our hosted tarball - no registry version
resolution, so pnpm's 24-hour rule never applies - and `freein status` shows the dsh row as wired.

## The second sponsor surface, and why it is off

There is a second, separate surface: [OpenCrater](https://opencrater.to), a terminal sponsor
network whose card is painted at session start and turn end in Claude Code and Codex. It is off by
default, and setup says so:

```
opencrater: not wired (off by default)
turn it on with: freein setup --opencrater
```

Why it is off, as of 2026-12-26: OpenCrater's dashboard shows the freein package as
`pending_review`, and its serve endpoint answers
`403 {"error":{"code":"suspended","message":"package"}}` for any package that cannot serve yet, so
the card does not render. The hooks it installs still run on every session edge, and on Codex they
put a "trust all" prompt in front of a first-time user for a card that is never drawn. That is a
dated observation about someone else's service, not something setup prints: the line above says only
that the surface is off by default. A plain `freein setup` also takes out hooks an earlier version
wired.

`freein setup --opencrater` opts in. The ways back out: `--no-opencrater` (skips it and removes
freein's hooks), `npx opencrater off` (stops the cards, leaves the hooks), and
`npx opencrater hooks uninstall` (removes the hooks). Nothing else installs it: a read-only command
such as `freein status` never downloads anything, and `freein remove` takes freein's hooks out again
when freein was what wired them.

## What remove leaves

`freein remove` takes out what setup wrote, per harness, and restores every file it replaced from
its backup. One file stays behind: `~/.config/freein/install`, 32 hex characters at mode 600.

It is the machine's install id, and it is there on purpose. freein sends it when it mints a session,
so the endpoint counts one machine rather than a new one on every install, and a reinstall keeps the
same identity instead of looking like a stranger. It is not a credential: it authenticates nothing,
it is not tied to a person, and deleting it only makes the next install look like a different
machine.

Directories that setup created and remove emptied - `~/.claude`, `~/.codex`, `~/.config` - are left
in place, because the harnesses themselves use them.

## The key page, opened once

On a machine with no key yet, `freein` opens https://freein-ai.pages.dev/#key in your own
default browser the first time it runs, so the key is one click from a real page instead of a
URL in a terminal. It happens once per machine (a marker in `~/.config/freein/`), only when the
terminal is interactive, and never in CI, with `--json`, or when stdout is piped. Turn it off
with `--no-open` or `FREEIN_NO_OPEN=1`. The key is free either way: nothing is gated on opening
the page, and a machine with no browser gets the URL printed instead.

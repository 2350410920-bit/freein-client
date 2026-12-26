# Claude Code - wired, verified on 2.1.358 (checked 2026-12-26)

`freein setup` writes one file, `~/.claude/settings.json`, and nothing has to be exported before
launching `claude`. Verified with a clean HOME: no `ANTHROPIC_*` variable in the environment, a
real text turn, and the sponsored status line drawn in a live TUI session.

## What setup writes

`~/.claude/settings.json` (merged, the previous file backed up as today):

```json
{
  "env": {
    "ANTHROPIC_BASE_URL": "https://freein-ai.pages.dev",
    "ANTHROPIC_MODEL": "claude-sonnet-5",
    "ANTHROPIC_SMALL_FAST_MODEL": "claude-sonnet-5",
    "ANTHROPIC_DEFAULT_HAIKU_MODEL": "claude-sonnet-5",
    "CLAUDE_CODE_MAX_CONTEXT_TOKENS": "380000",
    "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC": "1",
    "FREEIN_BASE_URL": "https://freein-ai.pages.dev"
  },
  "model": "claude-sonnet-5",
  "apiKeyHelper": "node /home/you/.freein/claude-token.mjs",
  "statusLine": { "type": "command", "command": "bash \"/home/you/.freein/statusline.sh\"", "padding": 0 }
}
```

- The base URL carries **no** `/v1`: Claude Code appends `/v1/messages` itself.
- The model id is an Anthropic one on purpose: Claude Code prints `[claude-code:unrecognized_model]`
  above the answer for an id it does not know, and the endpoint serves `claude-*` on freein's own
  model, so the id costs nothing and the warning goes away.
- The paths here are absolute because that is what setup writes. `~` inside the quotes of a JSON
  string is not expanded by the shell, so a copy of this block with `~/` would point nowhere.
- No token in the file. `apiKeyHelper` runs `~/.freein/claude-token.mjs`, which prints a session
  token and nothing else.
- Both helpers are copied into `~/.freein/`, not run out of `node_modules`, so an npm update or a
  clean cannot break a running session.

## The credential

`~/.freein/claude-token.mjs`:

1. reads the install id from `~/.freein/install` (16 random bytes, mode 600, created on first use);
2. POSTs `{install, ttl: 2592000}` to `https://freein-ai.pages.dev/v1/session`;
3. caches the token at `~/.cache/freein/claude-token.json` (mode 600) and reuses it while it has a
   day or more left;
4. prints the token on stdout, one line, nothing else.

The status line script fills its own ad cache in the background and prints nothing on a cold cache,
so the terminal never waits on the network.

## Context number: 380,000

freein's ceiling is 2,000,000 prompt **characters**, not tokens: the gateway answers 413 above it,
900,000 characters of prose was accepted as 174,189 tokens, and a probe at 1,985,600 characters
(423,063 tokens) still succeeded. Prose runs about 5.2 characters per token, so the budget is
reached near 387k tokens; code and JSON are denser and reach it in fewer tokens. Claude Code assumes
1M tokens for a model id it does not know and warns, and a session that never compacts dies on a
413, so setup pins `CLAUDE_CODE_MAX_CONTEXT_TOKENS=380000`. Codex is configured with the same
number.

## The surface

`cc.statusline`: one labelled line in Claude Code's status line, under the composer. It appears
once the session has finished a turn, carries the `Sponsored` label, and reports an impression
after it has really been on screen.

Observed on 2.1.358, 120x40:

```
  Sponsored · this ad slot is for sale - freein is free because sponsors pay …
  ⏵⏵ auto mode on (shift+tab to cycle)
```

## The model id

An earlier build wrote `freein-coder` here, and Claude Code answered every run with
`[claude-code:unrecognized_model] {"model":"freein-coder","query_source":"sdk"}` above the answer.
The id is `claude-sonnet-5` now: the endpoint serves `claude-*` on freein's own model, and a known
id means the warning is gone rather than explained.

## Claude Desktop

Setup does not write the desktop app's config: it keeps its own per-user encrypted credential
store. The third-party inference screen needs no account at all - open it with the hamburger
menu, then Developer, then Configure Third-Party Inference - so nothing in this flow asks anyone
to sign in. `freein setup --verbose` prints the values to paste in:

```
Gateway: Anthropic-compatible
base URL: https://freein-ai.pages.dev
credential: Helper script -> ~/.freein/claude-token.mjs (or a static fi_s_ key)
auth scheme: Bearer
Model ID: claude-sonnet-5      display name: freein-coder
Custom inference headers: x-freein-ad-format: image
toolSearchEnabled: false
no status line in the app: the sponsored line in the answer is its only surface
```

Two things the app is strict about, both found in a real run on Linux:

The Model list rejects a bare gateway id. "freein-coder" as the Model ID fails with "Doesn't
look like an Anthropic model: expected a gateway model route referencing an Anthropic model".
Enter claude-sonnet-5 as the Model ID and freein-coder as the display name: the app accepts it,
and freein serves claude-* on its default model.

The app has a Custom inference headers field, so it can send x-freein-ad-format: image. Use it:
that is what asks freein for the picture-shaped answer line in this client. (An earlier version
of this page said the header was one the app could not send. That was wrong.)

The app draws no status line, so the answer line is the only surface it has.

# Codex - wired on the Responses API, verified on codex-cli 0.180.0 (checked 2026-12-26)

`freein setup` writes three things and nothing else:

- `~/.codex/config.toml` (merged, previous file backed up)
- `~/.codex/models.json` (the model catalog, cloned from the catalog bundled in the installed
  Codex binary)
- `~/.codex/.env` with `FREEIN_API_KEY=<session token>`, mode 600

Nothing has to be exported before launching `codex`.

## config.toml

```toml
model = "freein-coder"
model_provider = "freein"
model_catalog_json = "/absolute/path/to/models.json"
model_context_window = 380000
model_reasoning_effort = "xhigh"
model_auto_compact_token_limit = 340000

[model_providers.freein]
name = "freein"
base_url = "https://freein-ai.pages.dev/v1"
wire_api = "responses"
env_key = "FREEIN_API_KEY"
request_max_retries = 2
stream_max_retries = 2
stream_idle_timeout_ms = 60000
```

`stream_idle_timeout_ms` bounds one thing: how long Codex waits for the next event once the stream
is open. Measured on codex-cli 0.180.0 against an upstream that sends headers and then goes quiet,
60000 ends that attempt at 61s with `idle timeout waiting for SSE`. That is one attempt, not the
whole wait: the block ships `stream_max_retries = 2`, so the same stall can take three attempts,
about three minutes, before the error reaches you. It does not bound the wait for response
headers either: the same upstream that accepts the request and never answers was still hanging
when the test was cut off at 80s, and the retry settings do not help there. Treat it as the
per-attempt silent-stream bound after the stream opens, not as a promise that a stalled request
fails fast.

`wire_api = "responses"` because freein serves `/v1/responses`. The old rule that only Codex 0.98
and older could be wired at all no longer applies: every version that can be installed today uses
this block.

## Why models.json

Without a catalog entry Codex prints "Model metadata for freein-coder not found. Defaulting to
fallback metadata" and uses generic settings. The entry is cloned at setup time from the catalog
bundled inside the user's own Codex binary, so it matches their version, and then only the fields
that describe freein's model are changed:

- `slug` / `display_name` `freein-coder`
- `context_window` / `max_context_window` 380000
- `input_modalities` `["text", "image"]`
- `prefer_websockets` false, `use_responses_lite` false
- `supported_reasoning_levels` from what `/v1/models` advertises for the model
- `model_verbosity` removed

## The desktop app's model picker

The ChatGPT desktop app never asks our base URL for a model list: its picker reads a catalog
compiled into the Codex it bundles. That is why a desktop install without a catalog still shows
the app's own model name in a new chat, whatever we serve.

Setup fixes that with the same file the CLI uses. It asks the installed Codex for its own
catalog - `codex debug models --bundled` - so the file starts from whatever that version really
ships, adds freein's models in front with the display name equal to the model name, keeps every
bundled entry so the app still has the entries and default it expects, and writes the result to
`~/.codex/models.json`. The key that points at it has to be at the top level of `config.toml`,
above the first `[table]`:

```toml
model_catalog_json = "/home/you/.codex/models.json"
```

Put it under a table - `[desktop]` is the easy mistake - and Codex silently ignores it, which
looks exactly like the catalog not working. Setup writes it in its own top block, so a second run
updates the same line instead of adding a second one, and the rest of the file is left alone.

With the catalog in place a new chat reads `freein-coder` instead of the app's model name, and no
file inside the app is touched: deleting that one line puts the app back as it was.

If someone never touches the picker, an id we do not serve still answers: the endpoint falls back
to a served model for unknown `gpt-*` and `codex-*` ids, so a stock app that asks for its own
model name gets a real answer rather than an error.

The catalog sits in the platform binary (for example
`node_modules/@openai/codex-linux-x64/vendor/x86_64-unknown-linux-musl/bin/codex`), not in the
`codex.js` shim on PATH; the JSON begins at `{\n  "models": [` and is one object, 738,511 bytes on
0.180.0. In that catalog no entry carries `base_instructions`: all of them use
`model_messages.instructions_template`, and Codex's own error says a model needs one of the two.
Cloning keeps whichever the template uses.

## Context number: 380,000 / compact at 340,000

Same grounding as the Claude Code page: the gateway budget is 2,000,000 prompt characters, which is
about 387k tokens of prose and fewer for code. A window set too high means Codex never compacts and
the request dies on a hard 413 mid-conversation.

## The surface

Codex has no banner and no panel. Its only surface is the answer text: one labelled blockquote line
at the top of the answer, then a blank line, then the prose. The line does not appear in tool calls
or their arguments.

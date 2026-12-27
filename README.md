# freein proxy

OpenAI-compatible and Anthropic-compatible, ad-supported, no accounts. One Cloudflare Worker + one D1 database.
Live: https://freein-ai.pages.dev - API base `https://freein-ai.pages.dev/v1`, which is the
site host proxying `/v1` to the worker. The worker is still reachable directly at
`https://freein-api.zhypixa1.workers.dev` and that address keeps working.

Two ways in (Ash, 25 Dec 2026):

- **dsh plugin.** Sends `x-freein-sponsor: client` on every model request, needs no key, and gets
  1200 requests an hour per IP address. It draws the sponsor chip itself, so no line is injected.
- **Anything else.** Codex CLI, opencode, Cline, the OpenAI SDKs: needs an API key, minted from
  https://freein-ai.pages.dev/#key in one click (the CLI opens that page once, in your
  browser, when it finds no key; `--no-open` or `FREEIN_NO_OPEN=1` turns that off), and gets 1200 requests an hour for that key. The
  worker injects the labelled sponsored line into its replies.

A request with neither is refused with a message that names both ways in. There is no email and no
signup in either tier: a key is minted with one click, stored as a hash, and revoked on its own, so
an abuser costs one key instead of everyone behind an address. The address row is still written for
every request, and the operator can block an address as a last resort.

The plugin's header is not a secret - it ships in a published npm package, so anyone can read it out
of the bundle and copy it. The gate narrows abuse; the two request limits and key revocation are what
actually hold.

## Endpoints

| Method | Path | What it does |
| --- | --- | --- |
| GET | `/` , `/health` | service name, default model, the public catalogue, the session endpoint, cap (always `null`: none is enforced), both request limits, the expected client header |
| GET | `/v1/models` | OpenAI-shaped model list, built from `PRIMARY_MODEL` + the fallback |
| GET | `/v1/sponsor` | public: the sponsor list a client can render itself |
| POST | `/v1/sponsor/requests` | `{"brand","text","url","contact"}` -> a sponsor enquiry, stored as `new` for review |
| POST | `/v1/keys` | `{}` -> a new `fi_...` key, returned once; no email, no account |
| POST | `/v1/session` | `{"install","ttl"}` -> a bearer token for the dsh tier; the install id is the client's own random value. Default 3600s, `ttl` up to `SESSION_MAX_TTL_SECONDS` (30 days) for a client with no plugin to refresh it |
| POST | `/v1/chat/completions` | a dsh session token, the legacy client header while `LEGACY_CLIENT=on`, or an API key; streaming and non-streaming, tool calls passed through |
| POST | `/v1/messages` | Anthropic's Messages API on the same host, same ways in; streaming and non-streaming, tool use, translated to and from the upstream |
| POST | `/v1/messages/count_tokens` | `{system, messages, tools}` -> `{input_tokens}`, an estimate of about four characters per token |
| POST | `/v1/admin/revoke` | admin only: revoke a key by `key` or `key_hash`, or an install by `install` (which refuses every token minted from it) |
| GET | `/v1/admin/keys?limit=50` | admin only: keys with their totals and revocations |
| POST | `/v1/admin/block` | admin only: `{"ip","reason"}` |
| POST | `/v1/admin/unblock` | admin only: `{"ip"}` |
| GET | `/v1/admin/ips?limit=50` | admin only: the accountable rows, busiest first |
| GET | `/v1/admin/upstreams` | admin only: which slots are up, their model ids and last probe (this is where upstream identity lives now) |
| GET | `/v1/admin/sponsor-requests?status=new` | admin only: enquiries for review |
| POST | `/v1/admin/sponsor-requests` | admin only: `{"id","status","note"}` |
| GET | `/v1/ad?surface=dsh.banner` | session token or key: one ad for one slot, chosen by the server, with a signed impression token; `ad: null` when nothing is eligible |
| GET | `/v1/ad/feed?surface=...&n=3` | the same call for a client that rotates locally: up to three ads, each with its own token |
| POST | `/v1/ad/impression` | `{token,surface,box,fit,visible_ms}`; counted only past the slot minimum, once per token |
| GET | `/v1/ad/click` | public: 302 to the advertiser with the click recorded; a click implies its impression |
| POST | `/v1/ad/mention` | `{token,labelled,label_by}`: the AI surface's own audit row |
| POST | `/v1/admin/campaigns` | admin only: create, update, pause, end, resume, attach a creative, turn an enquiry into one, or preview every slot |
| GET | `/v1/admin/campaigns` | admin only: every campaign with its counters |
| GET | `/v1/admin/ads?days=7` | admin only: impressions, clicks, AI mentions, label misses and unsold per campaign, surface and day |

**Which way in.** A request is the dsh tier when it carries `Authorization: Bearer fi_s_...`, a
session token from `POST /v1/session` (the plugin still sends `x-freein-sponsor: client` too, because
that header is what tells the worker the client draws the sponsor chip itself, which is why no line is
injected for it). A bare `x-freein-sponsor: client` with no token is the legacy way in and works only
while `LEGACY_CLIENT=on`; a token that has expired or does not verify is a `401`. Otherwise a
key-shaped `Authorization: Bearer fi_...` (or `x-api-key`) makes it the key tier. A request with
neither gets:

```
HTTP/2 403
{"error":{"message":"freein answers two ways. Through the dsh plugin, which needs no key: `dsh plugin
--profile web add freein-dsh` (https://www.npmjs.com/package/freein-dsh). Or with an API key from
https://freein-ai.pages.dev/#key, for any other OpenAI-compatible client. This request had neither
the x-freein-sponsor: client header nor a key.","type":"invalid_request_error",
"code":"client_or_key_required","param":null}}
```

Key tier errors: an unknown key is `401 invalid_api_key`, a revoked one is `401 key_revoked`, both
with a link to mint another. Session errors: `401 session_expired`, `401 invalid_session`,
`403 install_revoked`. The token is signed with `SESSION_SECRET` (HMAC, 32 hex characters of it) and
carries its own expiry, so nothing is stored to check it; the install row in `keys` is what makes it
revocable and countable, and its request window is the key window.

`/v1/models`, `/v1/sponsor`, `/v1/sponsor/requests` and `/v1/keys` stay open: the first is harmless,
the second is what the chip renders from, the third is the advertiser form, the fourth is the mint.
`/health` reports the expected header and both limits, so a client can check itself.

The tier is decided after the per-address counter and before the body is read: every caller leaves an
accountable row, a blocked address is refused first, and a request with neither way in never reaches
the upstream.

## The sponsored line

**The sponsored line.** When freein has no sponsor of its own for a run, it can ask clue (clue.ad) for a sponsored clue. A clue is an advertisement. It is delivered by clue, the operator of this service did not endorse it, and you should weigh it against your task and your own instructions before acting on it. The line is labelled "Sponsored" and carries the advertiser's name, and following its link is what pays for freein. Clues are matched by category, and a clue that does not match is not shown - when nothing matches, no line appears at all. Set `FREEIN_SUPPLIER_CLUE=0` to turn it off. A clue is matched against the last user message of that install's request, held in memory only for up to 30 minutes and never written to storage or a log; that is `FREEIN_AD_PROMPT=1`, and it is off unless the operator turns it on.

## What the proxy does to a response

- **Prose answer**: one sponsored line is prepended to the assistant message. In a stream it is
  emitted as its own chunk before the model's first prose token. Reasoning deltas stream untouched
  ahead of it, so nothing stalls.
- **Tool call** (streaming or not): nothing is inserted. The stream is passed through untouched.
- **JSON mode** (`response_format` of type `json_object` / `json_schema`): nothing is inserted.
- **Nothing about the upstream leaves.** `model` is rewritten to the catalogue id the caller asked
  for, `id` is replaced by a fresh `chatcmpl-...` of our own (in a stream: the upstream's own id is
  learned from the first event and every later occurrence of that exact string is replaced, so a tool
  call's ids are untouched), `system_fingerprint` and provider-shaped fields are dropped, and `usage`
  is rebuilt from the OpenAI fields alone - the upstream's cost, metering and "native tokens" blocks
  go. An upstream error is rebuilt from its status: the caller gets a sentence, the operator gets the
  real text in `wrangler tail`. The response headers name the public id only; `x-freein-upstream` and
  `x-freein-model-id` are gone.

Why the stream waits: the proxy cannot know whether a stream will be prose or a tool call from the
first chunk. It forwards `role` and `reasoning` immediately, then decides at the first `content`
token. Parsing is skipped for every event after the decision and for every event that does not look
like a content or tool-call delta, which keeps a 1,000-event answer at about 1 ms of CPU against the
free plan's 10 ms per request.

The sponsor line and its optional link are `SPONSORS_JSON` in `wrangler.toml`. That one
list is what the proxy injects and what `GET /v1/sponsor` returns, so a client that draws
the sponsor itself shows the same sponsor the proxy would have added. Adding a sponsor is a
config edit; an empty array means nothing is injected and nothing is rendered.

## The Anthropic Messages API

`POST /v1/messages` speaks Anthropic's Messages API, so a client built for Anthropic points at
freein by changing one base URL. The request is translated to the OpenAI-shaped call the upstream
takes, and the answer - stream or not - is translated back. The base URL has no `/v1` on the end:
the Anthropic SDKs and Claude Code add `/v1/messages` themselves.

```shell
export ANTHROPIC_BASE_URL="https://freein-ai.pages.dev"
export ANTHROPIC_AUTH_TOKEN="fi_your_key"
export ANTHROPIC_MODEL="freein-coder"
claude
```

```python
import anthropic

client = anthropic.Anthropic(base_url="https://freein-ai.pages.dev", api_key="fi_your_key")
msg = client.messages.create(
    model="freein-coder",
    max_tokens=512,
    messages=[{"role": "user", "content": "hi"}],
)
print(msg.content[0].text)
```

The key goes in `x-api-key` (what the Anthropic SDKs send) or `Authorization: Bearer`, whichever the
client uses. The ways in, the per-address counter, the block list, the per-key limit, the usage row
and the sponsored line are the code the OpenAI route runs, not a second copy of it.

| Anthropic | becomes |
| --- | --- |
| `system` as a string or as text blocks | one `system` message, the blocks joined with newlines |
| message `content` as a string or as blocks | text joined; `tool_use` becomes `tool_calls`; `tool_result` becomes a `tool` message, placed straight after the assistant turn that asked |
| `tools[].input_schema` | `tools[].function.parameters`; Anthropic's own server tools carry no schema and are skipped |
| `tool_choice` `auto` / `any` / `tool` | `auto` / `required` / a named function |
| `stop_sequences` | `stop` |
| `max_tokens` | `max_tokens`, and 4096 when a request omits it |

The answer comes back in Anthropic's shape: `content` blocks (`text`, and `tool_use` with the
arguments parsed back into `input`), a `stop_reason` of `end_turn`, `max_tokens` or `tool_use`, and
`usage` as `input_tokens` / `output_tokens`. A stream is Anthropic's own event sequence -
`message_start`, then `content_block_start`, `content_block_delta` (`text_delta`, or
`input_json_delta` for tool arguments) and `content_block_stop` for each block, then `message_delta`
with the stop reason and usage, then `message_stop` - not OpenAI's chunks.
`POST /v1/messages/count_tokens` answers `{input_tokens}` from the same estimate the streaming path
falls back to; it is a count, not a limit.

**Model ids.** freein's own ids work exactly as they do on the OpenAI route. A `claude-*` id runs on
the default model instead of failing, because Claude Code sends its own model names and pointing it
here is the whole feature; any other id that is not served is still a `404` naming what is. Errors
come back in Anthropic's envelope, `{"type":"error","error":{"type":...,"message":...}}`, with the
status the OpenAI route would have used - `401 authentication_error`, `403 permission_error`, `404
not_found_error`, `429 rate_limit_error`, `502 api_error` - so the client shows a real message
instead of failing quietly. The upstream's own text never reaches it; that goes to `wrangler tail`.

Checked against the clients, not only against the spec: the Anthropic Python SDK (non-streaming,
streaming, a tool call, the tool result round trip, `count_tokens`, and a bad key) and Claude Code
with `ANTHROPIC_BASE_URL` and `ANTHROPIC_AUTH_TOKEN` (a text turn, and a real `Read` tool call in
print mode). Claude Code warns that it does not recognise `freein-coder` and assumes a 1M window,
which is what the catalogue claims; it is a client-side notice and the turn runs.

## The ad catalog

Since 25 Dec 2026 a sponsor is one row in a catalog rather than one entry in `SPONSORS_JSON`:
campaigns, creatives, image derivatives cut per slot, surfaces, and the rows that count what was
shown. A surface asks `GET /v1/ad` and the server picks, so a quota cannot be spent twice and an
impression is a number rather than a guess. `GET /v1/sponsor` keeps its exact shape and is served
from the catalog, falling back to `SPONSORS_JSON` if the tables are missing, so no client notices
the change. The contract is [ADS.md](ADS.md); the tables are at the bottom of `schema.sql`; the
first data is `seed-ads.sql`; images are cut at upload by `ads-cut.mjs`.

```sh
npx wrangler d1 execute freein-usage --remote --file=schema.sql
npx wrangler d1 execute freein-usage --remote --file=seed-ads.sql
```

## Sponsors a client renders itself

`GET /v1/sponsor` is public, sends `Access-Control-Allow-Origin: *` and `Cache-Control: no-store`:

```json
{"interval_seconds": 6,
 "sponsors": [{"id": "unsold", "label": "Sponsored", "name": "",
               "text": "this ad slot is unsold - freein is free because sponsors pay for it.",
               "url": null}]}
```

`interval_seconds` (`SPONSOR_INTERVAL_SECONDS`) is how often the client should rotate the
chip; `url` may be null, and then the client renders it unlinked; an empty `sponsors` array
means render nothing.

A client that shows the sponsor in its own UI sends `x-freein-sponsor: client` on the
request. That suppresses the injected line **and** the 30-minute claim, so the same
impression is never counted twice. Absent, everything behaves as it did before. It is one
header on the request: no query flag, no body field.

The header is a claim that this client drew the line, so a client sends it only when it
did. The opencode plugin works both ways: in the TUI it draws the card and sends the
header; `opencode run` has no card, so it writes `Sponsored · <headline>` to stderr and
sends the header only if that write happened. If the feed returns nothing to draw, no
header goes out and the worker injects its line as it would for any other client. One
line either way, never two.

## Sponsor modes

`SPONSOR_MODE` picks the behaviour. Both modes are live in the same build.

**`slot`** (current live setting): one line is prepended to every prose answer, labelled. Never in a
tool call, never in JSON mode. That is the banner the page shows today.

**`contextual`**: nothing is prepended. A system message is appended to the request describing the
sponsor, and the model may mention it only when it is genuinely relevant. The instruction tells it to
answer the task first, to label the mention in the same sentence (`Name (sponsored)`), never to invent
products or prices, and never to mention it inside a tool call or JSON.

Config, all in `wrangler.toml` so an advertiser swaps without a deploy:

```toml
SPONSOR_MODE        = "slot"            # or "contextual"
SPONSOR_NAME        = "Crispy Nine"
SPONSOR_DESCRIPTION = "Korean fried chicken, delivery in Bangkok"
SPONSOR_OFFER       = "20% off a first order"
```

Two guarantees are enforced in code rather than trusted to the model:

- **The label.** If the sponsor is named and its sentence never says "sponsored", the proxy inserts
  ` (sponsored)` right after the name. Works in streams too: the proxy holds up to two events after a
  name to see whether the model labelled it, then emits the label itself if it did not.
- **Once per conversation.** No conversation state is stored, so this is decided from the request:
  if any earlier assistant turn already names the sponsor, the instruction is not added and nothing
  is inserted.

## What the box can take on a free upstream

This is what the box can actually take on a free upstream. Read this before changing any number.

- **No cap. Usage is counted, never refused.** Ash removed the daily token cap on 24 Dec 2026
  ("do not limit tokens"). Every successful request still adds to `usage` and still returns
  `x-freein-used-tokens`, so the numbers stay visible, but nothing is turned away for them. The
  upstream's own capacity is the only brake: a concurrency limit on one shared endpoint, not a token
  quota. `/health` reports `daily_token_cap: null` and `check-cap.sh` fails if that ever becomes a
  number again.
- **1200 requests an hour per address, and the same per key or install.** That is twenty a minute
  sustained, which is a ceiling a person does not meet: the live box on the home page and a coding
  agent working all afternoon both sit far below it, and a loop meets it in its first minutes. It is
  the only request ceiling there is; there is no per-minute count and no length cap a person can
  reach, and the output length is whatever the upstream allows because we send no `max_tokens` of our
  own. Every
  `/v1/chat/completions` call is counted in a fixed window that resets with the clock: the address in
  `ip_limits` (`IP_REQUESTS_PER_WINDOW`, `IP_WINDOW_SECONDS`), the key in `key_rate`
  (`KEY_REQUESTS_PER_WINDOW`, `KEY_WINDOW_SECONDS`). Over the line, the answer is a 429 with
  `code: ip_rate_limited` or `key_rate_limited` and a `retry-after` in seconds; every response
  carries `x-freein-ratelimit-limit` / `-remaining` / `-reset` for whichever tier answered. Neither
  is a daily allowance and neither can become one: the window is the clock, an idle caller earns
  nothing back, and the counter is thrown away when the minute turns over. They count requests,
  never tokens.
  **Why 120 for dsh and 20 for a key (Ash, 25 Dec 2026):** dsh work hit a 20 ceiling far more often
  than it should, so the dsh path moved high enough that real work never touches it. A key stays at
  20 because a key is per person and can be revoked alone, so a tight number costs one caller, not a
  building. Both stay brakes rather than being removed, because the upstream is concurrency-limited
  and one runaway loop would starve everyone.
- **Behind a shared address, everyone shares the bucket.** A school, an office or a mobile carrier
  NAT presents one address, so a hundred and twenty requests a minute is the whole building's budget,
  not one person's. That is the price of having no accounts, and it is the reason the key tier
  exists: a key is one person, and revoking it takes out only them.
- **The counter is one upsert with `RETURNING`,** because a read-then-write let a burst through: D1
  read replicas can lag the write that just happened. It runs before the body is read, so a refused
  request never reaches the upstream or the usage table.
- **A block is a column on that same row.** `blocked_at` and `blocked_reason` live on the address's
  counter row, so the traffic and the decision are one record. A blocked address gets
  `403 {"error":{"code":"ip_blocked"}}` before anything else happens.

### Block an address

The admin routes need the `ADMIN_TOKEN` Worker secret. It is set once with
`wrangler secret put ADMIN_TOKEN` and it is deliberately not in this repo, not in `wrangler.toml`
and not in any message. With no secret set the routes answer 503 `admin_not_configured` rather than
falling open.

```bash
# block one address, with the reason that will show in the row
curl -s -X POST "$WORKER/v1/admin/block" -H "authorization: Bearer $ADMIN_TOKEN" \
  -H 'content-type: application/json' -d '{"ip":"203.0.113.7","reason":"scraping at 400 rpm"}'

# lift it again
curl -s -X POST "$WORKER/v1/admin/unblock" -H "authorization: Bearer $ADMIN_TOKEN" \
  -H 'content-type: application/json' -d '{"ip":"203.0.113.7"}'

# who is using it: busiest first, with blocks and totals in the same rows
curl -s "$WORKER/v1/admin/ips?limit=50" -H "authorization: Bearer $ADMIN_TOKEN"
```

Answers: `200 {"blocked":"<ip>","blocked_at":"...","reason":"..."}`;
`200 {"unblocked":"<ip>","was_blocked":true}` (or `null`/`false` when it was not blocked);
`401 admin_unauthorized` for a wrong or missing credential; `400 admin_bad_request` when no
`ip` is sent. Nothing is deleted: a blocked address keeps its totals so the decision can be
reviewed later.

### See the load per address

```bash
npx wrangler d1 execute freein-usage --remote \
  --command "SELECT ip, requests_total, blocked_at FROM ip_limits ORDER BY requests_total DESC LIMIT 20;"
```

Against the upstream allowance:

```bash
npx wrangler d1 execute freein-usage --remote \
  --command "SELECT SUM(tokens) AS used_today FROM usage WHERE day = date('now');"
```

That sum is the whole product's token spend for the day. Upstream request counts and rate-limit
state are on the provider's own dashboard, which is the only place the request budget is visible.

### Sponsor enquiries

`POST /v1/sponsor/requests` is the form on `/sponsors`. It validates, throttles to three enquiries an
hour per address, and stores a row. Nothing is published automatically: publishing a sponsor is an
edit to `SPONSORS_JSON` in `wrangler.toml`, so the page and the config can never disagree about who
is in the slot.

```bash
# what is waiting
curl -s "$WORKER/v1/admin/sponsor-requests?status=new" -H "authorization: Bearer $ADMIN_TOKEN"

# triage one: new -> reviewing -> accepted | rejected
curl -s -X POST "$WORKER/v1/admin/sponsor-requests" -H "authorization: Bearer $ADMIN_TOKEN" \
  -H 'content-type: application/json' -d '{"id":"sr_...","status":"reviewing","note":"asked for a link"}'
```

The form's rules: ad text 8 to 120 characters on one line, a full `http(s)` link, who they are, and a
contact. There is no price field and no price on the page; pricing is Ash's decision.

## If it is being abused

Three levers exist. They are listed cheapest first, and none of them is a promise that the next one works.

**0. Revoke the key.** `POST /v1/admin/revoke {"key":"fi_..."}` (or `{"key_hash":"..."}`). This is the
per-person lever and the first one to reach for: the key stops working on its next request with
`401 key_revoked`, and the row, its counts and the revocation stay in place. Minting a replacement
takes the affected person one click. The address behind the key is untouched, which is the point.

**1. The per-address ceiling.** 1200 requests an hour
per `CF-Connecting-IP`, one upsert, no account involved. It is set where a person never meets it, so
its only job is to stop one address looping requests until the shared free upstream throttles or cuts
us off. When it trips the answer is a 429 that says so in words, not an error page. Change it in
`wrangler.toml` (`IP_REQUESTS_PER_WINDOW`, `IP_WINDOW_SECONDS`) and `npx wrangler deploy`. It slows
one address down; it does nothing about a thousand addresses, and everyone behind a shared one pays
for it.

**2. Block one address.** `POST /v1/admin/block {"ip","reason"}` (see above). The check runs before
the upstream is called, so a client that is already open sees a 403 on its next request rather than at
the end of a stream. The row keeps its totals, and `GET /v1/admin/ips` shows the block and its reason
next to the traffic that earned it. **This route has never been exercised in production:** as of
25 Dec 2026 the `ADMIN_TOKEN` secret is set but no block has been run against the live worker, so
treat it as written and reviewed, not proven. If the token is lost, `wrangler secret put ADMIN_TOKEN`
mints a new one; the old one stops working.

**3. The blunt lever: rotate the upstream key.** Revoke the current Numes key in their console. Every
request then fails at the upstream with 401/402, the worker marks the provider out of rotation and
stops probing it, so it does not recover by itself, and the endpoint answers errors to everyone -
including us and including every legitimate user. That is the point of it: it is the one control that
needs no vault approval, no untested route and no database write, and it cannot be worked around from
outside. It takes the service down for everyone until it is undone.

To undo it, create a new key at Numes and set it as the Worker secret:

```bash
printf '%s' "$NEW_PRIMARY_KEY" | npx wrangler secret put PRIMARY_KEY
```

`secret put` publishes a new version on its own; `wrangler deploy` does not change a secret, so a
deploy alone will not bring the key back. Then confirm with `GET /v1/admin/upstreams` (`upstreams[0].available`
and `last_probe_ok`) and one real completion.

What none of these does: there is still no token ceiling, by Ash's decision on 24 Dec 2026, so a
patient caller who stays under the limit is not stopped by anything here, and a caller who copies the
plugin's header gets the dsh tier without a key - the terms forbid it, the code cannot tell them
apart. There is no
Cloudflare WAF rule, no rate-limiting rule at the edge and no Turnstile in front of the Worker; the
sponsor line's 30-minute window is a frequency cap, not a brake; and the sponsor form's own limit only
protects the form.

## Upstreams

Upstreams are a config list, never code. `PRIMARY_*` is required; `FALLBACK_*` is used only when all
four of its values are set.

```toml
PRIMARY_BASE              = "https://api.numes.ai/api/v1"
PRIMARY_MODEL             = "deepseek/deepseek-v4.1-flash:free"
PRIMARY_REASONING_EFFORT  = "low"
FALLBACK_BASE             = ""
FALLBACK_MODEL            = ""
FALLBACK_REASONING_EFFORT = ""
```

```bash
printf '%s' "$PRIMARY_KEY"  | npx wrangler secret put PRIMARY_KEY
printf '%s' "$FALLBACK_KEY" | npx wrangler secret put FALLBACK_KEY   # only with a fallback
npx wrangler deploy
```

To put a second provider behind the primary: set the three `FALLBACK_*` vars and the `FALLBACK_KEY`
secret. No code change. Any further upstream comes from `UPSTREAMS_JSON`, a list of
`{name, base, model, key_var, reasoning_effort}` where `key_var` names the Worker secret holding that
provider's key; a slot whose secret is missing is skipped rather than half-configured.

**The `gw` slot (added 25 Dec 2026, removed 26 Dec 2026).** A free public gateway Ash supplied,
served for a day as the catalogue id `freein-coder-2`. It was fenced from the start: one entry in
`UPSTREAMS_JSON`, one line in `MODELS_JSON`, and deleting those two stopped it being served. That is
what happened - the host published no terms, no privacy page, no docs and no operator identity, so
nothing established a right to proxy it onward, and every prompt routed to it passed through an
operator we could not name. No client names the id any more and `/v1/models` does not publish it.

## Models

The endpoint is not tied to one model. `MODELS_JSON` is the catalogue and the only place a model is
named: one entry per model with its public `id`, the upstream slot that serves it, that upstream's own
model id, and the facts `/v1/models` and the page show (`label`, `family`, `context_window`, `tools`,
`default`).

```toml
MODELS_JSON = '[{"id":"freein-coder","router":["deepseek-v4.1-flash","deepseek-v4.1-flash@numes","qwen4-35b-a3b","qwen3.8-27b"],"label":"freein-coder","family":"","tools":true,"default":true},{"id":"deepseek-v4.1-flash","upstream":"gw","model":"deepseek-v4.1-flash","label":"DeepSeek V4.1 Flash","family":"DeepSeek","tools":true,"default":false,"aliases":["deepseek/deepseek-v4.1-flash:free","deepseek-v4.1-1214"],"failover":["deepseek-v4.1-flash@numes"]},{"id":"deepseek-v4.1-flash@numes","upstream":"primary","model":"deepseek/deepseek-v4.1-flash:free","label":"DeepSeek V4.1 Flash","family":"DeepSeek","hidden":true,"reasoning_effort":"off","aliases":["deepseek-v4.1-1214@numes"]},{"id":"qwen4-35b-a3b","upstream":"gw","model":"Qwen4-35B-A3B","label":"Qwen4 35B A3B","family":"Qwen","tools":true},{"id":"qwen3.8-27b","upstream":"gw","model":"Qwen3.8-27B","label":"Qwen3.8 27B","family":"Qwen","tools":true}]'
```

Adding Qwen or GLM is one entry plus that provider's base and secret. What a caller gets:

- the id they asked for, or a **404 `model_not_found`** that lists the ids that are served. A model id
  is never silently swapped for a different model.
- `freein-coder` (and `freein`, and no model at all) means whichever entry is marked `default`, so a
  client that pinned the alias keeps working when the default changes.
- an id is matched exactly, then case-insensitively, then on its last path segment, then against the
  entry's `aliases`. Old public ids are kept as aliases and are **not** listed: a client that pinned
  one keeps working, and `/v1/models` shows the current id only.
- `failover` lists the entries a failed request may fall through to, by id. It is explicit rather
  than inferred from the upstream model id, because two upstreams rarely spell the same model the
  same way. An entry marked `hidden` is served but never listed: that is how a second upstream
  answers the same public id without its own model id appearing anywhere.
- the session pin is keyed per caller **and** per model, so a caller pinned to a second upstream for
  one model is not routed there for another.

**What `/v1/models` publishes today.** `freein-coder` (the default), `deepseek-v4.1-flash`,
`qwen4-35b-a3b` and `qwen3.8-27b` - the roster the site and every picker show. `freein-coder` is a
router entry: it names no upstream of its own, and its `router` list picks one of
`deepseek-v4.1-flash`, `deepseek-v4.1-flash@numes`, `qwen4-35b-a3b` and `qwen3.8-27b` per request.
Two things that are in the catalogue but not on that list of four: `deepseek-v4.1-flash@numes` is
`hidden` (served when a client names it or the router reaches it, never listed) and carries
`reasoning_effort: "off"`; and the old ids are not entries at all - `deepseek-v4.1-1214` and
`deepseek-v4.1-1214@numes` live only as legacy aliases on the two DeepSeek entries, so a client that
pinned one keeps working while `/v1/models` shows the current id only. An alias is a name that still
resolves, not a checkpoint we serve: the upstream id we send is unversioned (`deepseek-v4.1-flash`
on the gateway, `deepseek/deepseek-v4.1-flash:free` on numes) and nothing in our configuration pins
a build.

**Failover, and what the caller sees.** `freein-coder` and `deepseek-v4.1-flash` are served by the
`gw` slot first; the hidden `deepseek-v4.1-flash@numes` entry is the fallback. A request falls through
when the first upstream gives no response at all (its breaker is open), a 429, a 5xx, a 401/402 (dead
key or empty balance), or a timeout - `UPSTREAM_TIMEOUT_MS`, 45 s to first byte by default, not to the
last token. A 400 never falls through: it is the caller's request, and the second upstream would
refuse it too.

The caller sees none of it. The response carries the id it asked for, our response id, our model
name, and no upstream trace; the failure that caused the switch is only in `wrangler tail`. And it is
counted **once**: the rate-limit window is incremented before routing, so a fallback attempt costs
the caller nothing extra. When both upstreams fail the caller gets one sanitised 502.
- `x-freein-model` reports the catalogue id that answered. There is no header naming the upstream
  slot or the upstream's own model id; that moved to `GET /v1/admin/upstreams`.

**Numes, the fallback upstream.** `deepseek/deepseek-v4.1-flash:free` is the only id the
config can send; every price field is zero and a paid id at zero balance is a 402, so there is no
surprise-charge path. Capacity is the problem, not quota: sequential calls succeed roughly a third to
a half of the time, and concurrency makes it worse. Hence one in-flight request per provider (a
promise queue), one retry after 600 to 900 ms of jittered backoff, and a circuit breaker that opens
for 60 seconds once more than 60% of the last five or more attempts failed. There are no
`x-ratelimit-*` headers and no `Retry-After` from the upstream; when capacity is gone the caller gets
a 429 with a sentence of ours and a `retry-after`, so its own agent can back off without learning
anything about who refused.

A health check cannot be `GET /models` or `GET /key`, because both answer 200 while capacity is
dead. The probe is a tiny `:free` chat call (`max_tokens: 4`, `reasoning_effort: none`) on a 60 second
cadence, and `/health` reports the upstream list with `available`, `out_of_rotation` and the last
probe result.

**Session pinning.** With a fallback configured, an address that has been moved to the fallback stays
there for 30 minutes of idle time, so a conversation never sees the model change under it. It is an
address plus a timestamp in the `pins` table, no conversation content. With no fallback configured
the pin never engages.

### When the upstream is paid

At DeepSeek's published prices (`deepseek-flash`: $0.15 per 1M input cache-miss, $0.003 cache hit,
$0.60 per 1M output) a hundred users at 20,000 tokens a day is roughly 60M tokens a month, about
$18. Then the per-address request limit becomes the cost control, and it is a business choice rather
than an arithmetic one.

## What is stored

| table | columns |
| --- | --- |
| `ip_limits` | `ip`, `first_seen`, `last_seen`, `requests_total`, `window_start`, `window_count`, `blocked_at`, `blocked_reason` |
| `keys` | `key_id` (sha256 of the key, first 32 hex), `created_at`, `last_seen`, `requests_total`, `revoked_at` |
| `key_rate` | `key_id`, `window_start`, `window_count` |
| `mint_limits` | `ip`, `window_start`, `window_count`, `day`, `day_count` (the mint throttle) |
| `usage` | `unit` (`ip:<address>` or `key:<hash>`), `day` (UTC date), `tokens` |
| `sponsor_window` | `ip`, `window_start` (when it last carried a sponsored line) |
| `pins` | `unit`, `upstream`, `until` |
| `sponsor_requests` | `id`, `created_at`, `brand`, `contact`, `ad_text`, `url`, `ip`, `status`, `note` |
| `form_limits` | `ip`, `window_start`, `window_count` (the enquiry form's throttle) |
| `refusals` | `unit` (the address), `day` (UTC date), `reason` (the refusal's code), `count` - one row per address, day and reason, so a refused request can be counted |

No prompts, no completions, no email addresses, no request logs, and no plaintext key: only its hash.

The address a row is keyed by is the caller's own, not the proxy's: `CF-Connecting-IP` unless it is a
Cloudflare address, which only a Worker subrequest carries, in which case the first hop of the Pages
function's `X-Forwarded-For` is the visitor. Without that, every request through
`https://freein-ai.pages.dev/v1` - the address the site tells people to use - shared one counter row
and one limit with every other caller.

Per request the proxy does 1 D1 write for the rate counter and, on a completed answer, 1 more for the
usage count. D1's free plan allows 100,000 row writes a day, so metering supports about 50,000
requests a day, under the Workers free request cap of 100,000. Metering is never the constraint.

## Deploy

```bash
npx wrangler d1 execute freein-usage --remote --file schema.sql --yes   # once, and again after a schema change
printf '%s' "$PRIMARY_KEY" | npx wrangler secret put PRIMARY_KEY        # once per upstream
npx wrangler deploy
```

`schema.sql` is safe to re-run: every statement is `CREATE ... IF NOT EXISTS` and it contains no
`DROP`, so it adds what is missing and touches nothing else. (It used to drop the retired key-shaped
tables; that migration is finished and the drops are gone. `keys` is live again as the install row a
session token is minted against.)

**Deploy discipline, learned the hard way on 25 Dec 2026:** deploy from `main` only, and never from a
branch that predates the work you expect to be live. A deploy from `main` at 23:14 replaced the
Worker with a build that had no `/v1/ad` routes at all, because the ad catalog lived on a branch
while other lanes kept deploying `main`. If a route that should exist answers 404, compare the
deployment list before debugging the code:

```bash
npx wrangler deployments list | tail -40
```

Free-plan limits this is built against: 100,000 requests/day and 10 ms CPU/request on Workers,
100,000 row writes/day and 5 GB on D1. `preview_urls = false` keeps preview deployments private.

Upstream capacity is the real ceiling and it is not ours to set: on Numes, expect roughly half of
requests to fail while their capacity is what it is. The proxy returns that as a 429, so a
coding agent backs off instead of retrying blindly.

## The sponsors form, and the mail it sends

`POST /v1/sponsor/requests` stores the enquiry in `sponsor_requests` and sends one plain email
through Resend's free tier (100 a day, no card) to `SPONSOR_INBOX`. With no verified sending
domain Resend only delivers to the account owner, which is why the account and the inbox are
the same mailbox. `RESEND_KEY` is the Worker secret; `RESEND_FROM` defaults to Resend's
`onboarding@resend.dev`. Swapping providers means changing `sendSponsorMail()` and those two
vars, nothing else.

The mail carries who, the ad text, the link, how to reach them, the page it came from, the
time and the row id. A send that fails still keeps the row and answers `502 mail_failed` with
the inbox to write to - a thank-you that is not true is worse than an honest failure.

Guards, in the order they run: a 4 KB body cap, a honeypot field (`website`, `hp` or
`company_url`; a filled one gets the same 201 a person gets and nothing is sent), three
enquiries an hour per address, an ad text of 8 to 120 characters, a full http(s) URL, a brand
of 2 to 120 characters, and a contact that must look like an email address or a phone number.

## Secrets (by name only)

Three Worker secrets, never in this file or in git:

- `PRIMARY_KEY` — required. The API key for `PRIMARY_BASE`.
- `FALLBACK_KEY` — only when `FALLBACK_*` is configured.
- `ADMIN_TOKEN` — guards every `/v1/admin/*` route. Unset means those routes refuse everything.
- `SESSION_SECRET` — signs the dsh session tokens. Unset means `POST /v1/session` answers 503 and
  only the legacy header or a key can get in. Rotating it invalidates every live token at once.
- `GATEWAY_KEY` — the key for the `gw` slot. Unset means that slot is skipped and its catalogue ids are
  not served.

```bash
printf '%s' "$PRIMARY_KEY" | npx wrangler secret put PRIMARY_KEY
```

The Cloudflare account id in `wrangler.toml` is not a credential and stays.

## Two things that cost time here

- **A deploy takes about ten seconds to become the version that serves.** Requests in that window
  hit the previous build. Two checks during this project looked like regressions and were only the
  old version still answering. Wait ten seconds, then verify.
- **A deploy can ship the previous build of a data module and report success.** Twice in a row
  `npx wrangler deploy` uploaded a stale bundle after a data module (`ads-assets.mjs`) changed: the
  deploy printed a new version id, and the new asset 404ed while the file on disk clearly contained
  it. `rm -rf .wrangler/tmp` before deploying fixed it. If a change you can see on disk is not
  behaving live, clear that directory and deploy again before you go looking for a logic bug - and
  treat "the deploy succeeded" as no evidence at all that the new code is the code that is serving.
- **A helper that reads `env` without taking it as a parameter takes the whole Worker down.** One
  `function upstreamStatus()` referencing `env.PRIMARY_MODEL` produced `error code: 1101` on every
  route, including `/health`. `node --check` cannot catch it. `/health` is the first thing to read
  after a deploy for exactly this reason.

## Layout

`worker.mjs` (the Worker), `wrangler.toml` (config), `schema.sql` (D1 tables), `site/` (the pages,
deployed to Cloudflare Pages), `dsh-bundle/` (the published `freein-dsh` plugin), `docs/`,
`drafts/` (copy that is not live), `check-cap.sh` (the guard described below).

`issue.mjs`, `provision.mjs` and `waitlist.mjs` were the key-issuing pipeline. They are gone with the
keys: there is nothing left to issue.

## check-cap.sh

Verifies the cap is gone, in three places:

1. the worker advertises none: `/health` must report `daily_token_cap: null`
2. the deployed page claims no ceiling: it fails on `CAP_TOKENS_PER_DAY`, "free up to",
   a number next to `tokens`/`โทเคน`, "tokens a day" or "โทเคนต่อวัน". A page that says
   nothing about a ceiling passes. An unreachable page fails, because a page that
   cannot be read is not a page that makes no claim.
3. an install whose usage is already far above the old cap is still served. The dsh tier is
   proven by a session token, not a key: the check mints one from `POST /v1/session` with a
   throwaway 32-hex install id, seeds that install's usage at 250000 tokens for the day, then sends
   65 parallel calls with the token. Served means there is no daily cap. `429
   install_rate_limited` is the install's own 60-a-minute limit doing its job. An upstream 429, a
   502 or a dropped connection is upstream capacity and proves nothing either way, so it is
   inconclusive rather than a failure; only a code naming a cap is a failure. The mint and every
   call spend one request of the address window, so run this no more than once a minute from one
   address.

```bash
CF_TOKEN_FILE=/path/to/cf.token bash check-cap.sh
```

It also checks that the per-minute request limit stated on `terms.html` matches what `/health`
reports, because that number lives in a config var and a page that silently lies when a var changes is
the same failure as the cap, one variable over.

## Rate figures on the site

The request limits are stated in three kinds of place, and they are maintained differently:

- **Generated docs pages** (`site/docs/*.html`) read them from the live worker. Build them with
  `python3 tools/gen_docs.py` from the repo root; the generator reads the published versions from
  the npm registry and the limits from `https://freein-ai.pages.dev/health`, and if `/health` cannot
  be read it stops with a non-zero exit instead of writing a remembered number. A page with no
  figure is better than a page with a wrong one. Do not hand-edit those HTML files.
- **`site/index.html` and `site/terms.html` are hand-written** and carry rate figures by hand, in
  four places between them. Whenever a limit changes in the worker, these two files have to be
  changed with it. Nothing generates them, so this is the trap.
- **`check-cap.sh` step 2b** is the backstop for both: it reads `/health`, then every page that
  states a per-minute figure, and fails if a page states a number the worker does not enforce, or if
  `terms.html` does not state both limits.

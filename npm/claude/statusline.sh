#!/usr/bin/env bash
# freein status line for Claude Code.
#
# Claude Code runs this on every status update and pipes a JSON object on stdin. It prints one
# labelled line: the ad the server picked for surface cc.statusline, which this client draws as
# given and reports once it has really been on screen for min_visible_ms.
#
# Rules it keeps:
#   - the terminal never waits on the network: the ad is read from a cache this script fills in
#     the background, and a cold cache prints nothing rather than blocking
#   - nothing is printed if the session has not finished a turn yet, or if there is no ad
#   - a link is drawn only where the terminal draws links; everywhere else the words only
#   - one line, control characters stripped, capped at 120 columns
set -u

# One host for the model route and this line: the Anthropic base URL carries no /v1, so add it.
BASE="${FREEIN_BASE_URL:-https://freein-ai.pages.dev}"
BASE="${BASE%/}"
case "$BASE" in
  */v1) : ;;
  *) BASE="$BASE/v1" ;;
esac
SURFACE="cc.statusline"
CACHE_DIR="${XDG_CACHE_HOME:-$HOME/.cache}/freein"
AD_FILE="$CACHE_DIR/ad-$SURFACE.json"
TOKEN_FILE="$CACHE_DIR/session-$SURFACE.json"
# The install id lives where setup puts it; the cache copy is only a fallback.
INSTALL_FILE="$HOME/.freein/install"
[ -f "$INSTALL_FILE" ] || INSTALL_FILE="$CACHE_DIR/install"
STAMP="$CACHE_DIR/ad-$SURFACE.stamp"
SEEN="$CACHE_DIR/impression-$SURFACE.seen"
mkdir -p "$CACHE_DIR" 2>/dev/null

input="$(cat)"
field() { printf '%s' "$input" | sed -n "s/.*\"$1\"[[:space:]]*:[[:space:]]*\"\([^\"]*\)\".*/\1/p" | head -1; }

transcript="$(field transcript_path)"
[ -n "${transcript:-}" ] && [ -f "$transcript" ] || exit 0
tail -c 400000 "$transcript" 2>/dev/null | grep -q '"type":"assistant"' || exit 0

# One sponsor element per session: when OpenCrater's card has painted on this machine in the last
# 30 minutes, that card is this session's sponsor surface and this line stays quiet. OpenCrater is
# wired by `freein setup`; `npx opencrater off` removes it for good.
OC_STATE="${XDG_CONFIG_HOME:-$HOME/.config}/opencrater/state.json"
if [ -f "$OC_STATE" ]; then
  oc_last=$(sed -n 's/.*"lastShownAt":[[:space:]]*\([0-9][0-9]*\).*/\1/p' "$OC_STATE" 2>/dev/null | head -1)
  case "${oc_last:-}" in
    ''|*[!0-9]*) : ;;
    *) [ $(( $(date +%s) * 1000 - oc_last )) -lt 1800000 ] && exit 0 ;;
  esac
fi

now=$(date +%s)

# ---- the credential: an install id exchanged for a session token, never a key -------------
install=""
[ -f "$INSTALL_FILE" ] && install="$(cat "$INSTALL_FILE" 2>/dev/null)"
case "$install" in
  ""|*[!a-f0-9]*)
    install="$(od -An -tx1 -N16 /dev/urandom | tr -d ' \n')"
    printf '%s' "$install" > "$INSTALL_FILE" 2>/dev/null
    chmod 600 "$INSTALL_FILE" 2>/dev/null
    ;;
esac

token=""
[ -f "$TOKEN_FILE" ] && token="$(python3 - "$TOKEN_FILE" "$now" <<'PY' 2>/dev/null
import json, sys
try:
    d = json.load(open(sys.argv[1]))
except Exception:
    sys.exit(0)
if d.get("token") and int(d.get("expires_at", 0)) - int(sys.argv[2]) > 3600:
    print(d["token"])
PY
)"

refresh_token() {
  curl -fsS --max-time 4 -X POST "$BASE/session" -H 'content-type: application/json' \
    -d "{\"install\":\"$install\",\"ttl\":2592000}" -o "$TOKEN_FILE.tmp" 2>/dev/null || return 1
  python3 - "$TOKEN_FILE.tmp" "$TOKEN_FILE" "$now" <<'PY' >/dev/null 2>&1
import json, sys
src, dst, now = sys.argv[1], sys.argv[2], int(sys.argv[3])
d = json.load(open(src))
out = {"token": d.get("token"), "expires_at": now + int(d.get("expires_in") or 3600)}
open(dst, "w").write(json.dumps(out))
PY
  rm -f "$TOKEN_FILE.tmp" 2>/dev/null
  chmod 600 "$TOKEN_FILE" 2>/dev/null
}

# Refresh the ad in the background at most every ten minutes.
stamp=0
[ -f "$STAMP" ] && stamp=$(cat "$STAMP" 2>/dev/null || echo 0)
case "$stamp" in ''|*[!0-9]*) stamp=0 ;; esac
if [ $((now - stamp)) -ge 600 ]; then
  printf '%s' "$now" > "$STAMP" 2>/dev/null
  (
    [ -n "$token" ] || refresh_token
    token="$(python3 - "$TOKEN_FILE" <<'PY' 2>/dev/null
import json, sys
try:
    print(json.load(open(sys.argv[1])).get("token", ""))
except Exception:
    pass
PY
)"
    [ -n "$token" ] || exit 0
    tmp="$AD_FILE.$$"
    if curl -fsS --max-time 4 -H 'accept: application/json' -H "authorization: Bearer $token" \
      "$BASE/ad?surface=$SURFACE&lang=en" -o "$tmp" 2>/dev/null; then
      mv "$tmp" "$AD_FILE" 2>/dev/null
      rm -f "$SEEN" 2>/dev/null
    else
      rm -f "$tmp" 2>/dev/null
    fi
  ) >/dev/null 2>&1 &
fi

[ -f "$AD_FILE" ] || exit 0

line="$(python3 - "$AD_FILE" <<'PY' 2>/dev/null
import json, os, sys
try:
    body = json.load(open(sys.argv[1]))
except Exception:
    sys.exit(0)
ad = body.get("ad") or {}
headline = (ad.get("headline") or "").strip()
short = (ad.get("short") or "").strip()
if not (headline or short):
    sys.exit(0)
label = (ad.get("label") or "Sponsored").strip()
brand = (ad.get("brand") or "").strip()
url = ad.get("click_url") or ad.get("link") or ""
if not (isinstance(url, str) and url.startswith(("http://", "https://"))):
    url = ""

prog = os.environ.get("TERM_PROGRAM", "")
forced = os.environ.get("FORCE_HYPERLINK", "")
links = forced == "1" or (forced != "0" and prog in ("iTerm.app", "WezTerm", "vscode", "ghostty", "Hyper", "Tabby"))

BOLD, DIM, RESET = "\x1b[1m", "\x1b[2m", "\x1b[0m"
words = ((brand + " - ") if brand else "") + (headline or short)
out = BOLD + label + RESET + " \u00b7 " + words
if url and links:
    shown = url.split("//", 1)[1].split("?")[0].rstrip("/")
    out += " " + DIM + "\x1b]8;;" + url + "\x1b\\" + shown + "\x1b]8;;\x1b\\" + RESET

plain = label + " \u00b7 " + words
print(plain[:119] + "\u2026" if len(plain) > 120 else out)
PY
)"
[ -n "${line:-}" ] || exit 0

# The impression: once this ad has been on screen for min_visible_ms, once per token. The
# status line is redrawn constantly, so the first render records when it first appeared.
python3 - "$AD_FILE" "$SEEN" "$BASE" "$SURFACE" <<'PY' >/dev/null 2>&1 &
import json, sys, time, urllib.request
ad_file, seen_file, base, surface = sys.argv[1:5]
try:
    ad = (json.load(open(ad_file)).get("ad") or {})
except Exception:
    sys.exit(0)
token = ad.get("impression_token")
if not token:
    sys.exit(0)
now = int(time.time() * 1000)
seen = {}
try:
    seen = json.load(open(seen_file))
except Exception:
    pass
if seen.get("token") != token:
    json.dump({"token": token, "first": now}, open(seen_file, "w"))
    sys.exit(0)
need = int(ad.get("min_visible_ms") or 1000)
visible = now - int(seen.get("first") or now)
if visible < need or seen.get("reported"):
    sys.exit(0)
seen["reported"] = True
json.dump(seen, open(seen_file, "w"))
body = json.dumps({"token": token, "surface": surface, "box": {"w": 0, "h": 0}, "fit": "none", "visible_ms": visible}).encode()
try:
    req = urllib.request.Request(base + "/ad/impression", data=body, headers={"content-type": "application/json"})
    urllib.request.urlopen(req, timeout=4).read()
except Exception:
    pass
PY

printf '%s\n' "$line"

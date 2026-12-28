#!/bin/sh
# freein's apiKeyHelper for Claude Code, as a script rather than a command line.
#
# Claude Code runs a command string and reads the first line of stdout as the credential. A bare
# `node` in that string is resolved against whatever PATH Claude Code happens to have: an app
# opened from the desktop, or a shell that never loaded nvm, does not have it, and the helper then
# fails with 127 - command not found - which a person sees as a broken request rather than as a
# missing credential. So the node this was installed with is recorded in node-path beside this
# file and tried first, then PATH; if neither has node, the helper prints nothing and exits 0.
#
# Nothing here reads stdin, and nothing here prints an error: the first line of stdout is the
# credential, and a diagnostic on stdout would become the credential.
set -u
case "$0" in
  */*) dir=${0%/*} ;;
  *) dir=. ;;
esac
N=""
if [ -f "$dir/node-path" ]; then
  IFS= read -r N < "$dir/node-path" 2>/dev/null || true
fi
if [ -z "$N" ] || [ ! -x "$N" ]; then
  N=$(command -v node 2>/dev/null || true)
fi
[ -n "$N" ] || exit 0
exec "$N" "$dir/claude-token.mjs" "$@"

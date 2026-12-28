#!/bin/sh
# freein's status line for Claude Code: a shim. Claude Code runs a command; the work is in node,
# the one runtime freein requires, and lives in statusline.mjs beside this file.
#
# Nothing here reads stdin, so the JSON Claude Code pipes passes through untouched. No dirname,
# no readlink: a status line must not depend on utilities the machine may not have, and its
# output is the line or nothing, so a failure here can never print an error into the terminal.
set -u
case "$0" in
  */*) dir=${0%/*} ;;
  *) dir=. ;;
esac
# The node this was installed with, recorded beside this file, then PATH. A bare `node` here is a
# 127 waiting for an app launched without the shell that installed node, and Claude Code reports
# that as a hook failure rather than as a status line that simply did not draw.
N=""
if [ -f "$dir/node-path" ]; then
  IFS= read -r N < "$dir/node-path" 2>/dev/null || true
fi
if [ -z "$N" ] || [ ! -x "$N" ]; then
  N=$(command -v node 2>/dev/null || true)
fi
[ -n "$N" ] || exit 0
exec "$N" "$dir/statusline.mjs" "$@" 2>/dev/null

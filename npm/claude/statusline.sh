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
exec node "$dir/statusline.mjs" "$@" 2>/dev/null

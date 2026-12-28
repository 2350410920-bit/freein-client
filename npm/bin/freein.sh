#!/bin/sh
# freein's entry point, as a shell script rather than a node script with a shebang.
#
# `#!/usr/bin/env node` fails with "/usr/bin/env: 'node': No such file or directory" and exit 127
# before a line of our code runs, which reads like freein is broken rather than like node is
# missing. This finds node first - the one the last setup recorded, then PATH - and says one plain
# line naming both when there is none.
set -u
case "$0" in
  */*) dir=${0%/*} ;;
  *) dir=. ;;
esac
# npm copies a bin file into the prefix's bin directory and pnpm symlinks it, so the script is not
# always sitting beside the CLI it runs. Resolve the real file first, then try the layouts we ship
# into: the package's own bin/, a global prefix, and a local node_modules.
if [ -L "$0" ]; then
  real=$(readlink -f "$0" 2>/dev/null || true)
  if [ -n "$real" ]; then
    case "$real" in
      */*) dir=${real%/*} ;;
    esac
  fi
fi
cli=""
for c in "$dir/freein.mjs" "$dir/../lib/node_modules/freein/bin/freein.mjs" "$dir/../node_modules/freein/bin/freein.mjs" "$dir/../../freein/bin/freein.mjs"; do
  if [ -f "$c" ]; then
    cli=$c
    break
  fi
done
if [ -z "$cli" ]; then
  printf 'freein: the CLI file is missing next to this launcher (%s) - reinstall: curl -fsSL https://freein-ai.pages.dev/install.sh | sh\n' "$0" >&2
  exit 1
fi
# Everything here is a shell builtin or the file system: the PATH this runs on may have nothing at
# all on it, which is exactly the case this script exists for.
recorded=""
if [ -n "${HOME:-}" ] && [ -f "$HOME/.freein/node-path" ]; then
  IFS= read -r recorded < "$HOME/.freein/node-path" 2>/dev/null || true
fi
N=""
if [ -n "$recorded" ] && [ -x "$recorded" ]; then
  N=$recorded
else
  N=$(command -v node 2>/dev/null || true)
fi
if [ -z "$N" ]; then
  if [ -n "$recorded" ]; then
    printf 'freein needs node on PATH. The one recorded at install is %s and it is not runnable now: install node 18 or newer (https://nodejs.org), or re-run the installer - curl -fsSL https://freein-ai.pages.dev/install.sh | sh\n' "$recorded" >&2
  else
    printf 'freein needs node on PATH: install node 18 or newer (https://nodejs.org), or run the installer - curl -fsSL https://freein-ai.pages.dev/install.sh | sh\n' >&2
  fi
  exit 1
fi
exec "$N" "$cli" "$@"

#!/bin/sh
# freein desktop, native build. Two binaries, no root, no packages for the app itself.
#
#   ./install-native.sh              install for this user, into ~/.local/bin
#   ./install-native.sh --prefix /usr/local
#
# The app needs a window system and a GL driver. The ad helper needs webkit2gtk-4.1
# and gtk3; without them the app runs exactly the same and shows the house line.
set -eu

prefix="${HOME}/.local"
while [ $# -gt 0 ]; do
    case "$1" in
        --prefix) prefix="$2"; shift 2 ;;
        -h|--help) sed -n '2,9p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
        *) echo "unknown argument: $1" >&2; exit 2 ;;
    esac
done

here=$(cd "$(dirname "$0")" && pwd)
bindir="${prefix}/bin"
mkdir -p "$bindir"

need() {
    if [ ! -f "${here}/$1" ]; then
        echo "missing ${here}/$1 - unpack the tarball and run this from inside it" >&2
        exit 1
    fi
}
need freein-desktop

install -m 0755 "${here}/freein-desktop" "${bindir}/freein-desktop"
echo "installed ${bindir}/freein-desktop"

if [ -f "${here}/freein-adslot" ]; then
    install -m 0755 "${here}/freein-adslot" "${bindir}/freein-adslot"
    if command -v ldconfig >/dev/null 2>&1 &&
        ldconfig -p 2>/dev/null | grep -q 'libwebkit2gtk-4.1\.so' &&
        ldconfig -p 2>/dev/null | grep -q 'libgtk-3\.so\.0'; then
        echo "installed ${bindir}/freein-adslot (webkit2gtk-4.1 and gtk3 found: the ad slot will start)"
    else
        echo "installed ${bindir}/freein-adslot, but webkit2gtk-4.1 or gtk3 is not installed here."
        echo "  the app runs the same; the ad slot stays off and the house line shows."
    fi
fi

case ":${PATH}:" in
    *":${bindir}:"*) ;;
    *) echo "note: ${bindir} is not on PATH. Add it, or run ${bindir}/freein-desktop directly." ;;
esac

echo
echo "run it:  ${bindir}/freein-desktop"
echo "the app keeps its key, chats and audit log in ~/.local/share/ai.freein.desktop"

#!/bin/bash
# Removes only what scripts/install-mac.sh created. Chrome profile data is not touched.
set -euo pipefail

INSTALL_ROOT="$HOME/Library/Application Support/SonosTabAudio"
MANIFEST="$HOME/Library/Application Support/Google/Chrome/NativeMessagingHosts/de.local.sonos.json"
LAUNCHER="$INSTALL_ROOT/sonos-host"

[ "$(uname -s)" = Darwin ] || { echo 'Error: this uninstaller is for macOS.' >&2; exit 1; }
[ -n "${HOME:-}" ] && [ "$HOME" != / ] || { echo 'Error: unexpected HOME.' >&2; exit 1; }

if [ -f "$MANIFEST" ]; then
    # Only remove a registration that points at this installation.
    if grep -qF "\"$LAUNCHER\"" "$MANIFEST"; then
        rm -f "$MANIFEST"
        echo "Removed native host registration: $MANIFEST"
    else
        echo "Left $MANIFEST in place: it points to a different helper." >&2
    fi
fi

if [ -d "$INSTALL_ROOT" ] && [ ! -L "$INSTALL_ROOT" ]; then
    # Only remove a folder that looks like this installer's output.
    if [ -f "$INSTALL_ROOT/host.py" ] && [ -f "$INSTALL_ROOT/config.json" ]; then
        rm -rf "$INSTALL_ROOT"
        echo "Removed helper folder: $INSTALL_ROOT"
    else
        echo "Left $INSTALL_ROOT in place: it does not look like this installation." >&2
    fi
fi

echo 'Done. Remove the extension itself at chrome://extensions if it is still loaded.'

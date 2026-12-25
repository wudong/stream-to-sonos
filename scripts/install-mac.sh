#!/bin/bash
# Per-user macOS install of the Stream to Sonos native helper. No sudo needed.
#
# Usage:
#   scripts/install-mac.sh [--store | --unpacked] [--store-extension-id ID]
#
# Default / --unpacked: development setup. Copies the helper and the extension,
# and prints the Load unpacked steps for Chrome.
# --store / --helper-only: installs only the helper for the extension installed
# from the Chrome Web Store. Does not copy the extension or ask for Load unpacked.
# --store-extension-id ID: adds a Chrome Web Store item ID (32 letters a-p) to
# the native host allowlist if it differs from the manifest-key ID.
#
# Optional overrides:
#   PYTHON=/path/to/python3 FFMPEG=/path/to/ffmpeg ./scripts/install-mac.sh
set -euo pipefail
umask 077

EXPECTED_ID='dpdoiohoioboehbhnnkoogibhgiikigd'
HOST_NAME='de.local.sonos'
REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)"
INSTALL_ROOT="$HOME/Library/Application Support/SonosTabAudio"
MANIFEST_DIR="$HOME/Library/Application Support/Google/Chrome/NativeMessagingHosts"
MANIFEST="$MANIFEST_DIR/$HOST_NAME.json"
MODE='unpacked'
STORE_EXTENSION_ID=''

usage() {
    cat <<'USAGE'
Usage: scripts/install-mac.sh [--store | --unpacked] [--store-extension-id ID]

  --store, --helper-only   Install only the local helper for the extension
                           installed from the Chrome Web Store. No extension
                           files are copied; Chrome updates the store extension.
  --unpacked               Development setup (default): also copy the extension
                           and print the Load unpacked steps.
  --store-extension-id ID  Chrome Web Store item ID (32 letters a-p) to allow
                           alongside the manifest-key extension ID when they
                           differ. The ID is shown on the dashboard Package tab.
  -h, --help               Show this help.

Environment overrides: PYTHON=/path/to/python3 FFMPEG=/path/to/ffmpeg
USAGE
}

fail() { echo "Error: $*" >&2; exit 1; }

while [ "$#" -gt 0 ]; do
    case "$1" in
        --store|--helper-only) MODE='store' ;;
        --unpacked) MODE='unpacked' ;;
        --store-extension-id)
            [ "$#" -ge 2 ] || fail '--store-extension-id needs a 32-character Chrome Web Store item ID.'
            STORE_EXTENSION_ID="$2"
            shift
            ;;
        --store-extension-id=*) STORE_EXTENSION_ID="${1#*=}" ;;
        -h|--help) usage; exit 0 ;;
        *) fail "Unknown option: $1 (see --help)" ;;
    esac
    shift
done

if [ -n "$STORE_EXTENSION_ID" ] && [[ ! "$STORE_EXTENSION_ID" =~ ^[a-p]{32}$ ]]; then
    fail "Store extension ID must be 32 letters a-p, got: $STORE_EXTENSION_ID"
fi

[ "$(uname -s)" = Darwin ] || fail 'This installer is for macOS. On Windows use the upstream setup.'
[ "$(id -u)" != 0 ] || fail 'Run as your normal user, not with sudo.'
[ -f "$REPO_ROOT/helper/host.py" ] && [ -f "$REPO_ROOT/extension/manifest.json" ] || fail 'Run this script from the repository checkout.'

# --- Python 3 (absolute path; Chrome starts the helper with a minimal PATH) ---
python_ok() { [ -x "$1" ] && "$1" -c 'import sys; sys.exit(sys.version_info < (3, 8))' >/dev/null 2>&1; }
PYTHON_BIN=''
for candidate in "${PYTHON:-}" /opt/homebrew/bin/python3 /usr/local/bin/python3 "$(command -v python3 || true)"; do
    if [ -n "$candidate" ] && python_ok "$candidate"; then PYTHON_BIN="$candidate"; break; fi
done
[ -n "$PYTHON_BIN" ] || fail 'Python 3.8 or later not found. Install it with: brew install python'
case "$PYTHON_BIN" in /*) ;; *) fail "PYTHON must be an absolute path: $PYTHON_BIN" ;; esac

# --- FFmpeg with the LAME MP3 encoder ---
FFMPEG_BIN=''
for candidate in "${FFMPEG:-}" /opt/homebrew/bin/ffmpeg /usr/local/bin/ffmpeg "$(command -v ffmpeg || true)"; do
    if [ -n "$candidate" ] && [ -x "$candidate" ]; then FFMPEG_BIN="$candidate"; break; fi
done
[ -n "$FFMPEG_BIN" ] || fail 'FFmpeg not found. Install it with: brew install ffmpeg'
case "$FFMPEG_BIN" in /*) ;; *) fail "FFMPEG must be an absolute path: $FFMPEG_BIN" ;; esac
"$FFMPEG_BIN" -hide_banner -encoders 2>/dev/null | grep -q libmp3lame \
    || fail "$FFMPEG_BIN has no libmp3lame encoder. Install a full build with: brew install ffmpeg"

# --- Extension IDs: manifest key (development) and store item ID ---
EXTENSION_ID="$("$PYTHON_BIN" - "$REPO_ROOT/extension/manifest.json" <<'PY'
import base64, hashlib, json, sys
key = json.load(open(sys.argv[1], encoding="utf-8"))["key"]
digest = hashlib.sha256(base64.b64decode(key)).hexdigest()[:32]
print("".join(chr(ord("a") + int(char, 16)) for char in digest))
PY
)"
[ "$EXTENSION_ID" = "$EXPECTED_ID" ] || fail "Extension key gives ID $EXTENSION_ID, expected $EXPECTED_ID."
STORE_ID="${STORE_EXTENSION_ID:-$EXTENSION_ID}"
ORIGIN="chrome-extension://$EXTENSION_ID"
STORE_ORIGIN="chrome-extension://$STORE_ID"

# --- Helper, config, FFmpeg link, and optional development extension copy ---
mkdir -p "$INSTALL_ROOT"
chmod 700 "$INSTALL_ROOT"
install -m 600 "$REPO_ROOT/helper/host.py" "$INSTALL_ROOT/host.py"
install -m 600 "$REPO_ROOT/LICENSE" "$INSTALL_ROOT/LICENSE"
ln -sfn "$FFMPEG_BIN" "$INSTALL_ROOT/ffmpeg"

if [ "$MODE" = 'unpacked' ]; then
    rm -rf "$INSTALL_ROOT/extension.new"
    cp -R "$REPO_ROOT/extension" "$INSTALL_ROOT/extension.new"
    find "$INSTALL_ROOT/extension.new" -name .DS_Store -delete
    find "$INSTALL_ROOT/extension.new" -type d -exec chmod 700 {} +
    find "$INSTALL_ROOT/extension.new" -type f -exec chmod 600 {} +
    rm -rf "$INSTALL_ROOT/extension"
    mv "$INSTALL_ROOT/extension.new" "$INSTALL_ROOT/extension"
fi

LAUNCHER="$INSTALL_ROOT/sonos-host"
ORIGIN="$ORIGIN" STORE_ORIGIN="$STORE_ORIGIN" PYTHON_BIN="$PYTHON_BIN" INSTALL_ROOT="$INSTALL_ROOT" LAUNCHER="$LAUNCHER" \
MANIFEST="$MANIFEST" MANIFEST_DIR="$MANIFEST_DIR" HOST_NAME="$HOST_NAME" "$PYTHON_BIN" - <<'PY'
import json, os, shlex
from pathlib import Path

env = os.environ
root = Path(env["INSTALL_ROOT"])
origins = []
for value in (env["ORIGIN"].rstrip("/"), env["STORE_ORIGIN"].rstrip("/")):
    if value not in origins:
        origins.append(value)

def write(path, text, mode):
    temporary = Path(str(path) + ".tmp")
    temporary.write_text(text, encoding="utf-8")
    temporary.chmod(mode)
    temporary.replace(path)

write(root / "config.json", json.dumps({"origins": origins}, indent=2) + "\n", 0o600)
write(Path(env["LAUNCHER"]), "#!/bin/sh\n# Generated by scripts/install-mac.sh\nexec {} {} \"$@\"\n".format(
    shlex.quote(env["PYTHON_BIN"]), shlex.quote(str(root / "host.py"))), 0o700)
directory = Path(env["MANIFEST_DIR"])
if not directory.exists():
    directory.mkdir(parents=True, mode=0o700)
write(Path(env["MANIFEST"]), json.dumps({
    "name": env["HOST_NAME"],
    "description": "Stream to Sonos local audio helper",
    "path": env["LAUNCHER"],
    "type": "stdio",
    "allowed_origins": [origin + "/" for origin in origins],
}, indent=2) + "\n", 0o600)
PY

"$LAUNCHER" --self-test >/dev/null || fail 'Installed helper failed its self-test.'

cat <<MSG
Installed helper:   $INSTALL_ROOT
Python:             $PYTHON_BIN
FFmpeg:             $FFMPEG_BIN
Native host:        $MANIFEST
MSG
if [ "$STORE_ID" = "$EXTENSION_ID" ]; then
    echo "Extension ID:       $EXTENSION_ID"
else
    echo "Development ID:     $EXTENSION_ID"
    echo "Store ID:           $STORE_ID"
fi
echo

if [ "$MODE" = 'store' ]; then
    if [ -d "$INSTALL_ROOT/extension" ]; then
        echo "Note: an extension copy from an earlier development setup is still at:"
        echo "  $INSTALL_ROOT/extension"
        echo "If you loaded that copy at chrome://extensions, remove it before using the store version."
        echo
    fi
    cat <<'MSG'
The helper is ready for the extension installed from the Chrome Web Store.

Finish in Chrome:
  1. Install Stream to Sonos from the Chrome Web Store if it is not installed yet.
  2. If it is already installed, keep it enabled at chrome://extensions; Chrome updates it automatically.
MSG
else
    cat <<MSG
One manual step remains in Chrome:
  1. Open chrome://extensions and enable "Developer mode".
  2. Click "Load unpacked" and select this folder
     (in the file dialog press Cmd+Shift+G and paste the path):
     $INSTALL_ROOT/extension
If the extension was already loaded from this folder, click its "Reload" button instead.
MSG
fi

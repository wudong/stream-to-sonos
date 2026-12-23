#!/usr/bin/env bash
# Build the downloadable macOS companion package from a committed revision of
# this repository.
#
#   scripts/package-downloads.sh [source-repo] [git-ref]
#
# Defaults: this repository at HEAD. Only committed files are packaged
# (git archive), so uncommitted work, caches, .git and known-devices.json can
# never leak in. The zip is deterministic: the same source commit always gives
# the same bytes and the same SHA-256.
#
# Writes into public/downloads/:
#   SonosTabAudio-macOS.zip   the package
#   SHA256SUMS.txt            sha256sum-compatible checksum list
#   downloads.json            source commit, version, size and hash (read by the build)
set -euo pipefail

site_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)"
source_repo="${1:-$site_root/..}"
ref="${2:-HEAD}"
out_dir="$site_root/public/downloads"
zip_name='SonosTabAudio-macOS.zip'
top='SonosTabAudio'

fail() { echo "Error: $*" >&2; exit 1; }

command -v python3 >/dev/null || fail 'python3 is required to write the zip.'
git -C "$source_repo" rev-parse --git-dir >/dev/null 2>&1 || fail "$source_repo is not a Git repository."
source_repo="$(git -C "$source_repo" rev-parse --show-toplevel)"
commit="$(git -C "$source_repo" rev-parse --verify "$ref^{commit}")"
commit_time="$(git -C "$source_repo" log -1 --format=%ct "$commit")"

work="$(mktemp -d "${TMPDIR:-/tmp}/sonos-package.XXXXXX")"
trap 'rm -rf "$work"' EXIT
stage="$work/$top"
mkdir -p "$stage"

# Exactly the files needed to install; nothing else from the repository.
git -C "$source_repo" archive "$commit" -- \
  helper/host.py extension scripts/install-mac.sh scripts/uninstall-mac.sh \
  LICENSE UPSTREAM.md readme.md | tar -x -C "$stage"

version="$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1], encoding="utf-8"))["version"])' "$stage/extension/manifest.json")"

cat > "$stage/Install SonosTabAudio.command" <<'SH'
#!/bin/bash
# Double-click wrapper: runs scripts/install-mac.sh from this extracted folder.
# No sudo. See readme.md for what the installer does.
cd "$(dirname "${BASH_SOURCE[0]}")" || exit 1
echo 'Stream to Sonos: installing the local helper for Google Chrome'
echo
/bin/bash scripts/install-mac.sh
status=$?
echo
if [ "$status" -eq 0 ]; then
  echo 'Done. Finish the one manual step in Chrome shown above.'
else
  echo "The installer stopped with an error (exit $status). Nothing above this line was hidden; fix the reported problem and run this again."
fi
read -n 1 -s -r -p 'Press any key to close this window.' || true
echo
exit "$status"
SH

cat > "$stage/Uninstall SonosTabAudio.command" <<'SH'
#!/bin/bash
# Double-click wrapper: runs scripts/uninstall-mac.sh from this extracted folder.
# Remove the extension at chrome://extensions first.
cd "$(dirname "${BASH_SOURCE[0]}")" || exit 1
/bin/bash scripts/uninstall-mac.sh
status=$?
echo
read -n 1 -s -r -p 'Press any key to close this window.' || true
echo
exit "$status"
SH

cat > "$stage/PACKAGE-INFO.txt" <<TXT
Stream to Sonos: macOS companion package
Version:       $version
Source commit: $commit
Source:        https://github.com/wudong/stream-to-sonos
Upstream:      https://github.com/M-Tjalf-K/stream-free-to-sonos (MIT)

Contents
  Install SonosTabAudio.command    double-click installer (runs scripts/install-mac.sh)
  Uninstall SonosTabAudio.command  double-click uninstaller
  scripts/                         the install and uninstall shell scripts
  helper/host.py                   the local helper (Python standard library only)
  extension/                       the Chrome extension, loaded unpacked
  readme.md                        full instructions, limitations and privacy notes
  LICENSE, UPSTREAM.md             MIT license and upstream attribution

Before installing: Google Chrome 116 or later, plus Python 3.8+ and FFmpeg with
the LAME MP3 encoder (brew install python ffmpeg).

This is a plain script package. It is not code-signed or notarized, so macOS
may ask you to approve the .command file. You can always install from
Terminal instead:  cd into this folder, then run  bash scripts/install-mac.sh
TXT

chmod 755 "$stage/Install SonosTabAudio.command" "$stage/Uninstall SonosTabAudio.command" \
  "$stage/scripts/install-mac.sh" "$stage/scripts/uninstall-mac.sh"

# Refuse anything that must never ship.
if find "$stage" \( -name '.git*' -o -name '__pycache__' -o -name '*.pyc' -o -name '.DS_Store' \
     -o -name 'known-devices*' -o -name '.env*' -o -type l \) -print -quit | grep -q .; then
  fail 'Staged package contains a forbidden file (VCS data, cache, device list, env file or symlink).'
fi

mkdir -p "$out_dir"
rm -f "$out_dir/$zip_name"

# Deterministic zip: sorted entries, fixed timestamps (the source commit time,
# UTC), only 0644/0755 modes, no extra fields.
python3 - "$work" "$top" "$out_dir/$zip_name" "$commit_time" <<'PY'
import os, sys, time, zipfile

work, top, target, commit_time = sys.argv[1], sys.argv[2], sys.argv[3], int(sys.argv[4])
stamp = time.gmtime(commit_time)[:6]
paths = []
for folder, directories, files in os.walk(os.path.join(work, top)):
    directories.sort()
    for name in files:
        paths.append(os.path.join(folder, name))
paths.sort(key=lambda path: os.path.relpath(path, work))
with zipfile.ZipFile(target, "w", zipfile.ZIP_DEFLATED, compresslevel=9) as archive:
    for path in paths:
        info = zipfile.ZipInfo(os.path.relpath(path, work).replace(os.sep, "/"), stamp)
        info.compress_type = zipfile.ZIP_DEFLATED
        info.create_system = 3  # Unix, so the mode bits below are honored
        mode = 0o755 if os.access(path, os.X_OK) else 0o644
        info.external_attr = (0o100000 | mode) << 16
        with open(path, "rb") as handle:
            archive.writestr(info, handle.read())
PY

# Checksums and build metadata.
python3 - "$out_dir" "$zip_name" "$commit" "$version" <<'PY'
import hashlib, json, os, sys

out_dir, zip_name, commit, version = sys.argv[1:5]
path = os.path.join(out_dir, zip_name)
digest = hashlib.sha256(open(path, "rb").read()).hexdigest()
with open(os.path.join(out_dir, "SHA256SUMS.txt"), "w", encoding="utf-8", newline="\n") as handle:
    handle.write("{}  {}\n".format(digest, zip_name))
with open(os.path.join(out_dir, "downloads.json"), "w", encoding="utf-8", newline="\n") as handle:
    json.dump({
        "version": version,
        "sourceRepository": "stream-to-sonos",
        "sourceCommit": commit,
        "files": [{"name": zip_name, "bytes": os.path.getsize(path), "sha256": digest}],
    }, handle, indent=2)
    handle.write("\n")
print("{}  {}  ({} bytes, source {})".format(digest, zip_name, os.path.getsize(path), commit[:7]))
PY

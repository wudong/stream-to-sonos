#!/usr/bin/env bash
# Build the Chrome Web Store upload ZIP from a committed revision of this repo.
#
#   scripts/package-extension.sh [source-repo] [git-ref] [out-dir]
#
# Defaults: this repository at HEAD, output in dist/chrome-web-store/.
# Only committed files are packaged (git archive), only the contents of
# extension/ are included, and manifest.json is at the ZIP root as the Chrome
# Web Store requires. The ZIP is deterministic: the same commit always gives
# the same bytes and the same SHA-256.
#
# Writes:
#   <out-dir>/stream-to-sonos-<version>.zip   the package to upload
#   <out-dir>/SHA256SUMS.txt                   sha256sum-compatible checksum
set -euo pipefail

script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
source_repo="${1:-$script_dir/..}"
ref="${2:-HEAD}"
out_dir="${3:-$script_dir/../dist/chrome-web-store}"

fail() { echo "Error: $*" >&2; exit 1; }

command -v python3 >/dev/null || fail 'python3 is required to write the ZIP.'
git -C "$source_repo" rev-parse --git-dir >/dev/null 2>&1 || fail "$source_repo is not a Git repository."
source_repo="$(git -C "$source_repo" rev-parse --show-toplevel)"
commit="$(git -C "$source_repo" rev-parse --verify "$ref^{commit}")"
commit_time="$(git -C "$source_repo" log -1 --format=%ct "$commit")"

work="$(mktemp -d "${TMPDIR:-/tmp}/sonos-extension-package.XXXXXX")"
trap 'rm -rf "$work"' EXIT
stage="$work/stage"
files="$work/files"
mkdir -p "$stage"
git -C "$source_repo" archive "$commit" -- extension | tar -x -C "$stage"
[ -f "$stage/extension/manifest.json" ] || fail "The committed extension/manifest.json was not found at $commit."
mv "$stage/extension" "$files"

# Validate the package contents and get the manifest version.
version="$(python3 - "$files" <<'PY'
import json, os, pathlib, re, struct, sys

root = pathlib.Path(sys.argv[1])
def fail(message):
    raise SystemExit("Error: " + message)

manifest_path = root / "manifest.json"
if not manifest_path.is_file():
    fail("manifest.json is missing from the extension root.")
try:
    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
except Exception as error:
    fail("manifest.json is not valid JSON: " + str(error))
if manifest.get("manifest_version") != 3:
    fail("manifest_version must be 3.")
version = str(manifest.get("version", ""))
if not re.fullmatch(r"\d+(?:\.\d+){0,3}", version):
    fail("Unexpected manifest version: " + repr(version))
for key in ("name", "description", "icons", "permissions", "host_permissions", "background", "action"):
    if not manifest.get(key):
        fail("manifest.json is missing " + key + ".")
if len(manifest["description"]) > 132:
    fail("manifest description is longer than 132 characters.")
icons = manifest["icons"]
if not isinstance(icons, dict) or "128" not in icons:
    fail("manifest.json must declare a 128x128 icon.")
required = [
    "manifest.json", "popup.html", "popup.css", "popup.js", "worker.js",
    "offscreen.html", "offscreen.js", "pcm-worklet.js", "i18n.js", "media.js",
    "icons/16.png", "icons/32.png", "icons/48.png", "icons/128.png",
]
for name in required:
    if not (root / name).is_file():
        fail("Required extension file is missing from the package: " + name)
for size, rel in icons.items():
    path = root / rel
    if not path.is_file():
        fail("Icon declared in manifest is missing: " + rel)
    data = path.read_bytes()[:24]
    if data[:8] != b"\x89PNG\r\n\x1a\n":
        fail("Icon is not a PNG: " + rel)
    width, height = struct.unpack(">II", data[16:24])
    if width != int(size) or height != int(size):
        fail(f"Icon {rel} is {width}x{height}, expected {size}x{size}.")
bad_names = re.compile(r"(^|/)(\.DS_Store|\.git[^/]*|__pycache__|known-devices[^/]*|\.env[^/]*|.*\.(pem|crx|pyc|key))$")
for path in root.rglob("*"):
    if path.is_symlink():
        fail("Package contains a symlink: " + str(path.relative_to(root)))
    if path.is_file():
        rel = str(path.relative_to(root))
        if bad_names.search(rel):
            fail("Package contains a forbidden file: " + rel)
print(version)
PY
)" || exit 1
[ -n "$version" ] || fail "Could not read the manifest version."

mkdir -p "$out_dir"
out_dir="$(cd "$out_dir" && pwd -P)"
zip_name="stream-to-sonos-$version.zip"
zip_path="$out_dir/$zip_name"
rm -f "$zip_path" "$out_dir/SHA256SUMS.txt"

# Deterministic ZIP: sorted entries, the source commit timestamp, regular 0644
# files, no extra fields and no directory entries.
python3 - "$work" "$files" "$zip_path" "$commit_time" <<'PY'
import os, sys, time, zipfile

work, files, target, commit_time = sys.argv[1], sys.argv[2], sys.argv[3], int(sys.argv[4])
stamp = time.gmtime(commit_time)[:6]
paths = []
for folder, directories, names in os.walk(files):
    directories.sort()
    for name in names:
        paths.append(os.path.join(folder, name))
paths.sort(key=lambda path: os.path.relpath(path, files).replace(os.sep, "/"))
with zipfile.ZipFile(target, "w", zipfile.ZIP_DEFLATED, compresslevel=9) as archive:
    for path in paths:
        rel = os.path.relpath(path, files).replace(os.sep, "/")
        info = zipfile.ZipInfo(rel, stamp)
        info.compress_type = zipfile.ZIP_DEFLATED
        info.create_system = 3  # Unix
        info.external_attr = 0o100644 << 16
        with open(path, "rb") as handle:
            archive.writestr(info, handle.read())
PY

python3 - "$out_dir" "$zip_name" <<'PY'
import hashlib, os, sys

out_dir, zip_name = sys.argv[1], sys.argv[2]
path = os.path.join(out_dir, zip_name)
digest = hashlib.sha256(open(path, "rb").read()).hexdigest()
with open(os.path.join(out_dir, "SHA256SUMS.txt"), "w", encoding="utf-8", newline="\n") as handle:
    handle.write("{}  {}\n".format(digest, zip_name))
print("Built:   " + path)
print("Bytes:   " + str(os.path.getsize(path)))
print("SHA-256: " + digest)
PY

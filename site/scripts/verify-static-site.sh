#!/usr/bin/env bash
# Verify a deployed Stream to Sonos site (Cloudflare Workers Static Assets).
#
#   scripts/verify-static-site.sh <base-url> [dist-dir]
#
# Checks the security and caching headers from public/_headers, the clean
# URLs (html_handling "auto-trailing-slash"), the 404 page and the downloads.
# With a dist directory it also requires the served pages to be that exact
# build (same stylesheet and build-commit/build-time metadata) and the served
# downloads to be byte-identical, retrying briefly while the deployment
# propagates.
#
# The base URL must be https://, except for a local preview on 127.0.0.1 or
# localhost (node scripts/serve.mjs).
set -euo pipefail

base_url="${1:?usage: verify-static-site.sh <base-url> [dist-dir]}"
base_url="${base_url%/}"
dist_dir="${2:-}"
failures=0
pages='/ /how-it-works /compare /download /privacy'
zip_path='/downloads/SonosTabAudio-macOS.zip'

case "$base_url" in
  https://*) ;;
  http://127.0.0.1:*|http://localhost:*) ;;
  *) echo "Refusing to verify a non-HTTPS site: $base_url" >&2; exit 1 ;;
esac

fail() {
  echo "FAIL: $*" >&2
  failures=$((failures + 1))
}

sha256_of() {
  if command -v sha256sum >/dev/null 2>&1; then sha256sum | cut -d' ' -f1; else shasum -a 256 | cut -d' ' -f1; fi
}

# Prints the response headers (lower-cased names) of a GET request.
headers_of() {
  curl -fsS --max-time 20 -o /dev/null -D - "$1" | tr -d '\r' | awk -F': ' 'NF > 1 { printf "%s: %s\n", tolower($1), substr($0, index($0, ":") + 2) }'
}

header_value() {
  headers_of "$1" | awk -F': ' -v name="$2" '$1 == name { print substr($0, index($0, ":") + 2); exit }'
}

expect_header() {
  local actual
  actual="$(header_value "$1" "$2")" || { fail "$1 did not answer 2xx"; return; }
  [ "$actual" = "$3" ] || fail "$2 for $1: expected '$3', got '$actual'"
}

expect_header_contains() {
  local actual
  actual="$(header_value "$1" "$2")" || { fail "$1 did not answer 2xx"; return; }
  case "$actual" in
    *"$3"*) ;;
    *) fail "$2 for $1: expected to contain '$3', got '$actual'" ;;
  esac
}

status_of() {
  curl -sS --max-time 20 -o /dev/null -w '%{http_code}' "$1" || echo 000
}

entry_asset() {
  sed -n 's/.*href="\(\/assets\/[^"]*\.css\)".*/\1/p' | head -1
}

build_identity() {
  sed -n \
    -e 's/.*name="build-commit" content="\([^"]*\)".*/commit=\1/p' \
    -e 's/.*name="build-time" content="\([^"]*\)".*/time=\1/p'
}

# 1. The root document is the expected release.
served_html=""
expected_identity=""
if [ -n "$dist_dir" ]; then
  expected_asset="$(entry_asset < "$dist_dir/index.html")"
  expected_identity="$(build_identity < "$dist_dir/index.html")"
  [ -n "$expected_asset" ] || { echo "No stylesheet in $dist_dir/index.html" >&2; exit 1; }
  [ "$(printf '%s\n' "$expected_identity" | grep -c '^commit=')" -eq 1 ] || { echo "No build-commit in $dist_dir/index.html" >&2; exit 1; }
  for attempt in 1 2 3 4 5 6; do
    served_html="$(curl -fsS --max-time 20 -H 'Cache-Control: no-cache' "$base_url/?release-check=$attempt-$$")" || served_html=""
    if [ "$(printf '%s\n' "$served_html" | entry_asset)" = "$expected_asset" ] &&
      [ "$(printf '%s\n' "$served_html" | build_identity)" = "$expected_identity" ]; then
      break
    fi
    if [ "$attempt" -lt 6 ]; then sleep 5; fi
  done
  served_asset="$(printf '%s\n' "$served_html" | entry_asset)"
  served_identity="$(printf '%s\n' "$served_html" | build_identity)"
  if [ "$served_asset" != "$expected_asset" ] || [ "$served_identity" != "$expected_identity" ]; then
    fail "$base_url/ serves a different release (expected $expected_asset / $expected_identity, got $served_asset / $served_identity)"
  fi
else
  served_html="$(curl -fsS --max-time 20 "$base_url/")" || fail "$base_url/ did not answer 2xx"
fi
asset_path="$(printf '%s\n' "$served_html" | entry_asset)"
[ -n "$asset_path" ] || fail "$base_url/ has no /assets/*.css stylesheet"
root_identity="$(printf '%s\n' "$served_html" | build_identity)"

# 2. Every page answers 200 at its clean URL, is the same build, and carries
#    the security headers.
for path in $pages; do
  page_html="$(curl -fsS --max-time 20 "$base_url$path")" || { fail "$base_url$path did not answer 2xx"; continue; }
  [ "$(printf '%s\n' "$page_html" | build_identity)" = "$root_identity" ] || fail "$base_url$path is not the same build as /"
  [ "$(printf '%s\n' "$page_html" | entry_asset)" = "$asset_path" ] || fail "$base_url$path uses a different stylesheet than /"
  if [ -n "$dist_dir" ]; then
    file="$dist_dir${path}.html"; [ "$path" = / ] && file="$dist_dir/index.html"
    [ "$(printf '%s\n' "$page_html" | sha256_of)" = "$(sha256_of < "$file")" ] || fail "$base_url$path differs from $file"
  fi
  page_headers="$(headers_of "$base_url$path")" || { fail "$base_url$path did not answer 2xx"; continue; }
  header() { printf '%s\n' "$page_headers" | awk -F': ' -v name="$1" '$1 == name { print substr($0, index($0, ":") + 2); exit }'; }
  [ "$(header x-frame-options)" = DENY ] || fail "x-frame-options for $path: got '$(header x-frame-options)'"
  [ "$(header x-content-type-options)" = nosniff ] || fail "x-content-type-options for $path: got '$(header x-content-type-options)'"
  [ "$(header referrer-policy)" = strict-origin-when-cross-origin ] || fail "referrer-policy for $path: got '$(header referrer-policy)'"
  case "$(header content-type)" in *text/html*) ;; *) fail "content-type for $path: got '$(header content-type)'" ;; esac
  csp="$(header content-security-policy)"
  for directive in "default-src 'none'" "script-src 'self'" "style-src 'self'" "frame-ancestors 'none'" "base-uri 'none'"; do
    case "$csp" in *"$directive"*) ;; *) fail "content-security-policy for $path lacks \"$directive\" (got '$csp')" ;; esac
  done
  case "$csp" in *unsafe-inline*|*unsafe-eval*) fail "content-security-policy for $path allows unsafe-inline/unsafe-eval" ;; esac
  case "$(header cache-control)" in *max-age=0*|*no-cache*) ;; *) fail "cache-control for $path does not revalidate: '$(header cache-control)'" ;; esac
done

# 3. Clean URLs: the .html and trailing-slash forms redirect to the clean one.
for path in /how-it-works /compare /download; do
  for variant in "$path.html" "$path/"; do
    final="$(curl -sS --max-time 20 -o /dev/null -L -w '%{http_code} %{url_effective}' "$base_url$variant")" || final=""
    [ "$final" = "200 $base_url$path" ] || fail "$base_url$variant should redirect to $path (got '$final')"
  done
done

# 4. Hashed assets are immutable.
if [ -n "$asset_path" ]; then
  expect_header_contains "$base_url$asset_path" "cache-control" "max-age=31536000"
  expect_header_contains "$base_url$asset_path" "cache-control" "immutable"
  expect_header_contains "$base_url$asset_path" "content-type" "text/css"
  expect_header "$base_url$asset_path" "x-content-type-options" "nosniff"
fi

# 5. Unknown paths get the 404 page with a 404 status.
for path in /does-not-exist /downloads/does-not-exist.zip /how-it-works/nope; do
  status="$(status_of "$base_url$path")"
  [ "$status" = 404 ] || fail "$base_url$path: expected 404, got $status"
done
not_found="$(curl -sS --max-time 20 "$base_url/does-not-exist")" || not_found=""
case "$not_found" in *'Error 404'*) ;; *) fail "$base_url/does-not-exist does not serve the 404 page" ;; esac
[ "$(printf '%s\n' "$not_found" | build_identity)" = "$root_identity" ] || fail "The 404 page is not the same build as /"

# 6. Downloads: served over the verified origin without redirects, as a zip,
#    with short revalidating caching, and matching the published checksum.
expect_header_contains "$base_url$zip_path" "content-type" "zip"
expect_header_contains "$base_url$zip_path" "cache-control" "max-age=300"
expect_header "$base_url$zip_path" "x-content-type-options" "nosniff"
expect_header_contains "$base_url/downloads/SHA256SUMS.txt" "content-type" "text/plain"
[ "$(status_of "$base_url$zip_path")" = 200 ] || fail "$base_url$zip_path is not a direct 200"
sums="$(curl -fsS --max-time 20 "$base_url/downloads/SHA256SUMS.txt")" || sums=""
published="$(printf '%s\n' "$sums" | awk '$2 == "SonosTabAudio-macOS.zip" { print $1 }')"
served_sum="$(curl -fsS --max-time 60 "$base_url$zip_path" | sha256_of)" || served_sum=""
[ -n "$published" ] && [ "$served_sum" = "$published" ] || fail "$zip_path sha256 '$served_sum' does not match SHA256SUMS.txt '$published'"
download_page="$(curl -fsS --max-time 20 "$base_url/download")" || download_page=""
case "$download_page" in
  *"href=\"$zip_path\""*) ;;
  *) fail "$base_url/download does not link $zip_path on its own origin" ;;
esac
if [ -n "$published" ]; then
  case "$download_page" in *"$published"*) ;; *) fail "$base_url/download does not show the published sha256" ;; esac
fi
if [ -n "$dist_dir" ]; then
  [ "$served_sum" = "$(sha256_of < "$dist_dir$zip_path")" ] || fail "$zip_path differs from $dist_dir$zip_path"
fi

# 7. build.json names the same build as the pages.
build_json="$(curl -fsS --max-time 20 "$base_url/build.json")" || build_json=""
commit="$(printf '%s\n' "$root_identity" | sed -n 's/^commit=//p')"
case "$build_json" in
  *"\"commit\": \"$commit\""*) ;;
  *) fail "$base_url/build.json does not name commit $commit" ;;
esac

# 8. The headers file is configuration, never served as content.
headers_body="$(curl -sS --max-time 20 "$base_url/_headers")" || headers_body=""
case "$headers_body" in
  *'X-Frame-Options: DENY'*) fail "$base_url/_headers is served as a file" ;;
esac

if [ "$failures" -gt 0 ]; then
  echo "$failures check(s) failed for $base_url" >&2
  exit 1
fi
echo "All static-site checks passed for $base_url"

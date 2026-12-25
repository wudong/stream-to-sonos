# Platform packaging notes (investigation only)

Answers to the owner's questions about Windows/Linux packages and shipping the
companion as a `uv` script. The Windows/Linux and uv ideas here are investigation
only and not implemented; the macOS helper-only `--store` mode for the Chrome
Web Store submission is implemented in this PR.

## What is built and shipped per OS today

| OS | Extension | Companion helper | Package | Source |
| --- | --- | --- | --- | --- |
| macOS (Apple Silicon / Intel) | Included in the companion ZIP; loaded unpacked in development, or installed from the Chrome Web Store with helper-only `--store` mode | `helper/host.py` run by system Python 3.8+ | `SonosTabAudio-macOS.zip` from this repo's site: plain scripts, extension, helper, README, LICENSE; unsigned and not notarized | `site/scripts/package-downloads.sh`, `scripts/install-mac.sh` |
| Windows x64 | Upstream's older extension, loaded unpacked | Upstream standalone `sonos-host.exe` built with PyInstaller (embedded Python) + bundled pinned FFmpeg 8.1.3 LGPL build with `libmp3lame`, sources and licenses | Upstream `Stream-to-Sonos-Setup.exe` (Inno Setup, per-user, HKCU native-host registry key) and `stream-to-sonos-windows-x64.zip`, v0.1.0 | `M-Tjalf-K/stream-free-to-sonos`; **not built or shipped by this repo** |
| Linux | None from upstream or this repo | `helper/host.py` is portable Python stdlib and mostly works, but there is no installer, native-host registration, packaging or tested support | Nothing | — |

What macOS ships is deliberately dependency-light: no bundled Python or FFmpeg,
no compiled binary, user installs Python and FFmpeg via Homebrew, install script
copies helper files (and, in development mode, the extension) to
`~/Library/Application Support/SonosTabAudio` and writes
`~/Library/Application Support/Google/Chrome/NativeMessagingHosts/de.local.sonos.json`.
This is why the site can honestly say the package is unsigned scripts rather than
an app that Gatekeeper would quarantine.

Why Windows and Linux are missing here:

- The upstream import (`UPSTREAM.md`) intentionally took only `extension/`,
  `helper/`, `tests/` and docs. Upstream's Windows build/install files
  (`scripts/build.ps1`, `install.ps1`, `uninstall.ps1`, `package.py`, `setup.iss`,
  `build-ffmpeg.sh`, `prepare-ffmpeg.py`, `requirements-build.txt`) were not
  copied, and the repo's installer was written only for macOS (`Darwin` check,
  Homebrew paths, `~/Library` locations, shell launcher).
- Windows needs `sonos-host.exe` (PyInstaller onedir + embedded Python) because
  typical Windows users do not have Python; upstream's `install.ps1` also checks
  the standalone helper, bundles FFmpeg, registers a `HKCU:\Software\Google\Chrome\NativeMessagingHosts\de.local.sonos`
  registry value and writes `config.json`/manifest. That is a real build
  pipeline, not just a copy of the script.
- Linux has no equivalent upstream work at all, and Chrome's native-host path
  (`~/.config/google-chrome/NativeMessagingHosts/`) is a different registration
  target; desktop expectations vary by distribution.

## Can we build Windows/Linux packages ourselves?

**Yes, technically.** The helper is already cross-platform in several places:
`os.name == "nt"` selects binary stdin/stdout and `ffmpeg.exe`; Windows network
interfaces are resolved through `getaddrinfo`; POSIX has the default-route UDP
fallback and `/sbin/ifconfig` (on Linux `ifconfig` may be absent, but the UDP
route fallback still gives the primary address). The extension is OS-neutral.

### Windows

1. Vendor/adapt upstream's MIT-licensed Windows scripts into this repo (or
   reference them): PyInstaller onedir `sonos-host.exe`, a bundled FFmpeg build
   with `libmp3lame` and license/source files, `install.ps1`/`uninstall.ps1`,
   Inno Setup `setup.iss`, and `package.py`.
2. Build the pinned FFmpeg binary in CI (upstream uses MSYS2 + a pinned LGPL
   8.1.3 build and ships `ffmpeg-sources.zip` + licenses) or reuse a pinned
   upstream build with its checksum/license files. Bundling FFmpeg brings LGPL
   compliance obligations (licenses and source availability), which upstream
   already solves.
3. Add a GitHub Actions `windows-latest` job: install 64-bit Python 3.12+,
   `pip install -r requirements-build.txt` (PyInstaller pinned), build
   `sonos-host.exe`, run `--self-test`, copy extension/scripts, run Windows
   `test_host.py`/`test_groups.py`, package the ZIP, run Inno Setup 6 to build
   `Setup.exe`, verify contents, upload artifacts/release.
4. Smoke-test `install.ps1` with a temporary `LOCALAPPDATA`/registry hive in CI;
   the upstream repo already has `tests/installer_smoke.py` and
   `tests/test_packaged.py` ideas to port. GitHub runners cannot do real Sonos
   playback (no multicast speaker on the runner network) or test Chrome's
   native-messaging handshake/UI end to end; that needs a real Windows machine
   with a Sonos speaker for a manual pass. `--self-test` and mocked tests catch a
   lot of breakage but not firewall prompts or Chrome registry discovery.

### Linux

1. Add `scripts/install-linux.sh`/`uninstall-linux.sh`: check `python3` ≥ 3.8
   and `ffmpeg` with `libmp3lame` (apt/dnf/pacman package names), copy helper to
   `~/.local/share/SonosTabAudio` (or similar), write an executable launcher,
   write `~/.config/google-chrome/NativeMessagingHosts/de.local.sonos.json`
   (and document Chromium/Chrome Beta paths), and register only this extension
   origin.
2. Package as a tarball with install script (simplest, matches macOS) or a
   bundled PyInstaller/static-FFmpeg build for distros without Python/FFmpeg.
   A `.deb`/AppImage is extra work and each distro has different Chrome/Chromium
   native-host paths.
3. CI can test the script in a temp `HOME` on `ubuntu-latest`, run the Python
   tests and `--self-test`, and verify the native-host manifest; real Chrome
   discovery/playback and firewall behavior still need manual testing on a
   desktop distribution. No code signing is standard on Linux beyond optional
   GPG checksums.

### Code signing and installer limits

- **macOS:** current ZIP is unsigned scripts; no signing to do for a plain zip.
  A future `.pkg`/`.app` wrapper would need an Apple Developer Program membership,
  Developer ID certificate and notarization in CI; until then users must approve
  the `.command`/use Terminal as the site documents.
- **Windows:** unsigned `sonos-host.exe`/`Setup.exe` will trigger SmartScreen
  reputation warnings. Authenticode signing needs a code-signing certificate
  (OV/EV or a cloud signing service) whose identity validation takes time and
  costs money, plus CI secrets and `signtool`; third-party FFmpeg would also be
  unsigned. Signing improves trust but is not required to build a working zip;
  it is a distribution decision, not an engineering blocker.
- **Testing limits for all three OSes:** CI runners have no real Sonos speakers
  on a LAN, no Chrome GUI/native-messaging install by a human, and no OS
  firewall/mDNS/multicast edge cases. Automated tests cover Python logic, FFmpeg
  framing, package contents and install scripts; final release QA needs at least
  one physical machine per OS with a speaker (Windows also a standard user with
  no Python; Linux one target distro).

### Effort estimate

- **Windows package in CI:** roughly **1–2 engineering days** to port upstream
  scripts/FFmpeg/Inno Setup and wire the `windows-latest` job, plus **0.5 day**
  of manual Windows + Sonos QA. Signing adds **1–2 days plus certificate
  purchase/validation wait** if wanted; can be deferred with a SmartScreen
  warning disclosure.
- **Linux package:** roughly **0.5–1 engineering day** for script/tarball/install
  tests (more if bundling Python/FFmpeg or building `.deb`/AppImage), plus
  **0.5–1 day** manual desktop/Chrome QA on a chosen distro.
- **Porting the latest extension/helper to Windows** is included in the Windows
  package work; today Windows users get upstream v0.1.0, which lacks the newer
  popup, remembered room/volume, latency and media-check changes.

### Recommendation

1. Publish the Chrome Web Store listing for the existing macOS extension first;
   Windows/Linux packaging should not block it (the listing says macOS only).
2. For **Windows**, build our own package after the store submission if Windows
   usage matters: the upstream scripts give a proven blueprint, and it gives
   Windows users the same current extension as macOS. Reuse the upstream pinned
   FFmpeg approach and run the build in a GitHub Actions `windows-latest` matrix
   job; ship unsigned first with a clear SmartScreen note unless signing budget
   exists. Keep the upstream link as a stopgap until then.
3. For **Linux**, treat it as a lightweight script package later: add an
   installer/native-host registration, require system `python3`/`ffmpeg`, test
   on Ubuntu (and ideally one more distro), and say clearly it is community
   tested. Do not bundle an AppImage/.deb in the first pass.
4. Use a GitHub Actions matrix (`macos-latest`, `windows-latest`, `ubuntu-latest`)
   only for build/tests/artifacts; keep real Sonos smoke tests manual.

## Could the companion ship as a `uv` script (PEP 723 / `uv run`)?

The helper itself is pure Python standard library, so in principle:

```sh
uv run helper/host.py
```

or a PEP 723 `# /// script` header with `requires-python = ">=3.8"` and no
dependencies would run it via uv on macOS, Windows and Linux, downloading a
Python runtime if needed. That solves only "user has no Python", and it does not
solve the things that actually block packaging:

- **No dependency to manage:** PEP 723 is for declaring dependencies; the helper
  has none. FFmpeg is a separate native binary, not a Python package. uv cannot
  supply it. To remove the FFmpeg requirement you would add a PyPI package such
  as `imageio-ffmpeg`/`static-ffmpeg`, which downloads a large third-party FFmpeg
  wheel, must be verified to include `libmp3lame`, adds LGPL/GPL license and
  source-offer obligations, and changes `host.py`'s FFmpeg discovery. That adds
  supply-chain, offline and review complexity.
- **Native Messaging still needs a registered launcher and manifest:** Chrome
  does not start `uv run host.py` from a manifest path with arguments. It starts
  a single absolute executable path and speaks length-prefixed JSON on
  stdin/stdout. You would need a per-OS wrapper (shell script on macOS/Linux that
  `exec`s uv by absolute path, or a `.cmd`/small `.exe` launcher on Windows) plus
  a native-host manifest written to `~/Library/...`, `~/.config/google-chrome/...`
  or the Windows registry. So the installer, uninstaller, origin allowlist and
  path handling remain; uv only replaces the Python interpreter install.
- **Chrome's environment and first-run behavior:** Chrome launches native hosts
  with a minimal environment, so `uv` must be installed and located by absolute
  path; it is not preinstalled on macOS/Windows/Linux. The first run may fetch
  Python/uv metadata, write caches and print to stderr, adding latency and a
  network dependency at Chrome's request; the extension opens a second native
  host for quick refresh, so multiple uv startups can occur. This is worse than
  a bundled helper for reliability and startup latency.
- **Auto-start / firewall / platform registration:** none of these are helped.
  Chrome starts the helper on demand (no login autostart is needed anyway);
  Windows/Linux firewall prompts for the helper binary or its wrapper remain,
  and macOS Local Network permission is granted to Chrome/the host process.
  Linux still needs its native-host path; Windows still needs registry setup.
- **Chrome Web Store review:** the extension package would be unchanged (no
  remote code), but a companion that fetches Python/packages on first run is a
  harder story for review and for users who expect local-only software. A
  single-file bundled helper (PyInstaller, like upstream Windows) is more
  predictable.

**Recommendation: do not use uv as the primary user shipping mechanism.** It is
fine for development (`uv run...` for contributors) and as an optional install
path for developer-oriented macOS/Linux users, but it still requires per-OS
registration/installer work and does not solve FFmpeg, native messaging, firewall
or code signing. The lower-effort path is:

- **macOS:** keep the current script package (optionally add bundled Python /
  notarized pkg later).
- **Windows:** reuse upstream's PyInstaller + bundled FFmpeg + Inno Setup model
  in a GitHub Actions job; end users need neither Python nor uv.
- **Linux:** shell installer using system Python/FFmpeg (or bundled binary if
  demand justifies it).

Trying to make uv the only cross-platform package would cost roughly the same
installer/wrapper effort plus new FFmpeg-via-wheel and runtime-download risks,
for no net simplification.

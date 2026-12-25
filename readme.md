# Stream to Sonos — macOS

Streams the audio of a Chrome tab to Sonos speakers on your local network: YouTube, podcasts, live streams. No Sonos login, cloud server, or telemetry. Supports rooms and groups, volume control, and group management.

This is an unofficial, community-style macOS port of [M-Tjalf-K/stream-free-to-sonos](https://github.com/M-Tjalf-K/stream-free-to-sonos) (MIT). Upstream officially supports Windows only and ships a Windows installer, which is not included or changed here — use the upstream repository on Windows. See [UPSTREAM.md](UPSTREAM.md) for what was imported. This port adds a macOS installer, helper portability fixes and a redesigned Chrome popup.

<img src="docs/images/stream-to-sonos.png" width="384" alt="Stream to Sonos with the Living Room and Kitchen group selected at 38% volume">

Website with downloads, a walkthrough and a comparison: <https://stream-to-sonos.graceliu.uk> (source in [`site/`](site/)). Source: <https://github.com/wudong/stream-to-sonos>.

## Repository layout

Everything lives in this one repository.

| Path | Contents |
| --- | --- |
| [`extension/`](extension/) | The Chrome extension (Manifest V3), loaded unpacked |
| [`helper/host.py`](helper/host.py) | The local Native Messaging helper (Python standard library, runs FFmpeg) |
| [`scripts/`](scripts/) | macOS installer and uninstaller |
| [`tests/`](tests/) | Helper and extension tests |
| [`site/`](site/) | The public static website and the packaged macOS download ([site/README.md](site/README.md)) |
| [`.github/workflows/deploy.yml`](.github/workflows/deploy.yml) | Builds, tests and deploys the site to Cloudflare |
| [`deployment.md`](deployment.md) | Deployment runbook for the site |
| [`UPSTREAM.md`](UPSTREAM.md), [`LICENSE`](LICENSE) | Upstream attribution and the MIT license |

## Requirements

- macOS (developed on Apple Silicon) with Google Chrome 116 or later
- Python 3.8 or later and FFmpeg with the LAME MP3 encoder: `brew install python ffmpeg`
- The Mac and the Sonos devices on the same local network, with UPnP enabled in Sonos

Unlike the Windows setup, nothing is bundled: the helper runs with your installed Python (standard library only) and FFmpeg.

## Installation

1. In Terminal, from this folder:

   ```sh
   ./scripts/install-mac.sh
   ```

   No `sudo` is needed. The script checks Python and FFmpeg, copies the helper and the extension to `~/Library/Application Support/SonosTabAudio/`, and registers the Native Messaging host for Google Chrome at `~/Library/Application Support/Google/Chrome/NativeMessagingHosts/de.local.sonos.json`. To pick specific binaries: `PYTHON=/path/python3 FFMPEG=/path/ffmpeg ./scripts/install-mac.sh`.
2. Open `chrome://extensions` in Chrome and enable **Developer mode**.
3. Click **Load unpacked** and select the installed extension folder. In the file dialog, press Cmd+Shift+G and paste:

   ```text
   ~/Library/Application Support/SonosTabAudio/extension
   ```

4. Optionally pin the extension in Chrome's extensions menu.

The script does not install or enable the extension in Chrome; step 3 is manual. Keep the installed folder in place: Chrome reads the extension from it.

**Chrome Web Store installs (helper-only mode).** Once the extension is installed from the Chrome Web Store, install only the helper so Chrome keeps updating the store extension:

```sh
./scripts/install-mac.sh --store
```

This skips copying the extension and does not print the Load unpacked steps above. If the Chrome Web Store assigned an item ID that differs from the manifest-key ID (`dpdoiohoioboehbhnnkoogibhgiikigd`), pass it with `--store-extension-id <item-id>`; the helper then allows both the development and store extension origins. Without `--store` (or explicitly with `--unpacked`) the script keeps the development flow above and copies the extension. The alias `--helper-only` is equivalent to `--store`.

**Network prompts.** Chrome starts the helper, so macOS may ask whether *Google Chrome* may find devices on your local network; allow it (System Settings > Privacy & Security > Local Network). If the macOS firewall is on, allow incoming connections for Python when asked — the Sonos speaker fetches the audio stream from your Mac.

**Updating.** Stop streaming, pull the new version, run `./scripts/install-mac.sh` again, then click **Reload** for the extension at `chrome://extensions`. Rerunning is safe and keeps previously discovered device addresses. Run it again as well if Homebrew moves Python or FFmpeg.

## Usage

1. Open a tab with audio and start playback.
2. Open **Stream to Sonos** and choose a room or group. Discovery runs automatically when the list is empty. Click **Find devices** to refresh it.
3. Click **Play on Sonos**. You can then close the popup. The button is available when the tab contains a video or audio player (paused counts) or is already playing sound.
4. Click **Stop streaming** to end streaming and restore local audio playback.

The room list is remembered, so the popup shows your rooms and groups immediately on every tab, also after Chrome restarts. Each time it opens (at most every 15 seconds) the list is checked again in the background and updated if rooms, groups or volumes changed; your selection is kept. If the speakers do not answer, the last known rooms stay listed and the status says so; a list that has not been confirmed for a day is then dropped. **Find devices** always runs a full search.

**Play on Sonos** is disabled, with a short explanation below it, when the current page has no video or audio element and the tab is silent. Pages Chrome does not let extensions look into (`chrome://` pages, the Chrome Web Store, the PDF viewer) and players embedded from another site cannot be checked; there the button becomes available as soon as the tab plays sound. The check uses only the access Chrome grants to the tab you opened the popup on, and reads nothing but whether a player exists.

The popup remembers your last selected room or group and reopens with it instead of the first device. It is found again by address, or by name if its address changed; if it is not on the network, the first device is selected and your saved choice is kept for later. A volume you set with the slider is remembered per room or group. That saved volume is shown while nothing is streaming and is set on Sonos when you click **Play on Sonos**; merely opening the popup or switching rooms never changes a speaker's volume. While streaming, the slider shows the volume Sonos reported. A room's saved volume is not reused for a group formed around it. These choices and the remembered room list (names, local addresses, volumes) are stored only in Chrome's local extension storage.

Click the speaker icon beside **Volume** to set the selected room or group to zero. Click again to restore its previous slider level, even after closing and reopening the popup. This changes the Sonos volume immediately, including when other audio is playing. If the volume was already zero, use the slider to choose a level.

While streaming, the popup shows the original tab title and destination even when opened from another tab. The title is a snapshot taken at startup and stays in extension memory only until playback ends. If playback fails, reopen the popup on the same tab with the same room selected and click **Retry playback**. Starting from another tab plays that tab instead.

The flag icon in the top-right corner switches between English and Deutsch. If automatic discovery finds no devices, enter a Sonos device's IP address manually; verified devices are remembered locally.

To manage groups, stop streaming, find devices, and open **Manage groups**: choose a main room, check the rooms that should play together, and click **Apply group**, or use **Dissolve group**. Stereo pairs and surround systems are treated as single rooms. Group changes can interrupt music already playing on Sonos.

## Limitations

- Sonos buffers audio, so there is a delay of a few seconds; lip-synced video is not guaranteed. The extension and helper themselves add about 0.1–0.2 s (`python3 scripts/bench-latency.py` measures it without a speaker).
- Chrome, the source tab, and the Mac must keep running. All audio of the tab is streamed, including advertisements.
- One source and one room or existing group at a time. DRM-protected content is not guaranteed to work.
- Guest Wi-Fi, client isolation, VPNs, or firewall rules can block discovery or playback. Sonos UPnP is not an officially supported interface; firmware updates may break it.
- Only Google Chrome is registered (not Chromium, Brave, or Edge).

## Privacy

The helper talks only to private IPv4 addresses on your network (SSDP discovery and Sonos UPnP on port 1400) and to the extension over Native Messaging and `127.0.0.1`. It serves the MP3 stream only to the selected Sonos coordinator. There is no account, cloud service, or telemetry, and no third-party Python package.

## Uninstallation

Stop streaming, remove the extension at `chrome://extensions`, then run:

```sh
./scripts/uninstall-mac.sh
```

It removes only `~/Library/Application Support/SonosTabAudio` and the `de.local.sonos.json` registration created by the installer.

## Development

```sh
python3 -m unittest discover -s tests -v
node --test tests/test_extension.cjs
```

Chrome Web Store release preparation (not yet submitted or listed) lives in
[`chrome-web-store/`](chrome-web-store/README.md): policy audit, listing text and
privacy answers, icons/screenshots, the privacy policy page and
`scripts/package-extension.sh` to build the upload ZIP.

The website has its own build and tests (Node 20 or later, no dependencies):

```sh
cd site && npm test
```

See [site/README.md](site/README.md) for the site and [deployment.md](deployment.md) for how it is published.

Changes relative to upstream include the extension UI, playback state and local preferences, tests, macOS scripts, and cross-platform FFmpeg lookup and network-interface enumeration in `helper/host.py`.

## License

[MIT](LICENSE), copyright M-Tjalf-K (upstream). FFmpeg and LAME are not distributed with this port; your installed copies keep their own licenses.

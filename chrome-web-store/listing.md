# Chrome Web Store listing and privacy fields

Copy-paste fields for the Chrome Web Store Developer Dashboard. This is prepared
for version **0.2.0** of the extension and assumes the privacy policy page from
this branch is live at `https://stream-to-sonos.graceliu.uk/privacy` (merge and
deploy first).

## Store listing tab

| Field | Value |
| --- | --- |
| Item name | `Stream to Sonos` |
| Summary (manifest `description`, 85/132 chars) | `Stream tab audio locally to Sonos. No account or cloud. English and German interface.` |
| Category | **Tools** (alternative: Entertainment) |
| Language | **English** (the extension UI also switches to German internally; there is no `_locales/` directory, so only the English store listing is supplied) |
| Homepage URL | `https://stream-to-sonos.graceliu.uk/` |
| Support URL | `https://stream-to-sonos.graceliu.uk/download#support` |
| Privacy policy URL | `https://stream-to-sonos.graceliu.uk/privacy` |
| Expected item ID | `dpdoiohoioboehbhnnkoogibhgiikigd` (derived from manifest `key`; verify on the Package tab; if the dashboard assigns a different ID, pass it to the helper installer with `--store-extension-id <id>` or align the manifest key as described in `README.md`) |
| Store icon | `chrome-web-store/assets/icon-128.png` (same 128×128 PNG as `extension/icons/128.png` in the ZIP) |
| Screenshots | `chrome-web-store/assets/screenshots/01-rooms-and-groups.png`, `02-local-streaming.png`, `03-english-and-german.png` — all 1280×800 PNG |
| Small promo tile (optional) | `chrome-web-store/assets/promo-440x280.png` — 440×280 PNG, no text |
| Marquee promo tile | Not supplied (optional; can be added later) |
| YouTube video | Not supplied |
| Content rating / mature content | No mature content |
| In-app purchases / paid features | None; free, MIT-licensed |
| Official URL / verified publisher | Optional; requires Google Search Console verification of `stream-to-sonos.graceliu.uk` and dashboard selection |

### Detailed description

```text
Stream the audio of a Chrome tab to your speakers over your home network.

Choose a room or an existing group in the popup and press Play on Sonos. The audio travels directly from your computer to the speaker you selected. No account, no cloud relay and no telemetry.

WHAT IT DOES
• Capture the audio of the tab you are listening to and play it on one room or existing group.
• Find speakers on your local network automatically, or enter a speaker IP address manually.
• Control volume and mute from the popup; the last room or group and its volume are remembered.
• Form or dissolve groups from the popup when you are not streaming.
• Use the interface in English or German.

SETUP (macOS)
This extension needs a free companion helper on the same computer. Chrome extensions cannot open UDP sockets or serve an incoming audio stream, so the helper handles discovery, MP3 encoding with FFmpeg and the stream your speaker fetches. Full setup details are at https://stream-to-sonos.graceliu.uk/download#store (website: https://stream-to-sonos.graceliu.uk). Install Python 3.8+ and FFmpeg (for example with Homebrew), download the macOS helper, and run bash scripts/install-mac.sh --store to install only the helper. The extension talks to the helper only on your own computer. If the helper is missing or not connected, the popup links to the setup guide. Windows and Linux are not supported by this package.

LIMITATIONS
• Speakers buffer streams, so sound arrives a few seconds after the video; lip sync is not guaranteed.
• Keep Chrome, the source tab and your computer running while streaming. Closing the source tab stops playback.
• All audio from the tab is streamed, including advertisements.
• One tab to one room or existing group at a time. DRM-protected audio may not work.
• Local control uses UPnP, which is not an officially supported speaker interface and may change with firmware updates.

PRIVACY
No account, analytics or telemetry. Audio and preferences stay on your computer and local network. Privacy policy: https://stream-to-sonos.graceliu.uk/privacy

Stream to Sonos is an independent open-source project under the MIT license. It is not affiliated with, endorsed by or sponsored by Sonos, Inc. or Google LLC. Sonos, Chrome and other product names are trademarks of their respective owners.
```

Do not add competitor names, superlatives, anonymous testimonials or repeated
keyword lists; the Listing Requirements policy prohibits them.

## Privacy tab

### Single purpose description

```text
Stream the audio of the active Chrome tab to Sonos rooms and groups on the local network, with the room/group, volume, mute and grouping controls needed for that purpose.
```

### Permission justifications

Paste each into the matching permission field. Keep the wording factual; it must
match the code and the privacy policy.

**`activeTab`**

```text
Grants temporary access to the active tab only after the user clicks the extension, so the popup can read that tab's title and check whether the page contains a media player. It is not used for passive access to tabs or browsing history.
```

**`scripting`**

```text
Runs one self-contained function in the active tab (only after the user opens the popup) that checks whether the page contains a playable video or audio element. It returns only a true/false answer; no page text, DOM content, URL or form data is read, stored or transmitted.
```

**`tabCapture`**

```text
Captures the audio of the active tab only after the user clicks "Play on Sonos". It captures tab audio, not the screen, and only for the tab the user chose to stream. A per-stream random session token authenticates uploads to the local helper.
```

**`offscreen`**

```text
Manifest V3 service workers cannot use the Web Audio API. A hidden offscreen document runs an AudioWorklet that reads the captured tab audio and uploads it to the local helper on 127.0.0.1. Nothing is recorded or kept.
```

**`nativeMessaging`**

```text
Starts and communicates with the user's separately installed local helper (native host name de.local.sonos). The helper discovers Sonos rooms on the LAN, encodes audio with FFmpeg and serves the stream to the selected speaker. The native messaging manifest allows only this extension's origin (the manifest-key development ID and, if different, the Chrome Web Store item ID). The extension does not fetch remote code.
```

**`storage`**

```text
Stores the user's selected room or group, saved per-room volume, language choice and remembered room list (names, local addresses, volumes) in chrome.storage.local only. Nothing is synced or sent off the device.
```

**Host permission `http://127.0.0.1/*`**

```text
The offscreen extension page uploads captured PCM audio to the local helper's temporary HTTP server on loopback (127.0.0.1), using a random session token supplied over Native Messaging. The permission is restricted to loopback; the extension requests no other host permissions and cannot access websites.
```

### Data use answers

The dashboard labels can change slightly; choose the closest match and make the
answers consistent with the privacy policy. Our assessment of what the code
handles:

| Dashboard data category | Answer | Reason |
| --- | --- | --- |
| Website content | **Select** | The extension reads the active tab's title, checks for the presence of media elements (boolean) and handles the tab's audio locally when the user starts streaming. This is local handling, not collection on a server. |
| Personally identifiable information | No | No names, email, identifiers or account data. Room names/IPs are local device data stored only on the user's computer; no user identity is collected. |
| Health information | No | Not accessed. |
| Financial and payment information | No | Not accessed; no payments. |
| Authentication information | No | No Sonos login, passwords, tokens or cookies accessed. |
| Personal communications | No | The extension does not access email, chat, messages or communications accounts; it captures tab audio only when the user explicitly starts streaming. |
| Location | No | No geolocation permission or location lookup. LAN addresses are used only locally for discovery. |
| Web history | No | No `tabs` permission, no history API, no URL/domain logging. Only the active tab's title is read after the user opens the popup. |
| User activity | No | No analytics, click tracking, keystroke monitoring or usage reporting. |

If the dashboard treats "collection" strictly as transmission off the device
and lets you select no categories, you may leave the category unchecked, but the
privacy policy must still describe the local handling above; selecting **Website
content** is the conservative, accurate disclosure for the data the extension
handles locally. All Limited Use certifications are true:

- **Do not use or transfer user data for purposes unrelated to the item's single
  purpose:** yes / certify.
- **Do not use or transfer user data to determine creditworthiness or for
  lending purposes:** yes / certify.
- **Do not sell or transfer user data to third parties, outside of the approved
  use cases:** yes / certify.
- No data is transferred to the developer or any third party; audio goes only to
  the user's local helper and chosen Sonos speaker on the LAN.

The privacy policy carries the required affirmative statement: “The use of information received from Google APIs will adhere to the Chrome Web Store User Data Policy, including the Limited Use requirements.”

**Privacy policy URL:** `https://stream-to-sonos.graceliu.uk/privacy`

**Remote code:** **No.** All extension JavaScript, HTML, CSS and assets are in
the uploaded package. There is no `eval`, remote script, remote configuration
logic or fetched WASM. The local helper is a separately installed native program
started through Chrome's Native Messaging API; it is not downloaded or executed
by the extension package.

**Data retention:** No data on developer servers. Local data is removed by
removing the extension and running the helper uninstaller; covered in the privacy
policy.

## Test instructions tab

```text
Requirements: macOS, Google Chrome 116+, Python 3.8+, FFmpeg with libmp3lame, and a Sonos speaker on the same local network as the Mac. No account, password or paid credentials are needed. The extension needs the free local helper because Chrome extensions cannot open UDP sockets or serve an audio stream.

SET UP THE HELPER (ONCE)
1. Install Python and FFmpeg: brew install python ffmpeg
2. Download https://stream-to-sonos.graceliu.uk/downloads/SonosTabAudio-macOS.zip and unzip it.
3. In Terminal, from the unzipped folder run: bash scripts/install-mac.sh --store
   This helper-only mode installs only the helper to ~/Library/Application Support/SonosTabAudio, copies no extension files, and registers the native messaging host de.local.sonos for Chrome with no Load unpacked step. It does not need sudo. The store item is expected to use extension ID dpdoiohoioboehbhnnkoogibhgiikigd (derived from the manifest key). If the Chrome Web Store item ID shown on the Package tab is different, run instead: bash scripts/install-mac.sh --store --store-extension-id <ITEM_ID>; the helper then allows both the development and store IDs. Full setup details: https://stream-to-sonos.graceliu.uk/download#store
4. Allow Google Chrome local network access when macOS asks, and allow incoming connections for Python if the macOS firewall asks (the speaker connects back to the Mac to fetch the audio).

TEST THE EXTENSION
1. Open a tab playing audio or video (for example a YouTube video or radio stream), then click the Stream to Sonos toolbar icon.
2. The popup should list rooms/groups found on the LAN. If discovery is blocked, open "Add a device manually" and enter a Sonos IP address (for example 192.168.1.42).
3. Choose a room/group and click "Play on Sonos". The status should show streaming, the badge shows ON, and the speaker plays the tab audio. Volume, mute and Stop streaming work from the popup.
4. Open "Manage groups" while not streaming to see room checkboxes and Apply/Dissolve group controls. Switch language with the flag button (English/Deutsch).

WITHOUT HARDWARE
Without a Sonos speaker on the network, reviewers can still verify the popup UI, language switch, error states and that a missing helper reports "Local helper not found. Run the local setup first." Core playback needs a speaker. Helper source and full instructions: https://github.com/wudong/stream-to-sonos
```

## Distribution tab

- **Visibility:** start with **Private** (trusted testers) or **Unlisted** for a
  smoke test, then switch to **Public** when ready. All visibilities go through
  the same review.
- **Regions:** all regions (or restrict if desired).
- **Price / payments:** free; no in-app purchases; no physical address needed.
- **Deferred publishing:** optional; the confirmation dialog lets you choose not
  to publish automatically after approval (up to 30 days).

## Images

See [`assets/README.md`](assets/README.md). All screenshots are 1280×800 PNG
(square corners, full bleed), the store icon is 128×128 PNG, and the optional
small promo tile is 440×280 PNG. Screenshots were rendered from the real popup
files with sample room names and a sample tab title; no procedurally generated
fake UI is used.

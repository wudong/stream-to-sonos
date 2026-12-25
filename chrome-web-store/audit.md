# Chrome Web Store policy audit

Checked on **25 December 2026** against the current Chrome Web Store documentation
listed at the end. Scope: `extension/` at commit `1190da6` (version 0.2.0), plus the
macOS companion helper in `helper/` and `scripts/` where store policy touches the
extension's user experience.

## Verdict

The extension package itself is **manifest and code compliant**: Manifest V3, a
single narrow purpose, minimum read permissions, loopback-only host access,
readable unminified source and no remote code. The material review risks are not
in the package; they are that the extension **cannot work without a separately
installed local companion** and that **Chrome Web Store reviewers cannot exercise
the core feature without macOS, Python/FFmpeg and real Sonos hardware on the same
LAN**. Both need to be disclosed clearly in the listing and test instructions
(provided in [`listing.md`](listing.md)); a reviewer may still reject under the
Minimum Functionality or Quality Guidelines sections because the extension is
useless on its own. That is the main open risk for the owner to accept before
submitting.

## Manifest audit

| Item | Current value | Assessment |
| --- | --- | --- |
| `manifest_version` | `3` | Required for new items. Pass. |
| `name` | `Stream to Sonos` (15 chars) | Clear, descriptive, no Google mark. Pass. |
| `version` | `0.2.0` | Valid. Bump before every new upload; each upload must be larger. |
| `description` | `Stream tab audio locally to Sonos. No account or cloud. English and German interface.` (85 chars) | Under the 132-character limit, accurate. Pass. |
| `homepage_url` | `https://stream-to-sonos.graceliu.uk/` | Points to the project website with full setup details; matches the store listing Homepage URL. Pass. |
| `homepage_url` | `https://stream-to-sonos.graceliu.uk/` | Points to the project website with full setup details; matches the store listing Homepage URL. Pass. |
| `minimum_chrome_version` | `116` | Fine; uses MV3, offscreen documents, AudioWorklet, Native Messaging. |
| `icons` | 16, 32, 48, 128 PNG | Present and correct dimensions. The 128 icon fills the canvas as a rounded square; the image guide recommends 96x96 artwork inside 16px transparent padding. This is a design guideline, not a rejection rule; non-blocking. |
| `permissions` | `activeTab`, `scripting`, `tabCapture`, `offscreen`, `nativeMessaging`, `storage` | All are used and are the narrowest practical set. No `tabs`, `downloads`, `cookies`, `management`, `debugger`, `webRequest` or optional permissions. Pass. |
| `host_permissions` | `http://127.0.0.1/*` | Loopback only. Used by `offscreen.js` to upload captured audio to the local helper's transient HTTP server with a per-session token. No `<all_urls>`, no broad site access. Pass with justification. |
| `background` | `service_worker: worker.js` | MV3-compatible service worker. Pass. |
| `action` | popup `popup.html`, default icon/title | Standard action popup. Pass. |
| `key` | Public key present; derives extension ID `dpdoiohoioboehbhnnkoogibhgiikigd` | Keeps the unpacked/helper origin aligned with the store ID. Verify the Chrome Web Store item ID after upload; `scripts/install-mac.sh --store-extension-id <id>` adds a different dashboard item ID to both the native-host allowlist and helper config while keeping the manifest-key development ID. |
| Content scripts / web accessible resources / externally connectable / update_url | Absent | No page injection on ordinary browsing, no externally reachable messaging, no self-update. Good. |
| Inline scripts/styles or remote assets | None | `popup.html` and `offscreen.html` load only packaged scripts; SVGs are local. Pass. |

## Permissions and host-permission justifications

Full field-ready text is in [`listing.md`](listing.md#permission-justifications).

- **`activeTab`** — only on user invocation of the action; used to read the active
  tab's title and to grant temporary access for the media check and tab capture.
  No passive access to tabs or history.
- **`scripting`** — runs one self-contained function via
  `chrome.scripting.executeScript` on that active tab to return a boolean: does
  the page contain a playable `<video>`/`<audio>` element (including open shadow
  roots)? No page text, DOM content or URL is returned or stored.
- **`tabCapture`** — only after the user clicks **Play on Sonos**; captures the
  active tab's audio, not the screen or other tabs.
- **`offscreen`** — required because an MV3 service worker has no Web Audio API;
  creates one hidden document to run the AudioWorklet and upload chunks to the
  helper.
- **`nativeMessaging`** — the official Chrome mechanism for talking to the
  user-installed local helper `de.local.sonos`; Chrome restricts the helper to the
  extension origin in its native messaging manifest.
- **`storage`** — `chrome.storage.local` only: selected room/group, per-room volume,
  language and remembered room list. Nothing is synced.
- **`http://127.0.0.1/*`** — the offscreen page's only network destination is the
  helper on loopback. `host_permissions` is required for an extension page to
  `fetch()` that loopback URL. The helper binds only to loopback for uploads,
  requires the random session token, and accepts only the extension origin.

Policy references: Use of Permissions (narrowest access, no future-proofing),
Minimum Permission FAQ, Permission warning guidelines (`activeTab` shows no
warning; the loopback host permission may show a localhost warning).

## Remote code, readability, MV3

- **No remote code.** Search of `extension/` found no `eval`, `new Function`,
  `innerHTML` sinks, dynamic `import()`, remote script/CSS/font/image URLs or
  `<script src="http…">`. `offscreen.js`'s only `fetch` is to the helper session URL
  on `127.0.0.1`.
- The companion helper is **not fetched or executed by the extension package**;
  it is a separately installed local program started through Native Messaging.
  Its Python source and FFmpeg invocation are public in the repository. The
  extension does not download helper updates.
- **Readable code.** JS and Python are unminified and commented; no obfuscation.
  Reviewers can trace all logic in the ZIP. Pass.
- **MV3 requirements.** Logic is self-contained; no remote logic, interpreter or
  sandbox workaround. Pass.
- The local helper plus FFmpeg are separate native code and cannot be inspected in
  the extension ZIP. Expect reviewers to ask what `nativeMessaging` runs; the
  test instructions explain the helper and link the source.

## Single purpose and Minimum Functionality

- **Single purpose: pass.** One purpose: stream the active tab's audio to Sonos
  rooms/groups on the local network, with the controls needed for that (room/group
  selection, volume/mute, group management, remembering preferences). Group
  management and remembered room/volume are directly tied to that purpose, not
  unrelated features. The listing should state this clearly and not add unrelated
  selling points.
- **Minimum Functionality / Quality Guidelines: review risk.** The policies say
  not to post an extension whose single purpose is installing/launching another
  app, and cite functionality "not directly provided by the extension" as a
  violation. This extension is not merely a launcher—it owns the UI, media check,
  tab capture, audio capture and preferences—but the discovery, encoding and
  streaming that make it useful are done by a separately installed helper outside
  the Chrome Web Store package. Chrome Apps have an explicit "no local
  executable" rule; extensions do not, and Native Messaging is a documented
  extension API, so this is not an automatic violation. Reviewers may still
  question it, especially if they cannot run the helper. Mitigation:
  - Disclose the companion requirement prominently in the listing and the first
    paragraph of the long description (done in `listing.md`).
  - Provide complete reviewer setup and source link in Test instructions (done).
  - Expect a manual review; do not promise "works in one click".
  - If rejected on this point, options are: add an in-extension setup/onboarding
    link to the helper, ship a review-friendly demo/test mode, or reconsider
    distribution outside the store; do not argue with reviewers via a misleading
    listing.

## Local companion / native dependency

What users must install today (macOS only):

1. Python 3.8+ and FFmpeg with `libmp3lame` (e.g. `brew install python ffmpeg`).
2. The companion package from the site. For a store-installed extension, run
   `scripts/install-mac.sh --store` (alias `--helper-only`): it installs only
   `helper/host.py` to `~/Library/Application Support/SonosTabAudio/`, creates
   the launcher, writes `config.json` with an `origins` list, writes
   `~/Library/Application Support/Google/Chrome/NativeMessagingHosts/de.local.sonos.json`
   with `allowed_origins` matching that list, and prints no **Load unpacked**
   step. Default/`--unpacked` remains the development flow: it also copies the
   extension and prints the **Load unpacked** steps.
3. `--store-extension-id <32-letter id>` adds the Chrome Web Store item ID to
   `allowed_origins` and `config.json` when it differs from the manifest-key ID;
   the helper accepts either origin and validates uploads against the calling
   origin. Chrome 116+.
4. The site documents both install paths: `/download#store` and
   `/how-it-works#setup` explain helper-only `--store` setup with no unpacked
   extension copy for store users, while the development flow remains on
   `/download#macos`. The popup footer links to `/download#store` and shows a
   contextual setup link when the helper is missing or disconnected. After
   publication, add the live Chrome Web Store listing URL/badge/button to the
   site; do not add a store detail URL until the listing is public.

Policy effects:

- Native Messaging is allowed; the host manifest is user-written, restricted to
  this extension's origins (manifest-key ID and, if different, the store ID),
  and started by Chrome on demand. No login/autostart service is installed.
- The helper makes no internet requests. It talks to Chrome over stdio, to the
  extension on loopback, and to private IPv4 LAN addresses (SSDP/UPnP and the
  MP3 stream for the chosen speaker). Local extension↔native communication does
  not require encryption under the User Data FAQ; the speaker stream is plain
  HTTP on the LAN because Sonos fetches it that way. This is disclosed in the
  privacy policy.
- Because the extension handles local tab content, the privacy policy and the
  dashboard Data usage answers must match (see `listing.md`). Chrome Web Store
  policy requires disclosure even for data processed or stored locally.
- Platform scope is **macOS only**. The listing must say so; Windows currently
  points at the upstream project, Linux has no installer. Do not imply
  cross-platform support in the listing or screenshots.

## Other compliance checks

- **Privacy policy:** updated on the site at `/privacy` in this branch, including
  the required Limited Use affirmative statement, categories of data handled
  locally, permissions, storage/deletion, sharing, website hosting and contact.
  It only goes live after this PR is merged and deployed. The URL to enter in the
  dashboard is `https://stream-to-sonos.graceliu.uk/privacy`.
- **Listing metadata:** icon, at least one screenshot (three supplied at
  1280x800), long description, category, language, homepage, support URL and
  privacy URL are in [`listing.md`](listing.md). No testimonial, keyword stuffing
  or competitor reference.
- **Branding:** name/description do not use Google marks; footer/disclaimer notes
  independence from Sonos, Inc. and Google LLC. No Chrome Web Store badge is added
  to the site yet; if added later it must link to the live listing and be
  unmodified.
- **2-Step Verification:** required on the developer account before publishing or
  updating; owner action.
- **Website and extension links:** `extension/manifest.json` has
  `homepage_url: https://stream-to-sonos.graceliu.uk/`. The popup footer always
  links to `https://stream-to-sonos.graceliu.uk/download#store`, and shows a
  prominent setup-guide link when the helper is missing, disconnected, exited or
  timed out. The site `/download#store` section covers helper-only store setup
  (no **Load unpacked**) and `/download#support` is the store Support URL;
  `/how-it-works#setup`, the homepage FAQ and the comparison page are neutral
  about store availability. After publication, add the live store listing URL/
  badge/button; no "not in store" claims remain on the site.

## Blockers and owner actions

1. **Developer account prerequisites (owner only):** register at the Chrome Web
   Store Developer Dashboard, pay the one-time registration fee, enable 2-Step
   Verification, verify the contact email, set the publisher name. Do not share
   credentials with this worker.
2. **Merge this PR first** so the updated privacy policy is live and verified on
   production (the dashboard submission should not point at an unmerged preview).
3. **Reviewer hardware dependency:** no Sonos speaker or test mode is available to
   a reviewer by default. Strongly consider adding a short demo video link or a
   documented test setup; otherwise acceptance is at reviewer discretion.
4. **Store install flow:** fixed in this PR — helper-only `--store` mode skips
   the extension copy and prints no **Load unpacked** step, default/`--unpacked`
   keeps development, and `/download#store` plus `/how-it-works#setup` now
   document the store path. Remaining post-publish task: add the live store
   listing link/button/badge to the site.
5. **Verify the CWS item ID** matches `dpdoiohoioboehbhnnkoogibhgiikigd` after
   upload. If it differs, either pass `--store-extension-id <dashboard-id>` for
   local/reviewer testing (both origins are allowed) or align the manifest `key`
   with the dashboard public key, update `EXPECTED_ID`, bump the version and
   upload a new package; see `chrome-web-store/README.md`.
6. **Version/package:** rebuild the ZIP from the merged commit with
   `scripts/package-extension.sh`; bump `manifest.version` if any extension file
   changes after this audit.

## Documentation checked

Fetched live on 25 December 2026 from `developer.chrome.com` (dates are the
"Last updated" shown on each page):

- Program Policies (single page): https://developer.chrome.com/docs/webstore/program-policies/policies — 22 May 2025
- Quality Guidelines: https://developer.chrome.com/docs/webstore/program-policies/quality-guidelines — 10 July 2024
- Minimum Functionality: https://developer.chrome.com/docs/webstore/program-policies/minimum-functionality — 1 November 2022
- Privacy Policies: https://developer.chrome.com/docs/webstore/program-policies/privacy — 1 November 2022
- Limited Use: https://developer.chrome.com/docs/webstore/program-policies/limited-use — 1 November 2022
- Use of Permissions: https://developer.chrome.com/docs/webstore/program-policies/permissions — 1 November 2022
- Disclosure Requirements: https://developer.chrome.com/docs/webstore/program-policies/disclosure-requirements — 1 November 2022
- Handling Requirements: https://developer.chrome.com/docs/webstore/program-policies/data-handling — 1 November 2022
- User Data FAQ: https://developer.chrome.com/docs/webstore/program-policies/user-data-faq — 23 April 2016
- Deceptive Installation Tactics: https://developer.chrome.com/docs/webstore/program-policies/deceptive-installation-tactics — 10 July 2024
- Misleading or Unexpected Behavior: https://developer.chrome.com/docs/webstore/program-policies/unexpected-behavior — 1 November 2022
- Listing Requirements: https://developer.chrome.com/docs/webstore/program-policies/listing-requirements — 10 July 2024
- Code Readability: https://developer.chrome.com/docs/webstore/program-policies/code-readability — 1 November 2022
- MV3 Requirements: https://developer.chrome.com/docs/webstore/program-policies/mv3-requirements — 3 April 2024
- 2-Step Verification: https://developer.chrome.com/docs/webstore/program-policies/two-step-verification — 1 November 2022
- Prepare your extension: https://developer.chrome.com/docs/webstore/prepare — 16 October 2023
- Supplying Images: https://developer.chrome.com/docs/webstore/images — 11 June 2018
- Fill out the privacy fields: https://developer.chrome.com/docs/webstore/cws-dashboard-privacy — 12 June 2020
- Complete your listing: https://developer.chrome.com/docs/webstore/cws-dashboard-listing — 7 December 2020
- Set up distribution: https://developer.chrome.com/docs/webstore/cws-dashboard-distribution — 7 December 2020
- Test instructions: https://developer.chrome.com/docs/webstore/cws-dashboard-test-instructions — 16 May 2025
- Publish: https://developer.chrome.com/docs/webstore/publish — 28 February 2014
- Register developer account: https://developer.chrome.com/docs/webstore/register — 2 November 2026
- Set up developer account: https://developer.chrome.com/docs/webstore/set-up-account — 16 October 2023
- Review process: https://developer.chrome.com/docs/webstore/review-process
- Creating a great listing: https://developer.chrome.com/docs/webstore/best-listing — 2 August 2024
- Branding guidelines: https://developer.chrome.com/docs/webstore/branding — 11 June 2018
- Troubleshooting violations: https://developer.chrome.com/docs/webstore/troubleshooting — 12 December 2026
- Native messaging API: https://developer.chrome.com/docs/extensions/develop/concepts/native-messaging — 16 September 2026
- Manifest `key`: https://developer.chrome.com/docs/extensions/reference/manifest/key — 12 May 2013

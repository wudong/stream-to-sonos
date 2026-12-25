# Chrome Web Store publishing package

Everything needed to submit **Stream to Sonos 0.2.0** to the Chrome Web Store,
except the owner's dashboard actions (account, fee, declaration, upload, review).
Nothing here submits, signs in, pays or uses credentials.

The extension is not yet listed. The site still says "not in the Chrome Web
Store" on several pages; that copy stays true until the item is published and
must be updated after publication (see "After publishing").

## Files

| File | What it is |
| --- | --- |
| [`audit.md`](audit.md) | Manifest and policy audit: permissions, host permission, remote code, single purpose, companion/native dependency, review risks, blockers, docs checked |
| [`listing.md`](listing.md) | Copy-paste Store listing, single purpose, every permission justification, data-use answers, Limited Use certifications, test instructions, distribution settings |
| [`platform-packaging.md`](platform-packaging.md) | Investigation of Windows/Linux packages and shipping the companion as a `uv` script (owner questions; not implemented) |
| [`assets/icon-128.png`](assets/icon-128.png) | 128×128 PNG store icon (identical to `extension/icons/128.png`) |
| [`assets/screenshots/01-rooms-and-groups.png`](assets/screenshots/01-rooms-and-groups.png) | 1280×800 screenshot: room/group picker and connected state |
| [`assets/screenshots/02-local-streaming.png`](assets/screenshots/02-local-streaming.png) | 1280×800 screenshot: active streaming state (dark mode) |
| [`assets/screenshots/03-english-and-german.png`](assets/screenshots/03-english-and-german.png) | 1280×800 screenshot: German UI |
| [`assets/promo-440x280.png`](assets/promo-440x280.png) | Optional 440×280 small promo tile |
| [`assets/README.md`](assets/README.md) | Asset sizes and how the screenshots were produced |
| [`../site/src/pages/privacy.html`](../site/src/pages/privacy.html) | Updated privacy policy page; becomes `https://stream-to-sonos.graceliu.uk/privacy` after merge and deploy |
| [`../scripts/package-extension.sh`](../scripts/package-extension.sh) | Reproducible upload ZIP builder |

## Build the upload ZIP

On the commit to upload (after merging this PR):

```sh
bash scripts/package-extension.sh
# -> dist/chrome-web-store/stream-to-sonos-0.2.0.zip
#    dist/chrome-web-store/SHA256SUMS.txt
```

Optional arguments: `scripts/package-extension.sh [source-repo] [git-ref] [out-dir]`.
The script packages only committed files from `extension/` at that ref, puts
`manifest.json` at the ZIP root, validates the manifest and icons, rejects
forbidden files/symlinks, and writes a deterministic ZIP (same commit → same
bytes and SHA-256). It does not upload anything.

## Blockers and open risks

1. **Owner-only account setup:** Chrome Web Store developer registration, the
   one-time registration fee, 2-Step Verification, verified contact email and
   publisher name are all required before uploading/submitting. This worker did
   not sign in, pay or create anything.
2. **Privacy policy must be live first:** merge this PR so the updated
   `/privacy` page is deployed and verified; use
   `https://stream-to-sonos.graceliu.uk/privacy` in the dashboard.
3. **Extension needs the separate macOS helper:** reviewers must install it
   manually; without a Sonos speaker they cannot verify playback. This is the
   main review risk (see `audit.md`). The listing and test instructions disclose
   it; consider adding a demo video link before submitting.
4. **Installer store mode and website setup (fixed in this PR):**
   `scripts/install-mac.sh --store` (alias `--helper-only`) installs only the
   helper, copies no extension files and prints no **Load unpacked** steps;
   default/`--unpacked` remains the development flow. The site now documents
   helper-only store setup on `/download#store`, `/how-it-works#setup` and the
   homepage FAQ, with a visible popup link to `/download#store` and a contextual
   setup link when the helper is missing or disconnected. What remains after
   publication is adding the live Chrome Web Store listing URL/badge and CTA on
   the site; do not add a store detail URL until the listing is public.
5. **Store item ID (handled in this PR; verify after upload):** the manifest
   `key` yields expected item ID `dpdoiohoioboehbhnnkoogibhgiikigd`; the helper
   installer allows that ID and, with `--store-extension-id <id>`, a different
   Chrome Web Store item ID as well. If the dashboard assigns a different item
   ID, follow "If the store item ID differs from the manifest key" below before
   publishing.
6. **Post-publish links:** the site no longer claims the extension is absent
   from the store and already explains both store helper-only and development
   unpacked installs. Once the listing is public, add the store URL/button/badge
   (follow Google's branding rules) where the site points users to it and verify
   the links resolve.
7. **Package changes:** if any extension file changes after this audit, bump
   `manifest.version`, rebuild the ZIP and rerun tests before uploading.

## If the store item ID differs from the manifest key

The native host now allows multiple origins (`config.json` stores an `origins`
list and the native messaging manifest lists all of them), so the development
and store IDs can coexist. After **Add new item**, read the **Item ID** on the
**Package** tab. If it equals `dpdoiohoioboehbhnnkoogibhgiikigd`, nothing else is
needed.

If it is different, choose one of these:

- **Preferred — align the IDs:** on the Package tab click **View public key**,
  copy the single-line key, and replace `"key"` in `extension/manifest.json`
  with it. Update `EXPECTED_ID` in `scripts/install-mac.sh` to the new ID (the
  installer prints the actual ID if the check fails; update the ID in tests/
  docs too), bump `manifest.version`, rebuild with
  `bash scripts/package-extension.sh`, and upload the new ZIP (cancel any
  pending review first if needed). Then `bash scripts/install-mac.sh --store`
  uses the new ID automatically for both the store and local development.
- **Quick local/reviewer test — add the store origin:** run
  `bash scripts/install-mac.sh --store --store-extension-id <dashboard-item-id>`.
  This keeps the manifest-key development ID and adds the store ID to both the
  native host `allowed_origins` and `config.json`, so the store extension and an
  unpacked development copy are both accepted. Remember that the public
  companion package still defaults to the manifest-key ID; align the manifest
  key (preferred) or bake the store ID into the release before telling public
  users to run plain `--store`.

## Exact dashboard steps for the owner

1. **Prepare the Google account.** Use the Google account that should own the
   item (the developer email cannot be changed later; use one you monitor).
   Enable 2-Step Verification on that account. Go to the Chrome Web Store
   Developer Dashboard (`https://chrome.google.com/webstore/devconsole`), accept
   the developer agreement/policies and pay the one-time registration fee
   yourself. On the Account page set the publisher name and verify the contact
   email. This is all outside the repository.
2. **Merge this PR and let the site deploy.** Confirm
   `https://stream-to-sonos.graceliu.uk/privacy` returns the new policy (Limited
   Use statement, contact, 25 December 2026 date). The site deploy workflow runs
   automatically on `main`; check the PR preview first if you want.
3. **Build the ZIP from the merged commit.**
   `git switch main && git pull --ff-only && bash scripts/package-extension.sh`.
   Note the printed SHA-256.
4. **Create the item (not for review yet).** In the Developer Dashboard click
   **Add new item**, choose `dist/chrome-web-store/stream-to-sonos-0.2.0.zip`
   and upload. On the **Package** tab confirm the version and read the **Item
   ID**. It is expected to be `dpdoiohoioboehbhnnkoogibhgiikigd`. If it is
   different, follow "If the store item ID differs from the manifest key" above
   before continuing.
5. **Store listing tab.** Fill name, summary, detailed description, category
   (Tools), language, **Homepage URL `https://stream-to-sonos.graceliu.uk/`**,
   **Support URL `https://stream-to-sonos.graceliu.uk/download#support`** and
   **Privacy policy URL `https://stream-to-sonos.graceliu.uk/privacy`** from
   [`listing.md`](listing.md). The detailed description also includes
   `https://stream-to-sonos.graceliu.uk/download#store` for full setup details.
   Upload the 128×128 store icon if the dashboard asks for one, the three
   screenshots and the optional small promo tile. Do not add YouTube/marquee
   unless you have them. Confirm the content rating is not mature and there are
   no paid features.
6. **Privacy practices tab.** Paste the single purpose description, each
   permission justification (including the `http://127.0.0.1/*` host permission),
   the data-use answers and the Limited Use certifications from `listing.md`.
   Set the privacy policy URL. Declare **no remote code**.
7. **Distribution tab.** Choose visibility. Recommended: **Private** with your
   own trusted tester account (or **Unlisted**) for a smoke test, then switch to
   **Public** once verified. Select regions; free, no in-app purchases; no
   physical address needed. Optionally defer publication.
8. **Test instructions tab.** Paste the reviewer instructions from `listing.md`.
   They run the installer with `--store` (helper-only) and explain the
   `--store-extension-id` fallback. This is important because the core feature
   needs the local helper and a Sonos speaker.
9. **Submit for review.** Click **Submit for review**, choose whether to publish
   automatically after approval or defer up to 30 days. Review can take days to
   weeks, longer for new developers or unusual native dependencies. Do not pay
   or submit from CI; there is no automation for this step.
10. **After submitting / publishing.**
    - Check the publisher email for approval or rejection; if rejected, use the
      email's policy citation and appeal/revise with the relevant section of
      `audit.md`.
    - Once public, add the store link/button/badge (see branding guidelines if
      using the badge) to the site and verify the download/how-it-works help
      links resolve; the site already documents helper-only
      `scripts/install-mac.sh --store` setup for store users.
    - Keep listing screenshots/text in sync with the latest version; bump
      `manifest.version` for every update and rebuild with the packaging script.

## Tests

`python3 -m unittest discover -s tests -v` tests the packaging script, ZIP
determinism and required store assets. `cd site && npm test` tests the updated
privacy policy page and the rest of the site.

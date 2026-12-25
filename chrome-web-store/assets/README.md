# Chrome Web Store image assets

| File | Size | Required? | Source |
| --- | --- | --- | --- |
| `icon-128.png` | 128×128 PNG | Required in ZIP / store icon | Exact copy of `extension/icons/128.png` |
| `screenshots/01-rooms-and-groups.png` | 1280×800 PNG | Required (at least 1 screenshot) | Actual popup rendered with sample rooms and tab title |
| `screenshots/02-local-streaming.png` | 1280×800 PNG | Recommended | Actual popup dark-mode streaming state rendered with sample data |
| `screenshots/03-english-and-german.png` | 1280×800 PNG | Recommended | Actual popup rendered in German |
| `promo-440x280.png` | 440×280 PNG | Optional small promo tile | Brand artwork only (existing icon, waveform, speaker) |

Requirements checked on 25 December 2026 against
<https://developer.chrome.com/docs/webstore/images>:

- Store icon: 128×128 PNG. The current icon is a rounded square with transparent
  corners but fills the 128×128 canvas; the guide recommends 96×96 artwork with
  16px transparent padding. It is non-blocking; update the icon set if a redesign
  is wanted later.
- Screenshots: square corners, full bleed, 1280×800 (or 640×400), up to 5.
  These are 1280×800, no padding/borders in the PNG itself.
- Small promo tile: 440×280 PNG/JPEG, no text, saturated artwork.

The screenshots embed the real `extension/popup.html`, `popup.css`, `popup.js`,
`i18n.js` and `media.js` with a mock Chrome API that supplies sample room data
and a sample tab title. They are not hand-drawn mockups; no Sonos speaker was
needed to render the UI. The sample room names ("Living Room + Kitchen",
"Kitchen", "Bedroom") and the tab title "Morning Jazz — Live at the Blue Note"
are illustrative content, not claims about a real network.

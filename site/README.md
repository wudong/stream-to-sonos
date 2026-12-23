# Stream to Sonos site

The public static website for Stream to Sonos: plain HTML, CSS and a few lines
of JavaScript, built with Node built-ins and served by Cloudflare Workers
Static Assets. No framework, no dependencies, and no request to any other
origin at runtime. It is part of the Stream to Sonos repository; the extension
and helper are in the parent directory.

```sh
npm test         # build dist/ and run the tests
npm run build    # build dist/ only
npm run serve    # preview dist/ at http://127.0.0.1:4173 (same URL, 404 and header rules as production)
npm run package-downloads   # rebuild the macOS zip from the repository at HEAD
```

| Path | Contents |
| --- | --- |
| `src/layout.html` | Page shell: head, navigation, footer |
| `src/pages/*.html` | Page bodies with a `title`/`description` header: landing, how-it-works, compare, download, privacy, 404 |
| `src/assets/` | `site.css` and `site.js`, emitted as `/assets/<name>.<hash>.<ext>` |
| `public/` | Copied as-is: `_headers`, favicon, `robots.txt`, `downloads/` |
| `public/downloads/` | `SonosTabAudio-macOS.zip`, `SHA256SUMS.txt`, `downloads.json`, written by `scripts/package-downloads.sh` |
| `site.config.json` | Repository and store links used in the pages |
| `scripts/` | `build.mjs`, `serve.mjs`, `package-downloads.sh`, `verify-static-site.sh` |
| `tests/site.test.mjs` | Tests of the built site, the zip and the verify script |
| `wrangler.jsonc` | Cloudflare Worker `stream-to-sonos-site` (static assets only) |

Pages use `{{name}}` values from `site.config.json`, the build identity and the
download metadata; the build fails on an unknown value. The content security
policy in `public/_headers` allows only same-origin files, so pages cannot use
inline script, inline style or `style` attributes; the build rejects them.

The comparison page quotes the Cast to Sonos Chrome Web Store listing. When
that listing changes, update the quotes and `listingReadDate` in
`site.config.json`.

Deployment, the required secret, rollback and how to refresh the download are
in [`../deployment.md`](../deployment.md).

# Deployment

Runbook for the public Stream to Sonos website. The extension and the helper
are not deployed anywhere: they reach users only as the download that this
site serves.

## Architecture

```text
Browser
  |
  +-- https://stream-to-sonos.graceliu.uk
        Cloudflare Workers Static Assets (Worker stream-to-sonos-site)
          no Worker script; every request is a file lookup in site/dist
            /                    landing page
            /how-it-works        /compare   /download   /privacy
            /downloads/*         SonosTabAudio-macOS.zip, SHA256SUMS.txt
            anything else        404.html with status 404
```

| Item | Value |
| --- | --- |
| Worker | `stream-to-sonos-site` (static assets only) |
| Cloudflare account | `022851f48e93f1396ab4fc81a16fb68e` |
| Production URL | `https://stream-to-sonos.graceliu.uk` (custom domain; `https://stream-to-sonos-site.wudongliu.workers.dev` remains as fallback) |
| PR preview URL | `https://pr-<number>-stream-to-sonos-site.wudongliu.workers.dev` |
| Custom domain | `stream-to-sonos.graceliu.uk` (Workers Custom Domain, attached outside Wrangler routes; see [Custom domain](#custom-domain)) |
| Workflow | [`.github/workflows/deploy.yml`](.github/workflows/deploy.yml) |
| Runner | GitHub-hosted `ubuntu-latest` (public repo; no org self-hosted runner is accessible from the personal `wudong` namespace) |

| File | Role |
| --- | --- |
| [`site/wrangler.jsonc`](site/wrangler.jsonc) | Worker name, account, `assets.directory: ./dist`, `html_handling: "auto-trailing-slash"` (clean URLs: `/download` serves `download.html`; `/download.html` and `/download/` redirect to it), `not_found_handling: "404-page"` |
| [`site/public/_headers`](site/public/_headers) | Security headers and CSP, immutable `/assets/*`, five-minute revalidating `/downloads/*`; the build copies it into `dist` |
| [`site/scripts/build.mjs`](site/scripts/build.mjs) | Builds `site/dist` from `site/src` and `site/public` with Node built-ins; stamps the commit and time; rejects external assets, inline script or style, symlinks and checksum mismatches |
| [`site/scripts/package-downloads.sh`](site/scripts/package-downloads.sh) | Builds the companion zip, `SHA256SUMS.txt` and `downloads.json` from a commit of this repository |
| [`site/scripts/verify-static-site.sh`](site/scripts/verify-static-site.sh) | Post-deploy check: build identity on every page, byte-identical pages and download, security headers and CSP, clean-URL redirects, 404 status, checksum, `_headers` not served |
| [`site/tests/site.test.mjs`](site/tests/site.test.mjs) | Tests of the built `dist`, the zip contents and the verify script against a local server |

## Pipeline

The workflow runs for pull requests to `main`, pushes to `main` and manual
`workflow_dispatch`, when `site/**`, `extension/**`, `helper/**`, the macOS
install scripts or the workflow itself change.

1. **build**: checks out the repository, runs
   `bash site/scripts/package-downloads.sh` so the zip is built from the
   commit being deployed, runs `npm test` in `site/` (build plus tests),
   validates `dist` and uploads it as an artifact. No dependencies are
   installed; the runner needs `git`, `bash`, `python3`, `curl`, `unzip` and
   `sha256sum`, and the workflow sets up Node 24.
2. **preview-deploy** (pull requests from this repository only):
   `wrangler versions upload --preview-alias pr-<number>` creates a version
   without deploying it, then the verify script runs against the preview URL,
   which appears in the job summary. Fork pull requests never get the token.
3. **deploy-production** (`main` pushes and manual runs on `main`):
   `wrangler deploy`, then the verify script runs against the production URL.

Both deploy jobs publish the artifact from the build job and never rebuild.
Wrangler is pinned to `4.94.0`.

The zip committed in `site/public/downloads/` exists so that local builds and
tests work without packaging first. CI replaces it, so the published file is
named after its own source commit on the download page, and that commit is the
one deployed.

## Before the first deployment

These steps need the repository owner; nothing in this repository can do them.

1. **Runner.** The workflow uses GitHub-hosted `ubuntu-latest` runners; no
   self-hosted runner is needed for the personal `wudong/stream-to-sonos`
   repository. (If the repository moves under an organisation with a
   trusted runner, change the three `runs-on` lines to its labels.)
2. **Secret.** Add the repository secret `CLOUDFLARE_API_TOKEN` (Settings >
   Secrets and variables > Actions). The token needs only **Account > Workers
   Scripts > Edit** on account `022851f48e93f1396ab4fc81a16fb68e`. No zone or
   DNS permission is not needed for ordinary deploys; the custom domain and its DNS record are already attached.
3. **First production deploy before any preview.** `wrangler versions upload`
   needs an existing Worker. The first run must be a push to `main` or a
   manual run, which creates `stream-to-sonos-site` with `wrangler deploy`.
   PR previews work after that.

Never commit the token or print it in logs.

### Moving the token to Secret Manager later

Not configured today. The production job reads the token in one place, the
`env` of the deploy step. To switch to Google Cloud Secret Manager through
workload identity federation, as other projects on this runner do: create the
secret and a service account that can read it, add `id-token: write` to the
job's permissions, add `google-github-actions/auth` and
`google-github-actions/get-secretmanager-secrets` steps before the deploy
step, and point that `env` line at the step output. Keep the GitHub secret
for PR previews, so that pull requests never get the production identity.

## Manual build and deploy

```bash
# From the repository root, on the commit you want to publish.
bash site/scripts/package-downloads.sh     # optional: refresh the zip from HEAD
cd site
BUILD_COMMIT="$(git rev-parse HEAD)" npm test
CLOUDFLARE_API_TOKEN=<token> npx --yes wrangler@4.94.0 deploy --message "<why>"
bash scripts/verify-static-site.sh https://stream-to-sonos.graceliu.uk dist
```

`BUILD_COMMIT` (or `GITHUB_SHA`) sets the stamped commit; without it the build
uses `git rev-parse HEAD` and appends `-dirty` when the tree has changes,
which it has right after repackaging. Preview the result locally with
`npm run serve` (http://127.0.0.1:4173), which applies the same clean-URL,
404 and header rules.

A manual preview without deploying:

```bash
cd site
CLOUDFLARE_API_TOKEN=<token> npx --yes wrangler@4.94.0 versions upload --preview-alias manual
bash scripts/verify-static-site.sh https://manual-stream-to-sonos-site.wudongliu.workers.dev dist
```

## Rollback

```bash
cd site
CLOUDFLARE_API_TOKEN=<token> npx --yes wrangler@4.94.0 deployments list
CLOUDFLARE_API_TOKEN=<token> npx --yes wrangler@4.94.0 rollback --message "<why>"
# or a specific version:
CLOUDFLARE_API_TOKEN=<token> npx --yes wrangler@4.94.0 versions deploy <version-id>
```

A rollback restores the pages and the download of that version together. The
next push to `main` deploys again, so revert the bad commit as well.

## Refreshing the download

```bash
bash site/scripts/package-downloads.sh          # this repository at HEAD
bash site/scripts/package-downloads.sh . <ref>  # or any commit, tag or branch
cd site && npm test
git add site/public/downloads && git commit -m "Refresh macOS companion download"
```

Only committed files are packaged (`git archive`). The script writes
`SonosTabAudio-macOS.zip`, `SHA256SUMS.txt` and `downloads.json`; the build
fails if they disagree, and the download page shows the size, the SHA-256 and
the source commit from them. The package is a zip of scripts: it is not
code-signed or notarized, and the site says so.

## Custom domain

Production is served from the Cloudflare Workers Custom Domain
**`stream-to-sonos.graceliu.uk`** in zone `graceliu.uk` (zone ID
`fb105ea4728a3f544d69cfb0d90d8f51`), attached to Worker
`stream-to-sonos-site`. Cloudflare created the proxied `AAAA 100::` record and
TLS certificate for that custom domain. `workers.dev` remains enabled as a
fallback and for PR previews.

The custom domain is managed outside Wrangler routes (kept out of
`site/wrangler.jsonc` so a deploy does not claim or detach it). It was attached
via the Cloudflare API:

```text
PUT /accounts/022851f48e93f1396ab4fc81a16fb68e/workers/domains
{"hostname":"stream-to-sonos.graceliu.uk","service":"stream-to-sonos-site","zone_id":"fb105ea4728a3f544d69cfb0d90d8f51"}
```

To reattach or move it later, use that API (or the infrastructure repository
that owns zone `graceliu.uk`), and keep `PRODUCTION_URL` in the workflow in
step. Cloudflare features that rewrite HTML on proxied zones (for example
email obfuscation) would make the verify script's byte comparison fail; leave
them off for this hostname.

// Tests the built site in dist/ (run `npm test`, which builds first).
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, extname, join, relative } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { createSiteServer } from '../scripts/serve.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const dist = join(root, 'dist');
const pages = ['index', 'how-it-works', 'compare', 'download', 'privacy', '404'];
const zipName = 'SonosTabAudio-macOS.zip';
const config = JSON.parse(readFileSync(join(root, 'site.config.json'), 'utf8'));

const read = (name) => readFileSync(join(dist, name), 'utf8');
const sha256 = (data) => createHash('sha256').update(data).digest('hex');
const walk = (directory) => readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
  const path = join(directory, entry.name);
  return entry.isDirectory() ? walk(path) : [path];
});
const files = walk(dist);
const html = Object.fromEntries(pages.map((page) => [page, read(`${page}.html`)]));
const attributes = (text, tag, name) => [...text.matchAll(new RegExp(`<${tag}\\b[^>]*?\\s${name}="([^"]*)"`, 'g'))].map((match) => match[1]);
const urlToFile = (url) => {
  const path = url.split('#')[0].split('?')[0];
  if (path === '/') return 'index.html';
  return existsSync(join(dist, path)) && statSync(join(dist, path)).isFile() ? path.slice(1) : `${path.slice(1)}.html`;
};

let server;
let base;
before(async () => {
  server = createSiteServer(dist);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => server.close());

test('every page exists with a title, description, one h1 and a main landmark', () => {
  const titles = new Set();
  for (const page of pages) {
    const text = html[page];
    assert.match(text, /^<!doctype html>\n<html lang="en">/, page);
    const title = /<title>([^<]+)<\/title>/.exec(text)?.[1];
    assert.ok(title && title.includes('Sonos'), `${page} title`);
    titles.add(title);
    assert.match(text, /<meta name="description" content="[^"]{50,200}">/, `${page} description`);
    assert.match(text, /<meta name="viewport" content="width=device-width, initial-scale=1">/, page);
    assert.equal(text.match(/<h1\b/g)?.length, 1, `${page} has exactly one h1`);
    assert.match(text, /<main id="main">/, page);
    assert.match(text, /<a class="skip-link" href="#main">/, page);
    assert.doesNotMatch(text, /lorem ipsum|TODO|\{\{|\}\}/i, page);
  }
  assert.equal(titles.size, pages.length, 'titles are unique');
  assert.match(html['404'], /<meta name="robots" content="noindex">/);
  assert.match(html.index, /<meta name="robots" content="index, follow">/);
});

test('pages are stamped with the build identity, matching build.json', () => {
  const build = JSON.parse(read('build.json'));
  assert.match(build.commit, /^[0-9a-f]{40}(-dirty)?$/);
  assert.match(build.time, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/);
  if (process.env.GITHUB_SHA) assert.equal(build.commit, process.env.GITHUB_SHA);
  for (const page of pages) {
    assert.ok(html[page].includes(`<meta name="build-commit" content="${build.commit}">`), `${page} build-commit`);
    assert.ok(html[page].includes(`<meta name="build-time" content="${build.time}">`), `${page} build-time`);
  }
});

test('internal links and fragments resolve', () => {
  for (const page of pages) {
    for (const href of attributes(html[page], 'a', 'href')) {
      if (/^https:\/\//.test(href)) continue;
      assert.match(href, /^(\/|#)/, `${page}: unexpected link ${href}`);
      assert.doesNotMatch(href, /\.html($|#)|.\/($|#)/, `${page}: ${href} is not a clean URL`);
      const target = href.startsWith('#') ? `${page}.html` : urlToFile(href);
      assert.ok(existsSync(join(dist, target)), `${page}: ${href} -> missing ${target}`);
      const fragment = href.split('#')[1];
      if (fragment) assert.ok(read(target).includes(` id="${fragment}"`), `${page}: ${href} has no target id`);
    }
  }
  // Navigation reaches every page from every page and marks the current one.
  for (const page of pages) {
    for (const path of ['/', '/how-it-works', '/compare', '/download', '/privacy']) {
      assert.ok(attributes(html[page], 'a', 'href').includes(path), `${page} links ${path}`);
    }
  }
  assert.match(html.compare, /<a class="nav-link" href="\/compare" aria-current="page">/);
  assert.equal(html.compare.match(/aria-current="page"/g).length, 1);
});

test('external links are https and limited to the expected sites', () => {
  const allowed = [config.projectRepo, config.upstreamRepo, config.castToSonosListing, 'https://brew.sh'];
  for (const page of pages) {
    for (const href of attributes(html[page], 'a', 'href').filter((value) => !/^(\/|#)/.test(value))) {
      assert.ok(allowed.some((prefix) => href === prefix || href.startsWith(`${prefix}/`)), `${page}: unexpected external link ${href}`);
    }
  }
  assert.equal(config.projectRepo, 'https://github.com/wudong/stream-to-sonos');
  assert.ok(html.download.includes(`href="${config.windowsRelease}"`));
  assert.ok(html.compare.includes(`href="${config.castToSonosListing}"`));
  assert.ok(html.index.includes(`href="${config.projectRepo}"`));
});

test('nothing is loaded from another origin and there is no inline script or style', () => {
  const loader = /<(script|link|img|source|video|audio|iframe|embed|object|use|image|track|input)\b[^>]*?\s(src|href|srcset|data|poster|xlink:href)="([^"]*)"/g;
  for (const page of pages) {
    const text = html[page];
    for (const [, tag, , url] of text.matchAll(loader)) {
      assert.match(url, /^(\/(?!\/)|#)/, `${page}: <${tag}> loads ${url}`);
      if (url.startsWith('/')) assert.ok(existsSync(join(dist, url)), `${page}: ${url} missing`);
    }
    assert.doesNotMatch(text, /<script\b(?![^>]*\ssrc=)/, `${page}: inline script`);
    assert.doesNotMatch(text, /<style\b|\sstyle="|\son[a-z]+="/, `${page}: inline style or handler`);
    assert.doesNotMatch(text, /<(iframe|embed|object|base|form)\b/, page);
    assert.match(text, /<link rel="stylesheet" href="\/assets\/site\.[0-9a-f]{12}\.css">/, page);
    assert.match(text, /<script src="\/assets\/site\.[0-9a-f]{12}\.js" defer><\/script>/, page);
  }
  for (const file of files.filter((path) => extname(path) === '.css')) {
    const text = readFileSync(file, 'utf8');
    assert.doesNotMatch(text, /@import|@font-face/, file);
    for (const [, url] of text.matchAll(/url\(\s*["']?([^"')]+)/g)) assert.match(url, /^(data:|\/(?!\/))/, `${file}: url(${url})`);
    assert.doesNotMatch(text, /https?:\/\//, file);
  }
  for (const file of files.filter((path) => extname(path) === '.js')) {
    assert.doesNotMatch(readFileSync(file, 'utf8'), /https?:\/\/|\bfetch\s*\(|XMLHttpRequest|sendBeacon|WebSocket|EventSource|\bimport\s*\(|document\.cookie|localStorage/, file);
  }
});

test('dist has no symlinks, junk or secrets', () => {
  for (const file of files) {
    const name = relative(dist, file);
    assert.ok(!lstatSync(file).isSymbolicLink(), `${name} is a symlink`);
    assert.doesNotMatch(name, /\.DS_Store|\.map$|known-devices|\.env|\.git/, name);
  }
  for (const required of ['_headers', 'favicon.svg', 'robots.txt', 'build.json', '404.html', 'downloads/SHA256SUMS.txt', `downloads/${zipName}`]) {
    assert.ok(existsSync(join(dist, required)), required);
  }
});

test('the download page shows the real file, size and checksum', () => {
  const data = readFileSync(join(dist, 'downloads', zipName));
  const digest = sha256(data);
  assert.equal(read('downloads/SHA256SUMS.txt'), `${digest}  ${zipName}\n`);
  const info = JSON.parse(read('downloads/downloads.json'));
  assert.deepEqual(info.files, [{ name: zipName, bytes: data.length, sha256: digest }]);
  assert.ok(html.download.includes(`href="/downloads/${zipName}"`));
  assert.ok(html.download.includes(digest), 'sha256 shown');
  assert.ok(html.download.includes(`${data.length} bytes`), 'size shown');
  assert.ok(html.download.includes(`Version ${info.version}`));
  assert.ok(html.download.includes(`<code>${info.sourceCommit.slice(0, 7)}</code>`));
  // Honest status claims.
  assert.match(html.download, /not<\/strong> a signed or notarized Mac app/);
  assert.match(html.download, /no Linux installer|There is no Linux installer/);
  const storeSection = /<section class="band" id="store">([\s\S]*?)<\/section>/.exec(html.download)?.[1] || '';
  assert.ok(storeSection.includes('bash scripts/install-mac.sh --store'), 'store helper-only install steps');
  assert.ok(storeSection.includes('--store-extension-id'), 'store ID fallback documented');
  assert.ok(storeSection.includes('--helper-only'), 'helper-only alias documented');
  assert.doesNotMatch(storeSection, /Load unpacked/, 'store setup must not ask for Load unpacked');
  assert.match(html.download, /id="support"/, 'support section for the dashboard Support URL');
  assert.ok(html.download.includes('bash scripts/install-mac.sh</code>'), 'development unpacked flow remains');
  assert.doesNotMatch(Object.values(html).join('\n'), /chromewebstore\.google\.com\/detail\/(?!cast-to-sonos\/defbpbmenfaikcnhmamnghdlcmahjaib)/);
});

test('the companion zip contains exactly the installable files, with executable bits', () => {
  const zip = join(dist, 'downloads', zipName);
  const listing = execFileSync('unzip', ['-Z', zip], { encoding: 'utf8' }).split('\n').filter((line) => /^[-dl]/.test(line));
  const entries = new Map(listing.map((line) => [line.replace(/^(\S+\s+){8}/, ''), line.slice(0, 10)]));
  const names = [...entries.keys()];
  for (const name of names) {
    assert.match(name, /^SonosTabAudio\//, name);
    assert.doesNotMatch(name, /\.git|__pycache__|\.pyc$|\.DS_Store|known-devices|\.env|\.\.\/|^\//, name);
    assert.match(name, /^SonosTabAudio\/(extension\/.+|helper\/host\.py|scripts\/(un)?install-mac\.sh|LICENSE|UPSTREAM\.md|readme\.md|PACKAGE-INFO\.txt|(Uni|I)nstall SonosTabAudio\.command)$/, name);
    assert.ok(!entries.get(name).startsWith('l'), `${name} is a symlink`);
  }
  for (const required of ['helper/host.py', 'extension/manifest.json', 'extension/popup.html', 'extension/worker.js', 'scripts/install-mac.sh', 'scripts/uninstall-mac.sh', 'LICENSE', 'UPSTREAM.md', 'readme.md', 'Install SonosTabAudio.command']) {
    assert.ok(entries.has(`SonosTabAudio/${required}`), `zip has ${required}`);
  }
  for (const executable of ['Install SonosTabAudio.command', 'Uninstall SonosTabAudio.command', 'scripts/install-mac.sh', 'scripts/uninstall-mac.sh']) {
    assert.equal(entries.get(`SonosTabAudio/${executable}`), '-rwxr-xr-x', executable);
  }
  assert.equal(entries.get('SonosTabAudio/helper/host.py'), '-rw-r--r--');

  const work = mkdtempSync(join(tmpdir(), 'sonos-zip-test-'));
  try {
    execFileSync('unzip', ['-q', zip, '-d', work]);
    const top = join(work, 'SonosTabAudio');
    for (const script of ['Install SonosTabAudio.command', 'Uninstall SonosTabAudio.command', 'scripts/install-mac.sh', 'scripts/uninstall-mac.sh']) {
      execFileSync('bash', ['-n', join(top, script)]);
      assert.ok(statSync(join(top, script)).mode & 0o100, `${script} is executable after unzip`);
    }
    assert.match(readFileSync(join(top, 'Install SonosTabAudio.command'), 'utf8'), /\/bin\/bash scripts\/install-mac\.sh/);
    const manifest = JSON.parse(readFileSync(join(top, 'extension', 'manifest.json'), 'utf8'));
    assert.equal(manifest.version, JSON.parse(read('downloads/downloads.json')).version);
    assert.equal(manifest.manifest_version, 3);
    assert.equal(manifest.homepage_url, 'https://stream-to-sonos.graceliu.uk/');
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});

test('_headers sets the security policy and caching, and the CSP fits the pages', () => {
  const headers = read('_headers');
  for (const line of ['X-Frame-Options: DENY', 'X-Content-Type-Options: nosniff', 'Referrer-Policy: strict-origin-when-cross-origin', 'Cache-Control: public, max-age=31536000, immutable']) {
    assert.ok(headers.includes(`  ${line}\n`), line);
  }
  const csp = /Content-Security-Policy: (.+)/.exec(headers)[1];
  for (const directive of ["default-src 'none'", "script-src 'self'", "style-src 'self'", "img-src 'self' data:", "frame-ancestors 'none'", "base-uri 'none'"]) {
    assert.ok(csp.split('; ').includes(directive), directive);
  }
  assert.doesNotMatch(csp, /unsafe|https?:|\*/);
});

test('wrangler.jsonc describes a static-assets Worker for this site', () => {
  const text = readFileSync(join(root, 'wrangler.jsonc'), 'utf8').replace(/^\s*\/\/.*$/gm, '');
  const wrangler = JSON.parse(text);
  assert.equal(wrangler.name, 'stream-to-sonos-site');
  assert.equal(wrangler.account_id, '022851f48e93f1396ab4fc81a16fb68e');
  assert.deepEqual(wrangler.assets, { directory: './dist', html_handling: 'auto-trailing-slash', not_found_handling: '404-page' });
  assert.equal(wrangler.workers_dev, true);
  assert.equal(wrangler.preview_urls, true);
  assert.ok(!('main' in wrangler) && !('routes' in wrangler) && !('route' in wrangler));
});

test('the privacy page is a Chrome Web Store-compliant privacy policy', () => {
  const page = html.privacy;
  assert.match(page, /Chrome Web Store User Data Policy/);
  assert.match(page, /including the Limited Use requirements/);
  assert.match(page, /Last updated: 25 December 2026/);
  assert.match(page, /Website content/);
  assert.match(page, /do not collect, receive, sell, rent or share/i);
  assert.match(page, /how the software handles data/i);
  assert.ok(attributes(page, 'a', 'href').includes('https://github.com/wudong/stream-to-sonos/issues'), 'contact link');
  for (const permission of ['activeTab', 'tabCapture', 'scripting', 'offscreen', 'nativeMessaging', 'storage', '127.0.0.1']) {
    assert.ok(page.includes(permission), `privacy policy explains ${permission}`);
  }
});

test('the preview server serves clean URLs, headers, downloads and a real 404', async () => {
  const get = (path, options) => fetch(base + path, { redirect: 'manual', ...options });
  for (const path of ['/', '/how-it-works', '/compare', '/download', '/privacy']) {
    const response = await get(path);
    assert.equal(response.status, 200, path);
    assert.match(response.headers.get('content-type'), /^text\/html/);
    assert.equal(response.headers.get('x-frame-options'), 'DENY');
    assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
    assert.match(response.headers.get('content-security-policy'), /default-src 'none'/);
    assert.match(response.headers.get('cache-control'), /max-age=0/);
  }
  for (const [path, location] of [['/download.html', '/download'], ['/download/', '/download'], ['/index.html', '/']]) {
    const response = await get(path);
    assert.equal(response.status, 307, path);
    assert.equal(response.headers.get('location'), location);
  }
  for (const path of ['/nope', '/downloads/nope.zip', '/_headers', '/..%2fpackage.json']) {
    const response = await get(path);
    assert.equal(response.status, 404, path);
    assert.match(await response.text(), /Error 404/);
  }
  const zip = await get(`/downloads/${zipName}`);
  assert.equal(zip.status, 200);
  assert.equal(zip.headers.get('content-type'), 'application/zip');
  assert.match(zip.headers.get('cache-control'), /max-age=300/);
  assert.equal(sha256(Buffer.from(await zip.arrayBuffer())), read('downloads/SHA256SUMS.txt').slice(0, 64));
  const asset = await get(attributes(html.index, 'link', 'href').find((href) => href.endsWith('.css')));
  assert.match(asset.headers.get('cache-control'), /immutable/);
});

test('scripts/verify-static-site.sh passes against the preview server and catches a wrong build', async () => {
  const run = promisify(execFile);
  const script = join(root, 'scripts', 'verify-static-site.sh');
  const { stdout } = await run('bash', [script, base, dist]);
  assert.match(stdout, /All static-site checks passed/);
  await assert.rejects(run('bash', [script, 'http://example.com', dist]), /Refusing to verify a non-HTTPS site/);
});

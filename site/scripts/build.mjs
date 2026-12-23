#!/usr/bin/env node
// Builds dist/ from src/ and public/ using only Node built-ins.
//
//   src/layout.html       page shell
//   src/pages/*.html      page bodies with a small "key: value" header
//   src/assets/*          CSS/JS, emitted as /assets/<name>.<hash>.<ext>
//   public/**             copied as-is (downloads, _headers, favicon)
//
// Every page is stamped with build-commit and build-time meta tags, and the
// same identity is written to /build.json. The build fails if the output
// would load anything from another origin, contains inline script or style,
// contains a symlink, or if a download does not match its recorded checksum.
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, extname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const dist = join(root, 'dist');
const read = (...parts) => readFileSync(join(root, ...parts), 'utf8');
const sha256 = (data) => createHash('sha256').update(data).digest('hex');

function walk(directory) {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);
    return entry.isDirectory() ? walk(path) : [path];
  });
}

function git(...args) {
  try {
    return execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch {
    return '';
  }
}

function buildIdentity() {
  let commit = process.env.BUILD_COMMIT || process.env.GITHUB_SHA || '';
  if (!commit) {
    commit = git('rev-parse', 'HEAD') || 'unknown';
    if (commit !== 'unknown' && git('status', '--porcelain')) commit += '-dirty';
  }
  const epoch = process.env.SOURCE_DATE_EPOCH;
  const time = (epoch ? new Date(Number(epoch) * 1000) : new Date()).toISOString().replace(/\.\d{3}Z$/, 'Z');
  if (!/^[0-9a-f]{7,40}(-dirty)?$|^unknown$/.test(commit)) throw new Error(`Unexpected build commit: ${commit}`);
  return { commit, time };
}

function formatBytes(bytes) {
  if (bytes < 1024) return `${bytes} bytes`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

// Downloads: the committed files must match SHA256SUMS.txt and downloads.json.
function loadDownloads() {
  const directory = join(root, 'public', 'downloads');
  const info = JSON.parse(read('public', 'downloads', 'downloads.json'));
  const sums = new Map(read('public', 'downloads', 'SHA256SUMS.txt').trim().split('\n').map((line) => {
    const match = /^([0-9a-f]{64}) {2}(\S+)$/.exec(line);
    if (!match) throw new Error(`Malformed SHA256SUMS.txt line: ${line}`);
    return [match[2], match[1]];
  }));
  const values = { 'download.version': info.version, 'download.sourceCommit': info.sourceCommit, 'download.sourceCommitShort': info.sourceCommit.slice(0, 7) };
  for (const file of info.files) {
    const data = readFileSync(join(directory, file.name));
    const digest = sha256(data);
    if (digest !== file.sha256 || digest !== sums.get(file.name) || data.length !== file.bytes) {
      throw new Error(`${file.name} does not match its recorded checksum or size; rerun scripts/package-downloads.sh`);
    }
    const key = `download.${file.name}`;
    values[`${key}.sha256`] = digest;
    values[`${key}.bytes`] = String(data.length);
    values[`${key}.size`] = formatBytes(data.length);
  }
  if (sums.size !== info.files.length) throw new Error('SHA256SUMS.txt and downloads.json list different files');
  return values;
}

function parsePage(source, name) {
  const match = /^---\n([\s\S]*?)\n---\n([\s\S]*)$/.exec(source);
  if (!match) throw new Error(`${name} has no "---" header`);
  const meta = Object.fromEntries(match[1].split('\n').map((line) => {
    const index = line.indexOf(':');
    return [line.slice(0, index).trim(), line.slice(index + 1).trim()];
  }));
  for (const key of ['title', 'description']) if (!meta[key]) throw new Error(`${name} is missing ${key}`);
  return { meta, body: match[2] };
}

function render(template, values) {
  const conditional = /\{\{#if ([\w.]+)\}\}([\s\S]*?)(?:\{\{else\}\}([\s\S]*?))?\{\{\/if\}\}/g;
  const output = template
    .replace(conditional, (_, key, yes, no = '') => (values[key] ? yes : no))
    .replace(/\{\{([\w.-]+)\}\}/g, (_, key) => {
      if (!(key in values)) throw new Error(`Unknown template value {{${key}}}`);
      return values[key];
    });
  return output;
}

const escapeHtml = (text) => text.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

// ---- Output validation ----------------------------------------------------

function validate(files) {
  const problems = [];
  for (const file of files) {
    const name = relative(dist, file);
    if (lstatSync(file).isSymbolicLink()) problems.push(`${name}: symlink`);
    const extension = extname(file);
    if (!['.html', '.css', '.js', '.svg'].includes(extension)) continue;
    const text = readFileSync(file, 'utf8');
    if (extension === '.html') {
      // Anything that makes the browser fetch a resource must be same-origin.
      const loaders = /<(script|link|img|source|video|audio|iframe|embed|object|use|image|track|input)\b[^>]*?\s(?:src|href|srcset|data|poster|xlink:href)="([^"]*)"/g;
      for (const [, tag, url] of text.matchAll(loaders)) {
        if (!/^(\/(?!\/)|#)/.test(url)) problems.push(`${name}: <${tag}> loads non-local URL ${url}`);
      }
      if (/<script\b(?![^>]*\ssrc=)[^>]*>/.test(text)) problems.push(`${name}: inline <script>`);
      if (/<style\b/.test(text)) problems.push(`${name}: inline <style>`);
      if (/\sstyle="/.test(text)) problems.push(`${name}: inline style attribute (blocked by the CSP)`);
      if (/\son[a-z]+="/.test(text)) problems.push(`${name}: inline event handler`);
      if (/<(iframe|embed|object|base|form)\b/.test(text)) problems.push(`${name}: disallowed element`);
      if (/\{\{|\}\}/.test(text)) problems.push(`${name}: unrendered template marker`);
    }
    if (extension === '.css') {
      if (/@import/.test(text)) problems.push(`${name}: @import`);
      for (const [, url] of text.matchAll(/url\(\s*["']?([^"')]+)/g)) {
        if (!/^(data:|\/(?!\/))/.test(url)) problems.push(`${name}: url(${url})`);
      }
    }
    if (extension === '.js') {
      if (/https?:\/\/|\bfetch\s*\(|XMLHttpRequest|sendBeacon|WebSocket|EventSource|\bimport\s*\(/.test(text)) {
        problems.push(`${name}: script references the network`);
      }
    }
    if (extension === '.svg' && /(?:href|src)="(?!#)/.test(text)) problems.push(`${name}: SVG references an external resource`);
  }
  if (problems.length) throw new Error(`Build output failed validation:\n  ${problems.join('\n  ')}`);
}

// ---- Build ----------------------------------------------------------------

const identity = buildIdentity();
const config = JSON.parse(read('site.config.json'));

rmSync(dist, { recursive: true, force: true });
mkdirSync(join(dist, 'assets'), { recursive: true });

for (const file of walk(join(root, 'public'))) {
  if (lstatSync(file).isSymbolicLink()) throw new Error(`public/ contains a symlink: ${file}`);
  if (file.endsWith('.DS_Store')) continue;
  const target = join(dist, relative(join(root, 'public'), file));
  mkdirSync(dirname(target), { recursive: true });
  cpSync(file, target);
}

const assets = {};
for (const name of readdirSync(join(root, 'src', 'assets')).sort()) {
  const data = readFileSync(join(root, 'src', 'assets', name));
  const extension = extname(name);
  const hashed = `${name.slice(0, -extension.length)}.${sha256(data).slice(0, 12)}${extension}`;
  writeFileSync(join(dist, 'assets', hashed), data);
  assets[`asset.${name}`] = `/assets/${hashed}`;
}

const layout = read('src', 'layout.html');
const shared = {
  ...config,
  ...assets,
  ...loadDownloads(),
  buildCommit: identity.commit,
  buildCommitShort: identity.commit.slice(0, 7),
  buildTime: identity.time,
  buildDate: identity.time.slice(0, 10),
};

const pages = readdirSync(join(root, 'src', 'pages')).filter((name) => name.endsWith('.html')).sort();
for (const name of pages) {
  const { meta, body } = parsePage(read('src', 'pages', name), name);
  const path = name === 'index.html' ? '/' : `/${name.slice(0, -'.html'.length)}`;
  const values = {
    ...shared,
    title: escapeHtml(meta.title),
    description: escapeHtml(meta.description),
    robots: meta.robots || 'index, follow',
    path,
  };
  let html = render(layout.replace('{{content}}', () => body), values);
  // Mark the current page in the navigation.
  html = html.replace(new RegExp(`(<a class="nav-link" href="${path}")`, 'g'), '$1 aria-current="page"');
  writeFileSync(join(dist, name), html);
}

writeFileSync(join(dist, 'build.json'), `${JSON.stringify({ commit: identity.commit, time: identity.time }, null, 2)}\n`);

const output = walk(dist);
validate(output);
for (const required of ['index.html', '404.html', '_headers', 'build.json', 'downloads/SHA256SUMS.txt']) {
  if (!existsSync(join(dist, required))) throw new Error(`dist/${required} is missing`);
}
console.log(`Built ${pages.length} pages, ${output.length} files into dist/ (${identity.commit.slice(0, 12)}, ${identity.time})`);

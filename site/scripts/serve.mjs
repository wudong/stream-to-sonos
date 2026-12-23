#!/usr/bin/env node
// Local preview server for dist/ that mimics the Cloudflare Workers Static
// Assets configuration in wrangler.jsonc closely enough to test against:
//   - html_handling "auto-trailing-slash": /download serves download.html;
//     /download.html, /download/ and /index.html redirect to the clean URL
//   - not_found_handling "404-page": unknown paths get 404.html with a 404
//   - dist/_headers rules are applied and the file itself is never served
//
//   node scripts/serve.mjs [port]        (default 4173, 127.0.0.1 only)
import { createServer } from 'node:http';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, extname, join, normalize } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const defaultDist = join(dirname(fileURLToPath(import.meta.url)), '..', 'dist');

const types = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json',
  '.svg': 'image/svg+xml',
  '.txt': 'text/plain; charset=utf-8',
  '.zip': 'application/zip',
};

function parseHeaderRules(text) {
  const rules = [];
  for (const line of text.split('\n')) {
    if (!line.trim() || line.trim().startsWith('#')) continue;
    if (!/^\s/.test(line)) {
      rules.push({ pattern: line.trim(), headers: [] });
    } else if (rules.length) {
      const index = line.indexOf(':');
      rules.at(-1).headers.push([line.slice(0, index).trim(), line.slice(index + 1).trim()]);
    }
  }
  return rules;
}

const matches = (pattern, path) => (pattern.endsWith('*') ? path.startsWith(pattern.slice(0, -1)) : path === pattern);

export function createSiteServer(dist = defaultDist) {
  const rules = parseHeaderRules(readFileSync(join(dist, '_headers'), 'utf8'));
  const isFile = (path) => existsSync(path) && statSync(path).isFile();

  return createServer((request, response) => {
    const url = new URL(request.url, 'http://localhost');
    let path;
    try {
      path = normalize(decodeURIComponent(url.pathname));
    } catch {
      path = '/\u0000';
    }
    const send = (status, file, extra = {}) => {
      const headers = { 'Content-Type': types[extname(file)] || 'application/octet-stream', ...extra };
      if (extname(file) === '.html') headers['Cache-Control'] = 'public, max-age=0, must-revalidate';
      for (const rule of rules) {
        if (matches(rule.pattern, path)) for (const [name, value] of rule.headers) headers[name] = value;
      }
      response.writeHead(status, headers);
      response.end(request.method === 'HEAD' ? undefined : readFileSync(file));
    };
    const redirect = (location) => {
      response.writeHead(307, { Location: location + url.search });
      response.end();
    };

    if (!['GET', 'HEAD'].includes(request.method)) {
      response.writeHead(405).end();
      return;
    }
    const notFound = () => send(404, join(dist, '404.html'));
    if (path.includes('\u0000') || path.includes('..') || path === '/_headers') return notFound();
    if (path === '/') return send(200, join(dist, 'index.html'));
    if (path === '/index.html' || path === '/index') return redirect('/');
    if (path.endsWith('.html') && isFile(join(dist, path))) return redirect(path.slice(0, -'.html'.length));
    if (path.endsWith('/') && isFile(join(dist, `${path.slice(0, -1)}.html`))) return redirect(path.slice(0, -1));
    if (isFile(join(dist, path))) return send(200, join(dist, path));
    if (isFile(join(dist, `${path}.html`))) return send(200, join(dist, `${path}.html`));
    return notFound();
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const port = Number(process.argv[2] || process.env.PORT || 4173);
  createSiteServer().listen(port, '127.0.0.1', () => console.log(`Serving dist/ at http://127.0.0.1:${port}`));
}

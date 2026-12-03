/* SPDX-License-Identifier: BSD-3-Clause */
/**
 * b8g-build/src/web-sw-target.mts
 *
 * Canonical `target: web` Builder for `stealify/b8g`:
 *   Ingests any static/MPA/SPA directory and outputs:
 *     - `index.html`                  (~1 KB bootstrapper)
 *     - `serviceWorker.js`            (COOP/COEP header injector for SharedArrayBuffer + SHA-512 CAS router)
 *     - `serviceWorker.manifest.json` (configurable `casOrigin` + route -> `v11/files/<aa>/<sha512>` map)
 *     - `cas/v11/files/<aa>/<sha512>` (deduplicated immutable CAS blobs)
 *
 * Enables `SharedArrayBuffer` (`B8G_ARENA_V1`) even on static hosts without custom
 * response headers (e.g., GitHub Pages) via Service Worker COOP/COEP injection.
 *
 * Usage:
 *   stealify b8g-build/src/web-sw-target.mts --in=<dir> --out=<dir> [--cas-origin=https://cas.example.com] [--spa-fallback=/index.html]
 */

import { createHash } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { extname, join, relative, resolve } from 'node:path';

export interface WebSwTargetOptions {
  readonly inputDir: string;
  readonly outDir: string;
  /** Configurable CAS base URL (default: '' = same origin, or e.g. 'https://awesome-os.github.io/cas'). */
  readonly casOrigin?: string;
  /** Optional SPA fallback route path (e.g. '/app.html'). */
  readonly spaFallback?: string;
  /** Inject COOP + COEP headers for SharedArrayBuffer (`B8G_ARENA_V1`). Default: true. */
  readonly enableCoopCoep?: boolean;
  readonly title?: string;
}

export interface WebSwRouteEntry {
  readonly sha512: string;
  readonly casPath: string; // cas/v11/files/<aa>/<sha512>
  readonly contentType: string;
  readonly bytes: number;
}

export interface WebSwManifest {
  readonly schema: 'stealify-web-sw-manifest-v1';
  readonly abiMagic: '0x33564742';
  readonly casLayout: 'v11';
  readonly casOrigin: string;
  readonly coopCoep: boolean;
  readonly spaFallback: string | null;
  readonly routeCount: number;
  readonly uniqueBlobs: number;
  readonly routes: Record<string, WebSwRouteEntry>;
}

const MIME_BY_EXT: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.ldjson': 'application/x-ndjson; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.wasm': 'application/wasm',
  '.b8p': 'application/octet-stream',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
};

function mimeFor(filePath: string): string {
  return MIME_BY_EXT[extname(filePath).toLowerCase()] ?? 'application/octet-stream';
}

function walkFiles(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    if (name === '.git' || name === 'node_modules') continue;
    const full = join(dir, name);
    const st = statSync(full);
    if (st.isDirectory()) walkFiles(full, out);
    else out.push(full);
  }
  return out;
}

export function emitTargetWebBootstrapHtml(title: string): string {
  return [
    '<!doctype html>',
    '<html lang="en"><head><meta charset="utf-8">',
    `<title>${title}</title>`,
    '<link rel="icon" href="/favicon.ico">',
    '</head><body>',
    '<noscript>Enable Service Worker to hydrate CAS routes from /serviceWorker.manifest.json.</noscript>',
    '<script type="module">',
    "if ('serviceWorker' in navigator) {",
    "  await navigator.serviceWorker.register('/serviceWorker.js', { scope: '/' });",
    '  await navigator.serviceWorker.ready;',
    '  if (!navigator.serviceWorker.controller || !self.crossOriginIsolated) location.reload();',
    '}',
    '</script></body></html>',
    '',
  ].join('\n');
}

export function emitTargetWebServiceWorkerJs(): string {
  return [
    '/* Stealify target:web Service Worker — COOP/COEP (SharedArrayBuffer) + Configurable-Origin SHA-512 CAS */',
    "const CACHE_NAME = 'stealify-web-cas-v11';",
    'let manifest = null;',
    '',
    'async function sha512Hex(buf) {',
    "  const digest = await crypto.subtle.digest('SHA-512', buf);",
    "  return Array.from(new Uint8Array(digest)).map((b) => b.toString(16).padStart(2, '0')).join('');",
    '}',
    '',
    'async function loadManifest() {',
    "  const res = await fetch('/serviceWorker.manifest.json', { cache: 'no-cache' });",
    '  manifest = await res.json();',
    '  return manifest;',
    '}',
    '',
    'function withIsolationHeaders(headers, contentType, sha512, coopCoep) {',
    '  const h = new Headers(headers);',
    "  h.set('content-type', contentType);",
    "  h.set('x-b8g-cas-sha512', sha512);",
    '  if (coopCoep) {',
    "    h.set('Cross-Origin-Opener-Policy', 'same-origin');",
    "    h.set('Cross-Origin-Embedder-Policy', 'require-corp');",
    "    h.set('Cross-Origin-Resource-Policy', 'cross-origin');",
    '  }',
    '  return h;',
    '}',
    '',
    "self.addEventListener('install', (e) => { e.waitUntil(loadManifest().then(() => self.skipWaiting())); });",
    "self.addEventListener('activate', (e) => { e.waitUntil(self.clients.claim()); });",
    '',
    "self.addEventListener('fetch', (e) => {",
    '  const url = new URL(e.request.url);',
    '  if (url.origin !== self.location.origin) return;',
    "  if (url.pathname === '/serviceWorker.js' || url.pathname === '/serviceWorker.manifest.json' || url.pathname.startsWith('/cas/')) return;",
    '  e.respondWith((async () => {',
    '    const m = manifest || (await loadManifest());',
    "    const norm = url.pathname === '/' ? '/index.html' : url.pathname;",
    '    const entry = m.routes[norm] || m.routes[url.pathname] || (m.spaFallback ? m.routes[m.spaFallback] : null);',
    "    if (!entry) return new Response('Not Found', { status: 404 });",
    "    const casUrl = (m.casOrigin ? m.casOrigin.replace(/\\/+$/, '') : '') + '/' + entry.casPath;",
    '    const cache = await caches.open(CACHE_NAME);',
    '    let cached = await cache.match(casUrl);',
    '    if (!cached) {',
    "      const netRes = await fetch(casUrl, { mode: m.casOrigin ? 'cors' : 'same-origin' });",
    '      const buf = await netRes.arrayBuffer();',
    '      const actual = await sha512Hex(buf);',
    "      if (actual !== entry.sha512) return new Response('CAS SHA-512 Mismatch', { status: 502 });",
    '      cached = new Response(buf, {',
    '        status: 200,',
    '        headers: withIsolationHeaders({}, entry.contentType, entry.sha512, m.coopCoep),',
    '      });',
    '      await cache.put(casUrl, cached.clone());',
    '    }',
    '    return cached;',
    '  })());',
    '});',
    '',
  ].join('\n');
}

/**
 * Ingests `inputDir`, deduplicates all files into `outDir/cas/v11/files/<aa>/<sha512>`,
 * and emits `index.html`, `serviceWorker.js`, and `serviceWorker.manifest.json`.
 */
export function buildWebSwTarget(opts: WebSwTargetOptions): WebSwManifest {
  const inputDir = resolve(opts.inputDir);
  const outDir = resolve(opts.outDir);
  const casOrigin = (opts.casOrigin ?? '').replace(/\/+$/, '');
  const enableCoopCoep = opts.enableCoopCoep ?? true;

  mkdirSync(outDir, { recursive: true });
  const files = walkFiles(inputDir).sort();
  const routes: Record<string, WebSwRouteEntry> = {};
  const uniqueShas = new Set<string>();

  for (const full of files) {
    const rel = relative(inputDir, full).replace(/\\/g, '/');
    const routePath = `/${rel}`;
    const bytes = readFileSync(full);
    const sha512 = createHash('sha512').update(bytes).digest('hex');
    const casRel = `cas/v11/files/${sha512.slice(0, 2)}/${sha512}`;

    if (!uniqueShas.has(sha512)) {
      uniqueShas.add(sha512);
      const casDest = join(outDir, casRel);
      mkdirSync(resolve(casDest, '..'), { recursive: true });
      writeFileSync(casDest, bytes);
    }

    routes[routePath] = {
      sha512,
      casPath: casRel,
      contentType: mimeFor(full),
      bytes: bytes.byteLength,
    };
  }

  const manifest: WebSwManifest = {
    schema: 'stealify-web-sw-manifest-v1',
    abiMagic: '0x33564742',
    casLayout: 'v11',
    casOrigin,
    coopCoep: enableCoopCoep,
    spaFallback: opts.spaFallback ?? null,
    routeCount: Object.keys(routes).length,
    uniqueBlobs: uniqueShas.size,
    routes,
  };

  writeFileSync(join(outDir, 'index.html'), emitTargetWebBootstrapHtml(opts.title ?? 'Stealify Web App'), 'utf8');
  writeFileSync(join(outDir, 'serviceWorker.js'), emitTargetWebServiceWorkerJs(), 'utf8');
  writeFileSync(join(outDir, 'serviceWorker.manifest.json'), JSON.stringify(manifest, null, 2) + '\n', 'utf8');

  return manifest;
}

if (import.meta.url === `file:///${process.argv[1]?.replace(/\\/g, '/')}`) {
  const args = process.argv.slice(2);
  const get = (flag: string) => args.find((a) => a.startsWith(`${flag}=`))?.slice(flag.length + 1);
  const inputDir = get('--in');
  const outDir = get('--out');
  if (!inputDir || !outDir) {
    console.error('Usage: stealify b8g-build/src/web-sw-target.mts --in=<dir> --out=<dir> [--cas-origin=<url>] [--spa-fallback=/index.html]');
    process.exit(1);
  }
  const m = buildWebSwTarget({
    inputDir,
    outDir,
    casOrigin: get('--cas-origin') ?? '',
    spaFallback: get('--spa-fallback'),
  });
  console.log(
    `[stealify target:web] Emitted ${m.routeCount} routes (${m.uniqueBlobs} unique CAS blobs, COOP/COEP=${m.coopCoep}, casOrigin="${m.casOrigin || 'same-origin'}") -> ${outDir}`,
  );
}

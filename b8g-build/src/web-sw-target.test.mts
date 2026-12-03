/* SPDX-License-Identifier: BSD-3-Clause */
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { buildWebSwTarget } from './web-sw-target.mts';

describe('stealify/b8g — target:web Folder-to-CAS ServiceWorker + COOP/COEP Builder', () => {
  it('ingests a folder, deduplicates identical files into CAS, sets configurable casOrigin, and emits COOP/COEP serviceWorker.js', () => {
    const srcDir = mkdtempSync(join(tmpdir(), 'stealify-web-in-'));
    const outDir = mkdtempSync(join(tmpdir(), 'stealify-web-out-'));
    try {
      mkdirSync(join(srcDir, 'blog'), { recursive: true });
      writeFileSync(join(srcDir, 'index.html'), '<h1>Home</h1>', 'utf8');
      writeFileSync(join(srcDir, 'blog', 'post.html'), '<h1>Home</h1>', 'utf8'); // identical content -> deduplicated!
      writeFileSync(join(srcDir, 'app.js'), 'console.log("B8G_ARENA_V1");', 'utf8');

      const manifest = buildWebSwTarget({
        inputDir: srcDir,
        outDir,
        casOrigin: 'https://cas.awesome-os.example/',
        spaFallback: '/index.html',
        enableCoopCoep: true,
      });

      assert.equal(manifest.schema, 'stealify-web-sw-manifest-v1');
      assert.equal(manifest.casOrigin, 'https://cas.awesome-os.example');
      assert.equal(manifest.coopCoep, true);
      assert.equal(manifest.routeCount, 3);
      assert.equal(manifest.uniqueBlobs, 2); // index.html + blog/post.html share 1 SHA-512 CAS blob!
      assert.equal(manifest.routes['/index.html'].sha512, manifest.routes['/blog/post.html'].sha512);

      // Verify output files on disk
      assert.equal(existsSync(join(outDir, 'index.html')), true);
      assert.equal(existsSync(join(outDir, 'serviceWorker.js')), true);
      assert.equal(existsSync(join(outDir, 'serviceWorker.manifest.json')), true);
      assert.equal(existsSync(join(outDir, manifest.routes['/app.js'].casPath)), true);

      const swJs = readFileSync(join(outDir, 'serviceWorker.js'), 'utf8');
      assert.ok(swJs.includes("'Cross-Origin-Opener-Policy', 'same-origin'"));
      assert.ok(swJs.includes("'Cross-Origin-Embedder-Policy', 'require-corp'"));
      assert.ok(swJs.includes("crypto.subtle.digest('SHA-512'"));
    } finally {
      rmSync(srcDir, { recursive: true, force: true });
      rmSync(outDir, { recursive: true, force: true });
    }
  });
});

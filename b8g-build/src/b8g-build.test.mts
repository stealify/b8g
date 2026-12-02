import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  B8G_ABI_HEADER_SIZE,
  B8G_ABI_MAGIC_V3,
  B8gCasStore,
  TOOLCHAIN_BACKENDS,
  buildSingleSplitArtifact,
  checkAbiCompat,
  compileCWithZig,
  computeHermeticCasKey,
  decodeAbiHeader,
  encodeAbiHeader,
  lookupDebugSymbol,
  sha256Hex,
  verifyDeterminism,
} from './index.mts';

const __dirname = dirname(fileURLToPath(import.meta.url));
const WORKSPACE_ROOT = resolve(__dirname, '..', '..');

describe('b8g-build standalone runtime', () => {
  it('registers all 4 toolchain backends (cxx, rust, zig, wasi)', () => {
    const keys = Object.keys(TOOLCHAIN_BACKENDS).sort();
    assert.deepEqual(keys, ['cxx', 'rust', 'wasi', 'zig']);
    for (const kind of ['cxx', 'rust', 'zig', 'wasi'] as const) {
      const desc = TOOLCHAIN_BACKENDS[kind];
      assert.equal(desc.kind, kind);
      assert.equal(desc.casPackExtension, '.b8p');
      assert.equal(desc.supportsSplitSidecar, true);
      assert.equal(desc.supportsWasi, true);
      assert.ok(desc.sourceExtensions.length > 0);
    }
  });

  it('computes order-invariant hermetic CAS keys and invalidates on any input change', () => {
    const base = {
      toolchain: 'cxx' as const,
      compilerVersion: 'zig-0.14.1',
      targetTriple: 'x86_64-windows-gnu',
      flags: ['-O2', '-std=c11', '-Wall'],
      sourceDigest: sha256Hex('int main(void) { return 0; }'),
      depDigests: ['a.h:1111', 'b.h:2222'],
      schemaHash: '0xabcdef0123456789',
    };

    const keyBase = computeHermeticCasKey(base);
    const keyReordered = computeHermeticCasKey({
      ...base,
      flags: ['-Wall', '-std=c11', '-O2'],
      depDigests: ['b.h:2222', 'a.h:1111'],
    });
    assert.equal(keyBase, keyReordered);

    const keyDiffFlag = computeHermeticCasKey({
      ...base,
      flags: ['-O3', '-std=c11', '-Wall'],
    });
    assert.notEqual(keyBase, keyDiffFlag);

    const keyDiffHeader = computeHermeticCasKey({
      ...base,
      depDigests: ['a.h:1111', 'b.h:3333'],
    });
    assert.notEqual(keyBase, keyDiffHeader);

    const keyDiffSchema = computeHermeticCasKey({
      ...base,
      schemaHash: '0x9999999999999999',
    });
    assert.notEqual(keyBase, keyDiffSchema);

    const keyDiffTarget = computeHermeticCasKey({
      ...base,
      targetTriple: 'wasm32-wasi',
    });
    assert.notEqual(keyBase, keyDiffTarget);
  });

  it('persists blobs atomically in B8gCasStore with accurate hit/miss stats', () => {
    const dir = mkdtempSync(join(tmpdir(), 'b8g-cas-test-'));
    try {
      const store = new B8gCasStore(dir);
      const key = sha256Hex('cas-unit-key');
      const payload = Buffer.from('hermetic-b8p-object-bytes');

      assert.equal(store.has(key), false);
      assert.equal(store.get(key), null);

      const meta = store.put(key, payload, { toolchain: 'zig', targetTriple: 'wasm32-wasi' });
      assert.equal(meta.byteLength, payload.byteLength);
      assert.equal(meta.contentSha256, sha256Hex(payload));
      assert.equal(store.has(key), true);

      const hit = store.get(key);
      assert.ok(hit !== null);
      assert.deepEqual(hit, payload);

      const stats = store.stats();
      assert.equal(stats.misses, 1);
      assert.equal(stats.hits, 1);
      assert.equal(stats.puts, 1);
      assert.equal(stats.entryCount, 1);
      assert.equal(stats.bytesStored, payload.byteLength);

      // Re-open store from disk to verify persistence.
      const reopened = new B8gCasStore(dir);
      assert.equal(reopened.has(key), true);
      assert.deepEqual(reopened.get(key), payload);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('enforces append-only 32-byte B8gAbiHeader encode/decode and checkAbiCompat', () => {
    const schemaHash = 0x0102030405060708n;
    const header = {
      magic: B8G_ABI_MAGIC_V3,
      abiVersion: 4,
      headerSize: B8G_ABI_HEADER_SIZE,
      flags: 0x00000001,
      reserved: 0,
      schemaHash,
      buildId: 0xfedcba9876543210n,
    };

    const encoded = encodeAbiHeader(header);
    assert.equal(encoded.byteLength, 32);

    const decoded = decodeAbiHeader(encoded);
    assert.deepEqual(decoded, header);

    assert.equal(checkAbiCompat(decoded, 1, schemaHash).compatible, true);
    assert.equal(checkAbiCompat(decoded, 4, schemaHash).compatible, true);
    assert.equal(checkAbiCompat(decoded, 5, schemaHash).compatible, false);
    assert.equal(checkAbiCompat(decoded, 1, 0xffffffffffffffffn).compatible, false);
    assert.equal(checkAbiCompat({ ...decoded, magic: 0x12345678 }, 1, schemaHash).compatible, false);
    assert.equal(checkAbiCompat({ ...decoded, headerSize: 24 }, 1, schemaHash).compatible, false);
  });

  it('emits single-build split prod/devops artifacts and gates symbol lookup by persona', () => {
    const result = buildSingleSplitArtifact({
      toolchain: 'rust',
      targetTriple: 'x86_64-pc-windows-msvc',
      abiVersion: 3,
      schemaHash: 0x2233445566778899n,
      payload: Buffer.from('stripped-consumer-binary'),
      symbols: {
        '0x401000': { symbol: 'kernel_dispatch', file: 'src/dispatch.rs', line: 88 },
      },
    });

    const { productionArtifact, debugSidecar } = result;
    assert.equal(productionArtifact.persona, 'consumer');
    assert.equal(productionArtifact.consumerDebugBytes, 0);
    assert.equal(debugSidecar.persona, 'devops');
    assert.equal(productionArtifact.buildId, debugSidecar.buildId);
    assert.equal(productionArtifact.abiHeaderBytes.byteLength, 32);

    const consumerRes = lookupDebugSymbol(debugSidecar, productionArtifact.buildId, '0x401000', 'consumer');
    assert.equal(consumerRes.allowed, false);
    assert.equal(consumerRes.found, false);

    for (const allowedPlane of ['devops', 'creator', 'kernel-audit'] as const) {
      const res = lookupDebugSymbol(debugSidecar, productionArtifact.buildId, '401000', allowedPlane);
      assert.equal(res.allowed, true);
      assert.equal(res.found, true);
      assert.equal(res.entry?.symbol, 'kernel_dispatch');
    }

    const wrongBuild = lookupDebugSymbol(debugSidecar, 'deadbeef00000000', '0x401000', 'devops');
    assert.equal(wrongBuild.allowed, true);
    assert.equal(wrongBuild.found, false);
  });

  it('verifies determinism on cold vs cached builds and detects nondeterminism', async () => {
    const det = await verifyDeterminism(() => Buffer.from('deterministic-output-bytes'));
    assert.equal(det.deterministic, true);
    assert.equal(det.coldDigest, det.cachedDigest);

    const nonDet = await verifyDeterminism(({ runIndex }) =>
      Buffer.from(runIndex === 0 ? 'cold-bytes' : 'different-cached-bytes'),
    );
    assert.equal(nonDet.deterministic, false);
    assert.notEqual(nonDet.coldDigest, nonDet.cachedDigest);
  });

  it('performs live Zig C11 compilation with b8g_abi_header.h, CAS hit, and determinism proof', async (t) => {
    const casDir = mkdtempSync(join(tmpdir(), 'b8g-zig-live-'));
    try {
      const cas = new B8gCasStore(casDir);
      const sourceCode = [
        '#include "b8g-build/src/b8g_abi_header.h"',
        'int b8g_live_check(const B8gAbiHeader *hdr) {',
        '  return b8g_abi_header_is_compatible(hdr, 2, 0x0102030405060708ULL);',
        '}',
      ].join('\n');

      const compileOpts = {
        sourceCode,
        includeDirs: [WORKSPACE_ROOT],
        depFiles: [join(__dirname, 'b8g_abi_header.h')],
        schemaHash: '0x0102030405060708',
        casStore: cas,
        cwd: WORKSPACE_ROOT,
      };

      let cold;
      try {
        cold = compileCWithZig(compileOpts);
      } catch (e) {
        if (String(e).includes('Unable to locate Zig')) {
          t.skip('Zig not installed (zero-Zig b8g-cc mode)');
          return;
        }
        throw e;
      }
      assert.equal(cold.cacheHit, false);
      assert.ok(cold.objectBytes.byteLength > 0);

      const warm = compileCWithZig(compileOpts);
      assert.equal(warm.cacheHit, true);
      assert.equal(warm.casKey, cold.casKey);
      assert.equal(warm.sha256, cold.sha256);

      const det = await verifyDeterminism(() => compileCWithZig(compileOpts).objectBytes);
      assert.equal(det.deterministic, true);
      assert.equal(det.coldDigest, cold.sha256);
    } finally {
      rmSync(casDir, { recursive: true, force: true });
    }
  });
});

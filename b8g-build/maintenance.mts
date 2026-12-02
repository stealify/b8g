import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  B8G_ABI_HEADER_SIZE,
  B8G_ABI_MAGIC_V3,
  B8gCasStore,
  TOOLCHAIN_BACKENDS,
  buildSingleSplitArtifact,
  checkAbiCompat,
  compileCWithZig,
  decodeAbiHeader,
  encodeAbiHeader,
  lookupDebugSymbol,
  verifyDeterminism,
} from './src/index.mts';

const __dirname = dirname(fileURLToPath(import.meta.url));
const WORKSPACE_ROOT = resolve(__dirname, '..');

function printBackends(): void {
  console.log('b8g-build registered toolchain backends:');
  for (const backend of Object.values(TOOLCHAIN_BACKENDS)) {
    console.log(
      `  - ${backend.kind.padEnd(5)} | ${backend.displayName} | default=${backend.defaultTarget} | cas=${backend.casPackExtension}`,
    );
  }
}

async function runVerifyDeterminism(): Promise<void> {
  const casDir = mkdtempSync(join(tmpdir(), 'b8g-build-det-'));
  try {
    const cas = new B8gCasStore(casDir);
    const sourceCode = [
      '#include "b8g-build/src/b8g_abi_header.h"',
      'int b8g_det_probe(const B8gAbiHeader *h) {',
      '  return b8g_abi_header_is_compatible(h, 1, 0x1122334455667788ULL);',
      '}',
    ].join('\n');

    const report = await verifyDeterminism(() => {
      const res = compileCWithZig({
        sourceCode,
        includeDirs: [WORKSPACE_ROOT],
        depFiles: [join(__dirname, 'src', 'b8g_abi_header.h')],
        schemaHash: '0x1122334455667788',
        casStore: cas,
        cwd: WORKSPACE_ROOT,
      });
      return res.objectBytes;
    });

    if (!report.deterministic) {
      throw new Error(
        `Determinism verification FAILED: cold=${report.coldDigest} cached=${report.cachedDigest}`,
      );
    }

    const stats = cas.stats();
    console.log(
      `[PASS] verify-determinism: sha256=${report.coldDigest} bytes=${report.byteLength} coldMs=${report.coldMs.toFixed(1)} cachedMs=${report.cachedMs.toFixed(1)} casHits=${stats.hits} casMisses=${stats.misses}`,
    );
  } finally {
    rmSync(casDir, { recursive: true, force: true });
  }
}

async function runVerify(): Promise<void> {
  printBackends();

  const expectedSchema = 0x534348454d413031n;
  const split = buildSingleSplitArtifact({
    toolchain: 'cxx',
    targetTriple: 'x86_64-windows-gnu',
    abiVersion: 3,
    schemaHash: expectedSchema,
    payload: new TextEncoder().encode('b8g-prod-payload-v3'),
    symbols: {
      '0x1000': { symbol: 'b8g_entry', file: 'src/main.c', line: 42 },
    },
  });

  if (split.productionArtifact.consumerDebugBytes !== 0) {
    throw new Error('Consumer production artifact must contain 0 debug bytes');
  }
  if (split.productionArtifact.buildId !== split.debugSidecar.buildId) {
    throw new Error('Split artifact and sidecar buildId mismatch');
  }

  const decoded = decodeAbiHeader(encodeAbiHeader(split.productionArtifact.abiHeader));
  if (decoded.magic !== B8G_ABI_MAGIC_V3 || decoded.headerSize !== B8G_ABI_HEADER_SIZE) {
    throw new Error('B8gAbiHeader encode/decode roundtrip failed');
  }

  const compat = checkAbiCompat(decoded, 1, expectedSchema);
  if (!compat.compatible) {
    throw new Error(`ABI compatibility check failed: ${compat.reason}`);
  }

  const consumerLookup = lookupDebugSymbol(
    split.debugSidecar,
    split.productionArtifact.buildId,
    '0x1000',
    'consumer',
  );
  if (consumerLookup.allowed) {
    throw new Error('Consumer plane must not be allowed to query debug sidecar');
  }

  const devopsLookup = lookupDebugSymbol(
    split.debugSidecar,
    split.productionArtifact.buildId,
    '0x1000',
    'devops',
  );
  if (!devopsLookup.allowed || !devopsLookup.found || devopsLookup.entry?.symbol !== 'b8g_entry') {
    throw new Error('DevOps plane symbol lookup failed');
  }

  await runVerifyDeterminism();
  console.log('[PASS] b8g-build verify completed with 0 errors.');
}

function runTests(): void {
  execFileSync(process.execPath, ['--test', join(__dirname, 'src', 'b8g-build.test.mts')], {
    cwd: WORKSPACE_ROOT,
    stdio: 'inherit',
  });
}

async function main(): Promise<void> {
  const cmd = process.argv[2] ?? 'verify';
  switch (cmd) {
    case 'backends':
      printBackends();
      break;
    case 'verify-determinism':
      await runVerifyDeterminism();
      break;
    case 'verify':
      await runVerify();
      break;
    case 'test':
      runTests();
      break;
    default:
      console.error(`Unknown subcommand "${cmd}". Use: backends | verify-determinism | verify | test`);
      process.exitCode = 1;
  }
}

await main();

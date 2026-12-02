import { createHash, randomBytes } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

export type ToolchainKind = 'cxx' | 'rust' | 'zig' | 'wasi';

export type PersonaPlane = 'consumer' | 'creator' | 'devops' | 'kernel-audit';

export const B8G_ABI_MAGIC_V3 = 0x42384733;
export const B8G_ABI_HEADER_SIZE = 32;

export interface ToolchainBackendDescriptor {
  readonly kind: ToolchainKind;
  readonly displayName: string;
  readonly defaultCompiler: string;
  readonly defaultTarget: string;
  readonly sourceExtensions: readonly string[];
  readonly casPackExtension: '.b8p';
  readonly supportsSplitSidecar: boolean;
  readonly supportsWasi: boolean;
}

export const TOOLCHAIN_BACKENDS: Readonly<Record<ToolchainKind, ToolchainBackendDescriptor>> = {
  cxx: {
    kind: 'cxx',
    displayName: 'C / C++ (Zig Clang Hermetic CC)',
    defaultCompiler: 'zig cc',
    defaultTarget: 'x86_64-windows-gnu',
    sourceExtensions: ['.c', '.cc', '.cpp', '.cxx', '.h', '.hpp'],
    casPackExtension: '.b8p',
    supportsSplitSidecar: true,
    supportsWasi: true,
  },
  rust: {
    kind: 'rust',
    displayName: 'Rust (Hermetic rustc / Cargo-Free CAS)',
    defaultCompiler: 'rustc',
    defaultTarget: 'x86_64-pc-windows-msvc',
    sourceExtensions: ['.rs'],
    casPackExtension: '.b8p',
    supportsSplitSidecar: true,
    supportsWasi: true,
  },
  zig: {
    kind: 'zig',
    displayName: 'Zig (Native & Cross Hermetic Compiler)',
    defaultCompiler: 'zig',
    defaultTarget: 'x86_64-windows-gnu',
    sourceExtensions: ['.zig'],
    casPackExtension: '.b8p',
    supportsSplitSidecar: true,
    supportsWasi: true,
  },
  wasi: {
    kind: 'wasi',
    displayName: 'WASI (wasm32-wasi Portable Microkernel Module)',
    defaultCompiler: 'zig cc -target wasm32-wasi',
    defaultTarget: 'wasm32-wasi',
    sourceExtensions: ['.c', '.zig', '.rs', '.wat', '.wasm'],
    casPackExtension: '.b8p',
    supportsSplitSidecar: true,
    supportsWasi: true,
  },
};

export interface HermeticCasKeyRequest {
  readonly toolchain: ToolchainKind;
  readonly compilerVersion: string;
  readonly targetTriple: string;
  readonly flags: readonly string[];
  readonly sourceDigest: string;
  readonly depDigests: readonly string[];
  readonly schemaHash: string;
}

export function sha256Hex(data: Uint8Array | string): string {
  return createHash('sha256').update(data).digest('hex');
}

/**
 * Computes a deterministic SHA-256 CAS key over all hermetic build inputs.
 * Flags and dependency digests are sorted to guarantee order-invariance while
 * any single-bit mutation in flags, headers, compiler version, target, or
 * schema hash produces a completely distinct key.
 */
export function computeHermeticCasKey(req: HermeticCasKeyRequest): string {
  const sortedFlags = [...req.flags].sort();
  const sortedDepDigests = [...req.depDigests].sort();
  const canonicalPayload = JSON.stringify({
    v: 3,
    toolchain: req.toolchain,
    compilerVersion: req.compilerVersion,
    targetTriple: req.targetTriple,
    flags: sortedFlags,
    sourceDigest: req.sourceDigest,
    depDigests: sortedDepDigests,
    schemaHash: req.schemaHash,
  });
  return sha256Hex(canonicalPayload);
}

export interface B8gCasEntryMetadata {
  readonly key: string;
  readonly byteLength: number;
  readonly contentSha256: string;
  readonly createdAt: string;
  readonly toolchain?: ToolchainKind;
  readonly targetTriple?: string;
}

export interface B8gCasStats {
  readonly rootDir: string;
  readonly hits: number;
  readonly misses: number;
  readonly puts: number;
  readonly entryCount: number;
  readonly bytesStored: number;
}

/**
 * Persistent disk Content-Addressable Storage (.b8p) using atomic
 * write-then-rename for crash-safe concurrent builds.
 */
export class B8gCasStore {
  readonly rootDir: string;
  private hits = 0;
  private misses = 0;
  private puts = 0;

  constructor(rootDir: string) {
    this.rootDir = resolve(rootDir);
    mkdirSync(join(this.rootDir, 'blobs'), { recursive: true });
    mkdirSync(join(this.rootDir, 'meta'), { recursive: true });
  }

  private assertValidKey(key: string): void {
    if (!/^[a-f0-9]{16,128}$/i.test(key)) {
      throw new Error(`Invalid CAS key format: ${key}`);
    }
  }

  private blobPath(key: string): string {
    const prefix = key.slice(0, 2);
    return join(this.rootDir, 'blobs', prefix, `${key}.b8p`);
  }

  private metaPath(key: string): string {
    const prefix = key.slice(0, 2);
    return join(this.rootDir, 'meta', prefix, `${key}.json`);
  }

  private atomicWrite(targetPath: string, data: Uint8Array | string): void {
    const dir = dirname(targetPath);
    mkdirSync(dir, { recursive: true });
    const tmpPath = `${targetPath}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
    try {
      writeFileSync(tmpPath, data);
      renameSync(tmpPath, targetPath);
    } catch (err) {
      if (existsSync(tmpPath)) {
        try {
          unlinkSync(tmpPath);
        } catch {
          // Ignore cleanup error on failed write.
        }
      }
      throw err;
    }
  }

  has(key: string): boolean {
    this.assertValidKey(key);
    return existsSync(this.blobPath(key));
  }

  get(key: string): Buffer | null {
    this.assertValidKey(key);
    const path = this.blobPath(key);
    if (!existsSync(path)) {
      this.misses += 1;
      return null;
    }
    this.hits += 1;
    return readFileSync(path);
  }

  put(
    key: string,
    data: Uint8Array,
    extra?: { readonly toolchain?: ToolchainKind; readonly targetTriple?: string },
  ): B8gCasEntryMetadata {
    this.assertValidKey(key);
    const bytes = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
    this.atomicWrite(this.blobPath(key), bytes);
    const meta: B8gCasEntryMetadata = {
      key,
      byteLength: bytes.byteLength,
      contentSha256: sha256Hex(bytes),
      createdAt: new Date().toISOString(),
      toolchain: extra?.toolchain,
      targetTriple: extra?.targetTriple,
    };
    this.atomicWrite(this.metaPath(key), JSON.stringify(meta, null, 2));
    this.puts += 1;
    return meta;
  }

  stats(): B8gCasStats {
    const blobsRoot = join(this.rootDir, 'blobs');
    let entryCount = 0;
    let bytesStored = 0;
    if (existsSync(blobsRoot)) {
      for (const prefixDir of readdirSync(blobsRoot)) {
        const subPath = join(blobsRoot, prefixDir);
        const subStat = statSync(subPath);
        if (!subStat.isDirectory()) continue;
        for (const file of readdirSync(subPath)) {
          if (!file.endsWith('.b8p')) continue;
          const fileStat = statSync(join(subPath, file));
          entryCount += 1;
          bytesStored += fileStat.size;
        }
      }
    }
    return {
      rootDir: this.rootDir,
      hits: this.hits,
      misses: this.misses,
      puts: this.puts,
      entryCount,
      bytesStored,
    };
  }
}

export interface B8gAbiHeader {
  readonly magic: number;
  readonly abiVersion: number;
  readonly headerSize: number;
  readonly flags: number;
  readonly reserved: number;
  readonly schemaHash: bigint;
  readonly buildId: bigint;
}

export interface AbiCompatResult {
  readonly compatible: boolean;
  readonly reason?: string;
}

export function encodeAbiHeader(header: B8gAbiHeader): Uint8Array {
  const buf = new ArrayBuffer(B8G_ABI_HEADER_SIZE);
  const view = new DataView(buf);
  view.setUint32(0, header.magic >>> 0, true);
  view.setUint16(4, header.abiVersion & 0xffff, true);
  view.setUint16(6, header.headerSize & 0xffff, true);
  view.setUint32(8, header.flags >>> 0, true);
  view.setUint32(12, header.reserved >>> 0, true);
  view.setBigUint64(16, BigInt.asUintN(64, header.schemaHash), true);
  view.setBigUint64(24, BigInt.asUintN(64, header.buildId), true);
  return new Uint8Array(buf);
}

export function decodeAbiHeader(bytes: Uint8Array): B8gAbiHeader {
  if (bytes.byteLength < B8G_ABI_HEADER_SIZE) {
    throw new Error(`Expected at least ${B8G_ABI_HEADER_SIZE} bytes for B8gAbiHeader, got ${bytes.byteLength}`);
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, B8G_ABI_HEADER_SIZE);
  return {
    magic: view.getUint32(0, true),
    abiVersion: view.getUint16(4, true),
    headerSize: view.getUint16(6, true),
    flags: view.getUint32(8, true),
    reserved: view.getUint32(12, true),
    schemaHash: view.getBigUint64(16, true),
    buildId: view.getBigUint64(24, true),
  };
}

/**
 * Append-only B8gAbiHeader compatibility gate.
 */
export function checkAbiCompat(
  provider: B8gAbiHeader,
  minVersion: number,
  expectedSchemaHash: bigint,
): AbiCompatResult {
  if (provider.magic !== B8G_ABI_MAGIC_V3) {
    return {
      compatible: false,
      reason: `Invalid ABI magic: expected 0x${B8G_ABI_MAGIC_V3.toString(16)}, got 0x${provider.magic.toString(16)}`,
    };
  }
  if (provider.headerSize !== B8G_ABI_HEADER_SIZE) {
    return {
      compatible: false,
      reason: `Invalid ABI header size: expected ${B8G_ABI_HEADER_SIZE}, got ${provider.headerSize}`,
    };
  }
  if (provider.abiVersion < minVersion) {
    return {
      compatible: false,
      reason: `ABI version ${provider.abiVersion} is older than required minimum ${minVersion}`,
    };
  }
  if (provider.schemaHash !== expectedSchemaHash) {
    return {
      compatible: false,
      reason: `Schema hash mismatch: expected 0x${expectedSchemaHash.toString(16)}, got 0x${provider.schemaHash.toString(16)}`,
    };
  }
  return { compatible: true };
}

export interface DebugSymbolEntry {
  readonly symbol: string;
  readonly file: string;
  readonly line: number;
}

export interface SplitBuildRequest {
  readonly toolchain: ToolchainKind;
  readonly targetTriple: string;
  readonly abiVersion: number;
  readonly schemaHash: bigint;
  readonly payload: Uint8Array;
  readonly symbols: Readonly<Record<string, DebugSymbolEntry>>;
  readonly flags?: number;
}

export interface ProductionArtifact {
  readonly persona: 'consumer';
  readonly buildId: string;
  readonly consumerDebugBytes: 0;
  readonly toolchain: ToolchainKind;
  readonly targetTriple: string;
  readonly abiHeader: B8gAbiHeader;
  readonly abiHeaderBytes: Uint8Array;
  readonly payload: Uint8Array;
  readonly payloadSha256: string;
}

export interface DebugSidecar {
  readonly persona: 'devops';
  readonly buildId: string;
  readonly toolchain: ToolchainKind;
  readonly targetTriple: string;
  readonly symbols: Readonly<Record<string, DebugSymbolEntry>>;
  readonly sidecarSha256: string;
}

export interface SplitBuildResult {
  readonly productionArtifact: ProductionArtifact;
  readonly debugSidecar: DebugSidecar;
}

function normalizeAddrHex(addrHex: string): string {
  const cleaned = addrHex.trim().toLowerCase();
  return cleaned.startsWith('0x') ? cleaned : `0x${cleaned}`;
}

/**
 * Single-build Prod/DevOps Split-Sidecar emitter:
 * produces a zero-debug-byte consumer artifact paired with a bit-exact
 * buildId debug sidecar for devops / creator / kernel-audit planes.
 */
export function buildSingleSplitArtifact(req: SplitBuildRequest): SplitBuildResult {
  const payloadCopy = new Uint8Array(req.payload);
  const payloadSha256 = sha256Hex(payloadCopy);

  const normalizedSymbols: Record<string, DebugSymbolEntry> = {};
  for (const key of Object.keys(req.symbols).sort()) {
    normalizedSymbols[normalizeAddrHex(key)] = req.symbols[key];
  }

  const buildIdDigest = sha256Hex(
    JSON.stringify({
      toolchain: req.toolchain,
      targetTriple: req.targetTriple,
      abiVersion: req.abiVersion,
      schemaHash: req.schemaHash.toString(16),
      payloadSha256,
    }),
  );
  const buildId = buildIdDigest.slice(0, 16);
  const buildIdU64 = BigInt(`0x${buildId}`);

  const abiHeader: B8gAbiHeader = {
    magic: B8G_ABI_MAGIC_V3,
    abiVersion: req.abiVersion,
    headerSize: B8G_ABI_HEADER_SIZE,
    flags: req.flags ?? 0,
    reserved: 0,
    schemaHash: BigInt.asUintN(64, req.schemaHash),
    buildId: buildIdU64,
  };
  const abiHeaderBytes = encodeAbiHeader(abiHeader);

  const productionArtifact: ProductionArtifact = {
    persona: 'consumer',
    buildId,
    consumerDebugBytes: 0,
    toolchain: req.toolchain,
    targetTriple: req.targetTriple,
    abiHeader,
    abiHeaderBytes,
    payload: payloadCopy,
    payloadSha256,
  };

  const sidecarSha256 = sha256Hex(
    JSON.stringify({
      buildId,
      toolchain: req.toolchain,
      targetTriple: req.targetTriple,
      symbols: normalizedSymbols,
    }),
  );

  const debugSidecar: DebugSidecar = {
    persona: 'devops',
    buildId,
    toolchain: req.toolchain,
    targetTriple: req.targetTriple,
    symbols: normalizedSymbols,
    sidecarSha256,
  };

  return { productionArtifact, debugSidecar };
}

export interface DebugSymbolLookupResult {
  readonly allowed: boolean;
  readonly found: boolean;
  readonly entry?: DebugSymbolEntry;
  readonly reason?: string;
}

/**
 * Persona-gated symbol lookup against a DebugSidecar.
 * Denies 'consumer' plane access and enforces bit-exact buildId matching.
 */
export function lookupDebugSymbol(
  sidecar: DebugSidecar,
  buildId: string,
  addrHex: string,
  persona: PersonaPlane,
): DebugSymbolLookupResult {
  if (persona === 'consumer') {
    return {
      allowed: false,
      found: false,
      reason: 'Persona "consumer" is forbidden from accessing DevOps debug sidecar symbols',
    };
  }
  if (sidecar.buildId !== buildId) {
    return {
      allowed: true,
      found: false,
      reason: `Build ID mismatch: sidecar has ${sidecar.buildId}, requested ${buildId}`,
    };
  }
  const key = normalizeAddrHex(addrHex);
  const entry = sidecar.symbols[key];
  if (!entry) {
    return {
      allowed: true,
      found: false,
      reason: `No symbol mapped at address ${key}`,
    };
  }
  return {
    allowed: true,
    found: true,
    entry,
  };
}

export interface DeterminismContext {
  readonly cold: boolean;
  readonly runIndex: number;
}

export interface DeterminismReport {
  readonly deterministic: boolean;
  readonly coldDigest: string;
  readonly cachedDigest: string;
  readonly byteLength: number;
  readonly coldMs: number;
  readonly cachedMs: number;
}

/**
 * Executes a cold compile followed by a cached compile and verifies
 * bit-exact SHA-256 digest equality across both outputs.
 */
export async function verifyDeterminism(
  compileFn: (ctx: DeterminismContext) => Uint8Array | Promise<Uint8Array>,
): Promise<DeterminismReport> {
  const coldStart = performance.now();
  const coldBytes = await compileFn({ cold: true, runIndex: 0 });
  const coldMs = performance.now() - coldStart;

  const cachedStart = performance.now();
  const cachedBytes = await compileFn({ cold: false, runIndex: 1 });
  const cachedMs = performance.now() - cachedStart;

  const coldDigest = sha256Hex(coldBytes);
  const cachedDigest = sha256Hex(cachedBytes);

  return {
    deterministic: coldDigest === cachedDigest && coldBytes.byteLength === cachedBytes.byteLength,
    coldDigest,
    cachedDigest,
    byteLength: coldBytes.byteLength,
    coldMs,
    cachedMs,
  };
}

export interface ZigBinaryInfo {
  readonly executable: string;
  readonly viaCmd: boolean;
  readonly version: string;
}

export function resolveZigBinary(cwd: string = process.cwd()): ZigBinaryInfo {
  const candidates: Array<{ executable: string; viaCmd: boolean }> = [];
  if (process.platform === 'win32') {
    const localCmd = resolve(cwd, 'bin', 'zig.cmd');
    if (existsSync(localCmd)) {
      candidates.push({ executable: localCmd, viaCmd: true });
    }
    const parentCmd = resolve(cwd, '..', 'bin', 'zig.cmd');
    if (existsSync(parentCmd)) {
      candidates.push({ executable: parentCmd, viaCmd: true });
    }
    candidates.push({ executable: 'zig', viaCmd: false });
  } else {
    const localBin = resolve(cwd, 'bin', 'zig');
    if (existsSync(localBin)) {
      candidates.push({ executable: localBin, viaCmd: false });
    }
    candidates.push({ executable: 'zig', viaCmd: false });
  }

  for (const candidate of candidates) {
    try {
      const out = runZigSync(candidate.executable, candidate.viaCmd, ['version'], cwd);
      const version = out.trim();
      if (version.length > 0) {
        return {
          executable: candidate.executable,
          viaCmd: candidate.viaCmd,
          version,
        };
      }
    } catch {
      // Try next candidate.
    }
  }

  throw new Error('Unable to locate Zig compiler (checked .\\bin\\zig.cmd and PATH).');
}

function runZigSync(executable: string, viaCmd: boolean, args: readonly string[], cwd: string): string {
  if (viaCmd) {
    return execFileSync('cmd.exe', ['/d', '/s', '/c', executable, ...args], {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  }
  return execFileSync(executable, [...args], {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

export interface ZigCompileOptions {
  readonly sourcePath?: string;
  readonly sourceCode?: string;
  readonly targetTriple?: string;
  readonly flags?: readonly string[];
  readonly includeDirs?: readonly string[];
  readonly depFiles?: readonly string[];
  readonly schemaHash?: string;
  readonly casStore?: B8gCasStore;
  readonly outputPath?: string;
  readonly cwd?: string;
}

export interface ZigCompileResult {
  readonly objectBytes: Buffer;
  readonly sha256: string;
  readonly casKey: string;
  readonly cacheHit: boolean;
  readonly compilerVersion: string;
  readonly targetTriple: string;
  readonly toolchain: ToolchainKind;
  readonly command: readonly string[];
}

/**
 * Live hermetic C11 / wasm32-wasi compiler driver backed by `zig cc` and
 * optional persistent `.b8p` B8gCasStore caching (zero WSL).
 */
export function compileCWithZig(opts: ZigCompileOptions): ZigCompileResult {
  const cwd = opts.cwd ? resolve(opts.cwd) : process.cwd();
  const zig = resolveZigBinary(cwd);

  if (!opts.sourcePath && opts.sourceCode === undefined) {
    throw new Error('compileCWithZig requires either sourcePath or sourceCode');
  }

  const targetTriple = opts.targetTriple ?? 'x86_64-windows-gnu';
  const toolchain: ToolchainKind = targetTriple.startsWith('wasm32-wasi') ? 'wasi' : 'cxx';
  const includeDirs = opts.includeDirs ?? [];
  const baseFlags = opts.flags ?? ['-std=c11', '-O2', '-Wall', '-Wextra', '-Werror'];
  const allFlags = [
    ...baseFlags,
    ...includeDirs.map((dir) => `-I${resolve(cwd, dir)}`),
  ];

  const sourceBytes = opts.sourcePath
    ? readFileSync(resolve(cwd, opts.sourcePath))
    : Buffer.from(opts.sourceCode ?? '', 'utf8');
  const sourceDigest = sha256Hex(sourceBytes);

  const depDigests: string[] = [];
  for (const dep of opts.depFiles ?? []) {
    const depAbs = resolve(cwd, dep);
    depDigests.push(`${dep}:${sha256Hex(readFileSync(depAbs))}`);
  }

  const schemaHash = opts.schemaHash ?? '0x0000000000000000';
  const casKey = computeHermeticCasKey({
    toolchain,
    compilerVersion: `zig-${zig.version}`,
    targetTriple,
    flags: allFlags,
    sourceDigest,
    depDigests,
    schemaHash,
  });

  const command = ['zig', 'cc', '-target', targetTriple, ...allFlags, '-c'];

  if (opts.casStore) {
    const cached = opts.casStore.get(casKey);
    if (cached !== null) {
      if (opts.outputPath) {
        mkdirSync(dirname(resolve(cwd, opts.outputPath)), { recursive: true });
        writeFileSync(resolve(cwd, opts.outputPath), cached);
      }
      return {
        objectBytes: cached,
        sha256: sha256Hex(cached),
        casKey,
        cacheHit: true,
        compilerVersion: zig.version,
        targetTriple,
        toolchain,
        command,
      };
    }
  }

  const scratchDir = join(tmpdir(), `b8g-build-${process.pid}-${randomBytes(6).toString('hex')}`);
  mkdirSync(scratchDir, { recursive: true });

  const inputFile = opts.sourcePath
    ? resolve(cwd, opts.sourcePath)
    : join(scratchDir, 'unit.c');
  const tempOut = join(scratchDir, 'unit.o');

  try {
    if (!opts.sourcePath) {
      writeFileSync(inputFile, sourceBytes);
    }

    const zigArgs = [
      'cc',
      '-target',
      targetTriple,
      ...allFlags,
      '-c',
      inputFile,
      '-o',
      tempOut,
    ];
    runZigSync(zig.executable, zig.viaCmd, zigArgs, cwd);

    const objectBytes = readFileSync(tempOut);
    if (opts.casStore) {
      opts.casStore.put(casKey, objectBytes, { toolchain, targetTriple });
    }
    if (opts.outputPath) {
      mkdirSync(dirname(resolve(cwd, opts.outputPath)), { recursive: true });
      writeFileSync(resolve(cwd, opts.outputPath), objectBytes);
    }

    return {
      objectBytes,
      sha256: sha256Hex(objectBytes),
      casKey,
      cacheHit: false,
      compilerVersion: zig.version,
      targetTriple,
      toolchain,
      command,
    };
  } finally {
    for (const f of [tempOut, opts.sourcePath ? '' : inputFile]) {
      if (f && existsSync(f)) {
        try {
          unlinkSync(f);
        } catch {
          // Ignore temp cleanup failure.
        }
      }
    }
  }
}

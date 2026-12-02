# Polyglot Adoption Guide: C/C++, Rust, Zig & WASI

`b8g-build` is designed for **zero build-system rewrites**. You keep your existing `CMakeLists.txt`, `build.ninja`, `Cargo.toml`, `build.zig`, or WASI/Wasmer pipeline and route compiler invocations through the shared hermetic `.b8p` CAS and split-sidecar layer.

---

## Prerequisites & Shared CAS Directory

All four toolchains can share **one single CAS directory** on disk (`B8G_CAS_DIR`) because `toolchain`, `compilerVersion`, `targetTriple`, and `schemaHash` are part of the hermetic `SHA-256` key.

```powershell
# PowerShell: point all 4 toolchains at one shared local CAS store
$env:B8G_CAS_DIR = "$PWD\.b8g-cas"

# Verify b8g-build backends are ready
.\bin\b8g-build.ps1 backends
```

> **Windows Native Cross-Compilation Rule:** Never invoke WSL to compile or cross-compile Linux/POSIX or WASI targets. Use the hermetic native Windows `zig cc` / `zig c++` toolchain (`.\bin\zig.cmd`) directly.

---

## 1. C / C++ (CMake & Ninja)

### Option A: CMake Compiler Launcher (Zero `CMakeLists.txt` Edits)

Pass `b8g-build` (or `zig cc` wrapped by `b8g-build`) via standard CMake launcher variables:

```powershell
cmake -S . -B build -G Ninja `
  -DCMAKE_C_COMPILER=zig `
  -DCMAKE_C_COMPILER_ARG1=cc `
  -DCMAKE_CXX_COMPILER=zig `
  -DCMAKE_CXX_COMPILER_ARG1=c++ `
  -DCMAKE_C_FLAGS="-std=c11 -O2 -fno-ident" `
  -DCMAKE_BUILD_TYPE=Release

ninja -C build
```

### Option B: Direct Programmatic C11 Compilation with Live CAS (`compileCWithZig`)

For build scripts, native addon pipelines, or standalone C11 modules, call `compileCWithZig` directly from `b8g-build/src/index.mts`:

```ts
import { B8gCasStore, compileCWithZig, buildSingleSplitArtifact } from './b8g-build/src/index.mts';

const cas = new B8gCasStore('.b8g-cas');

const result = await compileCWithZig({
  sourcePath: 'src/kernel_entry.c',
  targetTriple: 'x86_64-linux-gnu',
  flags: ['-std=c11', '-O2', '-Wall', '-Wextra', '-Werror'],
  schemaHash: '0x42384733',
  casStore: cas,
});

// Emit stripped production artifact (consumerDebugBytes: 0) + paired .debug.b8p sidecar
const split = buildSingleSplitArtifact({
  toolchain: 'cxx',
  targetTriple: 'x86_64-linux-gnu',
  casKey: result.casKey,
  objectBytes: result.objectBytes,
  symbols: result.symbols,
});
```

Verify the standalone 32-byte `B8gAbiHeader` compiles cleanly under strict C11 warnings:

```powershell
'#include "b8g-build/src/b8g_abi_header.h"' | .\bin\zig.cmd cc -x c -std=c11 -Wall -Wextra -Werror -I. -c - -o "$env:TEMP\b8g_build_hdr.o"
```

---

## 2. Rust (Cargo)

Rust projects keep their existing `Cargo.toml` and workspace layout untouched. Configure reproducible paths and target-specific caching in `.cargo/config.toml`:

```toml
[build]
# Use deterministic path remapping so CAS keys stay identical across machines
rustflags = [
  "--remap-path-prefix", "C:\\Users=/src",
  "-C", "strip=symbols",
]

[profile.release]
opt-level = 3
lto = "thin"
codegen-units = 1
debug = 0
```

### Pairing Cargo Outputs with `b8g-build` CAS & Split-Sidecar

1. Compute the hermetic CAS key with `toolchain: 'rust'`, the exact `rustc --version` output, your `targetTriple` (e.g., `x86_64-pc-windows-msvc` or `wasm32-wasip1`), sorted `RUSTFLAGS`, crate source digest, `Cargo.lock` dependency digests, and your `B8gAbiHeader` `schemaHash`.
2. Store the compiled `.rlib` / binary in `B8gCasStore`.
3. Emit the stripped production binary (`consumerDebugBytes: 0`) alongside the `.debug.b8p` sidecar sharing the exact `buildId` for DevOps stack symbolication.

---

## 3. Zig (`zig build` & `zig cc`)

Zig is both a first-class backend (`toolchain: 'zig'`) and the hermetic C/C++ cross-compiler powering `b8g-build` on Windows, Linux, and macOS without WSL or MSVC installation drift.

### Native Windows Cross-Compilation Targets

| Target Triple | Output Artifact | Host Requirement |
| :--- | :--- | :--- |
| `x86_64-windows-msvc` | Native Windows COFF / PE | `.\bin\zig.cmd` (zero MSVC install needed) |
| `x86_64-linux-gnu` | Native Linux ELF | `.\bin\zig.cmd` (zero WSL needed) |
| `aarch64-linux-gnu` | ARM64 Linux ELF | `.\bin\zig.cmd` (zero WSL needed) |
| `wasm32-wasi` | Portable WASI `.wasm` module | `.\bin\zig.cmd` (zero WASI SDK needed) |

```powershell
# Example: cross-compile a C11 unit to Linux ELF natively on Windows 11
.\bin\zig.cmd cc -target x86_64-linux-gnu -std=c11 -O2 -I. -c src/example.c -o build/example.o
```

When invoked through `compileCWithZig`, `b8g-build` automatically resolves `.\bin\zig.cmd` (falling back to `zig` on `PATH`), hashes the full hermetic CAS key, and skips recompilation on warm hits.

---

## 4. Wasmer / WASI (`wasm32-wasi` & `wasm32-wasip1`)

WASI modules benefit most from `b8g-build`'s single-build split-sidecar model: keeping DWARF debug sections out of `.wasm` binaries shrinks edge/browser downloads dramatically while preserving full DevOps trace symbolication.

### Drop-In WASI Recipe

1. **Compile to `wasm32-wasi`** using `zig cc -target wasm32-wasi` (for C/C++), `cargo build --target wasm32-wasip1 --release` (for Rust), or `zig build -Dtarget=wasm32-wasi` (for Zig).
2. **Embed the 32-byte `B8gAbiHeader`**: Include `b8g-build/src/b8g_abi_header.h` (or its equivalent 32-byte `#[repr(C)]` struct in Rust / `extern struct` in Zig) so the host runtime validates `B8G_ABI_MAGIC_V3` (`0x42384733`) and `schemaHash` before instantiation.
3. **Split Production & Debug**: Emit the stripped `.wasm` module (`consumerDebugBytes: 0`) for consumer/Wasmer distribution and archive the paired `.debug.b8p` sidecar in your DevOps CAS bucket under the same `buildId`.
4. **Resolve Production Traces On-Demand**: Feed `(buildId, wasmPcHex)` into `lookupDebugSymbol(sidecar, buildId, addrHex, 'devops')` to recover exact function names and source lines without ever shipping symbols to end users.

---

## 5. CI Determinism & Verification Gate

Add these two zero-dependency commands to any CI workflow to enforce hermeticity, ABI compatibility, and bit-exact determinism on every pull request:

```powershell
# Verify package integrity, 32-byte ABI header, and all 4 backends
.\bin\b8g-build.ps1 verify

# Prove cold compile == warm CAS hit (bit-exact SHA-256 equality)
.\bin\b8g-build.ps1 verify-determinism

# Run the complete node:test suite
.\bin\b8g-build.ps1 test
```

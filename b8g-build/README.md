# `b8g-build`

> **One Zero-Dependency Polyglot CAS Compiler & Single-Build Split-Sidecar Accelerator for C/C++, Rust, Zig & WASI.**

`b8g-build` is a standalone, BSD-3-Clause build accelerator with **zero external runtime dependencies** (pure Node.js `node:*` built-ins + a 32-byte C11 ABI header). It unifies **C/C++**, **Rust**, **Zig**, and **WASI** toolchains atop a single hermetic content-addressed storage (`.b8p` CAS) engine, bit-exact determinism verification, and single-build production/debug split-sidecar emission.

---

## Why `b8g-build`?

Traditional build pipelines force an expensive three-way split:

1. **Fragmented caches**: `ccache` for C/C++, `sccache` for Rust, custom scripts for Zig and WASI — each with different invalidation bugs and stale-cache hazards.
2. **Double builds or bloated binaries**: Either you compile twice (once for production, once for debug symbols) or you ship DWARF/PDB metadata to consumers.
3. **Heavy build-system rewrites**: Adopting Bazel or Buck2 means rewriting `CMakeLists.txt`, `Cargo.toml`, and `build.zig` into custom Starlark graphs.

`b8g-build` eliminates all three in one zero-dependency package:

- **One Hermetic CAS Key** across C/C++ (`cxx`), Rust (`rust`), Zig (`zig`), and WASI (`wasi`): `SHA-256(toolchain, compilerVersion, targetTriple, flags, source, depDigests, schemaHash)`.
- **Single-Build Split-Sidecar**: Compile once to emit a stripped production artifact (`consumerDebugBytes: 0`, `persona: 'consumer'`) plus an on-demand DevOps debug sidecar (`.debug.b8p`, `persona: 'devops'`) bound by the exact same `buildId`.
- **32-Byte Append-Only ABI Contract**: Every artifact carries a fixed 32-byte `B8gAbiHeader` (`B8G_ABI_MAGIC_V3 = 0x42384733u`) verified at link/load time via `checkAbiCompat`.
- **Bit-Exact Determinism Gate**: `--verify-determinism` runs a cold compile against a warm CAS hit and proves identical `SHA-256` output digests.
- **Zero Build-System Rewrites**: Drop directly into existing CMake/Ninja, Cargo, Zig, and Wasmer/WASI workflows.

---

## 30-Second Hands-On Quickstart

From the workspace root (Windows PowerShell; `.cmd` and POSIX shell triplets are also available under `bin/`):

```powershell
# 1. Inspect all 4 polyglot toolchain backends (cxx, rust, zig, wasi)
.\bin\b8g-build.ps1 backends

# 2. Prove bit-exact cold-vs-cached build determinism (SHA-256 equality)
.\bin\b8g-build.ps1 verify-determinism

# 3. Run the full zero-dependency test suite (CAS, ABI gate, split-sidecar, live Zig C11 compile)
.\bin\b8g-build.ps1 test
```

Running standalone inside `b8g-build/` directly via `maintenance.mts`:

```powershell
node maintenance.mts backends
node maintenance.mts verify-determinism
node maintenance.mts verify
node maintenance.mts test
```

---

## Comparison Matrix

| Capability | `b8g-build` | `ccache` / `sccache` | `Bazel` / `Buck2` | Sentry / PDB Symbol Servers |
| :--- | :--- | :--- | :--- | :--- |
| **Runtime Dependencies** | **0** (pure `node:*` + 32B C11 header) | Native binary + daemon / cloud SDKs | JVM / Rust daemon + Starlark toolchain | Hosted SaaS / PostgreSQL / object store |
| **Polyglot Coverage** | C/C++, Rust, Zig, WASI in **1 CAS** | C/C++ (`ccache`) or C++/Rust (`sccache`) | Polyglot (requires custom rules) | Post-build symbol upload only |
| **Build-System Rewrite** | **None** (drop-in wrapper) | **None** (drop-in wrapper) | **Full rewrite** (`BUILD.bazel` / `BUCK`) | None (extra upload pipeline step) |
| **ABI Schema Invalidation** | Built-in `schemaHash` + 32B `B8gAbiHeader` | File/flag hash only (no ABI schema hash) | Action-graph digest (manual ABI rules) | N/A (post-hoc lookup only) |
| **Single-Build Split-Sidecar** | **Native** (`consumerDebugBytes: 0` + `.debug.b8p`) | Not supported | Custom Starlark outputs required | Requires separate debug build + upload |
| **Persona-Gated Debug Lookup** | **Built-in** (`consumer` / `creator` / `devops` / `kernel-audit`) | None | None | External RBAC / API keys |
| **Bit-Exact Determinism Gate** | Built-in `verify-determinism` command | None | Remote execution / hermetic sandboxing | None |
| **Windows Native Cross-Compile** | Native `zig cc` (zero WSL) | Host compiler dependent | Complex toolchain registration | Host compiler dependent |

---

## Position in the Canonical 3-Pillar Stack

`b8g-build` is an independent, standalone product inside the **B8G** pillar of the canonical 3-pillar architecture:

| Pillar | Role | Relationship to `b8g-build` |
| :--- | :--- | :--- |
| **Sectium** | Open-source BSD-3-Clause Chromium-derived core engine & runtime fundament | Consumes stripped, ABI-verified production artifacts built by `b8g-build` |
| **B8G** | Additions, zero-copy `B8G_ARENA_V1` ABI, `.b8p` CAS packs & polyglot toolchains | **Home of `b8g-build`** — provides the hermetic CAS, 32-byte `B8gAbiHeader`, and split-sidecar compiler pipeline |
| **StealifyLang** | Algebraic universal language helper & compiler frontend | Targets `b8g-build` as its hermetic polyglot compilation and CAS backend |

Because `b8g-build/` has **zero imports outside its own directory** and **zero npm dependencies**, you can vendor or ship it standalone in any C/C++, Rust, Zig, or WASI repository without pulling in the rest of the workspace.

---

## Package Layout

```text
b8g-build/
├── package.json                                   # Zero-dependency ESM package ("type": "module")
├── LICENSE                                        # BSD-3-Clause
├── README.md                                      # Product overview & quickstart (this file)
├── maintenance.mts                                # CLI entrypoint: backends, verify-determinism, verify, test
├── src/
│   ├── b8g_abi_header.h                           # Standalone C11 32-byte B8gAbiHeader contract
│   ├── index.mts                                  # Polyglot CAS, ABI gate, split-sidecar & Zig C11 driver
│   └── b8g-build.test.mts                         # node:test verification suite
└── docs/
    ├── 01-HERMETIC-CAS-AND-SPLIT-SIDECAR.md       # CAS key formula, split-sidecar, 32B ABI header & determinism
    └── 02-ADOPTION-GUIDE-CXX-RUST-ZIG-WASI.md     # Drop-in recipes for CMake/Ninja, Cargo, Zig & Wasmer/WASI
```

---

## Documentation

1. **[Hermetic CAS, Split-Sidecar & 32-Byte ABI Architecture](./docs/01-HERMETIC-CAS-AND-SPLIT-SIDECAR.md)** — Exact `SHA-256` CAS key specification, Single-Build Production + `.debug.b8p` DevOps sidecar model, `B8gAbiHeader` binary layout, and `--verify-determinism`.
2. **[Polyglot Adoption Guide (C/C++, Rust, Zig & WASI)](./docs/02-ADOPTION-GUIDE-CXX-RUST-ZIG-WASI.md)** — Copy-paste drop-in integration recipes for CMake/Ninja, Cargo, Zig, and Wasmer/WASI with zero build-system rewrites.

---

## License

BSD-3-Clause — Copyright 2026 Frank Lemanschik. See [LICENSE](./LICENSE).

# Hermetic CAS, Single-Build Split-Sidecar & 32-Byte ABI Architecture

This document specifies the four core invariants that make `b8g-build` safe for polyglot production builds across **C/C++ (`cxx`)**, **Rust (`rust`)**, **Zig (`zig`)**, and **WASI (`wasi`)**:

1. **Hermetic Content-Addressed Storage (CAS) Key** — zero stale cache hits.
2. **Single-Build Production + On-Demand DevOps Debug Sidecar** — `consumerDebugBytes: 0` with bit-exact `buildId` pairing.
3. **32-Byte Append-Only `B8gAbiHeader`** — compile-time and load-time binary compatibility gate.
4. **`--verify-determinism` Bit-Exact Invariant** — continuous proof that cold compiles and CAS hits emit identical bytes.

---

## 1. End-to-End Compilation & Split-Sidecar Pipeline

```mermaid
flowchart TD
    IN["Source + Sorted Flags + Target Triple + Dep Digests + Schema Hash"] --> KEY["computeHermeticCasKey() -> SHA-256 Digest"]
    KEY --> CAS{"B8gCasStore Lookup (.b8p CAS)"}
    CAS -- "Cache Hit" --> VERIFY["checkAbiCompat() + Verify 32B B8gAbiHeader"]
    CAS -- "Cache Miss" --> COMPILE["Polyglot Backend (cxx / rust / zig / wasi)"]
    COMPILE --> SPLIT["buildSingleSplitArtifact() -> Shared buildId"]
    SPLIT --> STORE["Atomic Write-Then-Rename into B8gCasStore"]
    STORE --> VERIFY
    VERIFY --> PROD["Production Artifact (persona: consumer, consumerDebugBytes: 0)"]
    VERIFY --> DBG["Debug Sidecar (.debug.b8p, persona: devops, exact buildId)"]
    DBG --> GATE{"Persona Gate: lookupDebugSymbol()"}
    GATE -- "devops / kernel-audit" --> SYM["Resolved Symbol + File + Line"]
    GATE -- "consumer / creator" --> DENY["Access Denied (Zero Debug Leakage)"]
```

---

## 2. Exact Hermetic CAS Key Formula

A build cache is only as trustworthy as its cache key. Traditional compiler caches often omit ABI schema versions, compiler patch versions, or transitive header/crate digests, leading to silent ABI corruption.

`b8g-build` computes every cache key deterministically via `computeHermeticCasKey(req)`:

```text
casKey = SHA-256(
  toolchain,
  compilerVersion,
  targetTriple,
  flags,
  source,
  depDigests,
  schemaHash
)
```

### Canonical Input Fields

| Field | Normalization Rule | What Stale-Cache Hazard It Eliminates |
| :--- | :--- | :--- |
| `toolchain` | Exact enum: `cxx`, `rust`, `zig`, or `wasi` | Cross-backend collisions for shared C/WASI translation units |
| `compilerVersion` | Exact compiler version string (e.g., `zig-0.14.0`, `rustc-1.85.0`) | Silent miscompiles after silent host toolchain upgrades |
| `targetTriple` | Canonical target triple (e.g., `x86_64-pc-windows-msvc`, `wasm32-wasi`) | Host vs. cross-compilation artifact mixups |
| `flags` | Lexicographically sorted compiler flag list | Order-dependent flag noise vs. real `-O2` / `-D` / feature-flag changes |
| `source` | `SHA-256` digest of primary source content (`sourceDigest`) | Uncommitted local edits or timestamp-only touches (`mtime` drift) |
| `depDigests` | Lexicographically sorted list of transitive dependency digests (headers, crates, `.zig` modules) | Missed rebuilds when a nested `.h` or dependency changes |
| `schemaHash` | 32-bit / hex ABI schema hash matching `B8gAbiHeader` | Linking objects compiled against incompatible struct/arena layouts |

### Atomic Disk Persistence (`B8gCasStore`)

`B8gCasStore` persists objects into a local CAS directory using **atomic write-then-rename**:

1. Write payload bytes to a temporary file inside the CAS directory.
2. Atomically rename the temporary file to the final `<casKey>` path.
3. Readers calling `has(key)` or `get(key)` never observe partially written `.b8p` objects, even under parallel Ninja/Cargo builds.

---

## 3. Single-Build Production + On-Demand DevOps Debug Sidecar

Shipping DWARF/PDB symbols inside consumer binaries wastes bandwidth and exposes internal paths, while running two separate builds (Release + RelWithDebInfo) doubles CI compute and breaks exact instruction-address parity.

`buildSingleSplitArtifact(req)` solves this with **one single compilation** that emits two paired outputs bound by the exact same `buildId`:

| Output Artifact | Persona Plane | Debug Payload Size | Delivery Target |
| :--- | :--- | :--- | :--- |
| **Production Artifact** (`productionArtifact`) | `consumer` | **`consumerDebugBytes: 0`** | End-user devices, edge CDN, Sectium runtime |
| **Debug Sidecar** (`.debug.b8p` / `debugSidecar`) | `devops` | Full symbol map + source locations | Private DevOps CAS / crash symbolication vault |

### Persona-Gated Symbol Resolution

`b8g-build` models four explicit execution planes (`PersonaPlane`):

- `consumer` — production end-user plane; **0 debug bytes shipped**, debug symbol lookups rejected.
- `creator` — app/content author plane; production ABI access without kernel/DevOps symbol access.
- `devops` — SRE/release engineering plane; authorized to resolve addresses via `.debug.b8p` sidecars.
- `kernel-audit` — security and kernel verification plane; authorized for full symbol & ABI audit.

When a production crash or trace reports `(buildId, addrHex)`, `lookupDebugSymbol(sidecar, buildId, addrHex, persona)` enforces two strict gates before returning symbol metadata:

1. **Persona Gate**: Rejects callers outside `devops` / `kernel-audit`.
2. **Bit-Exact `buildId` Gate**: Rejects any `.debug.b8p` sidecar whose `buildId` does not exactly match the production artifact's `buildId` (eliminating mismatched-PDB stack corruption).

---

## 4. The 32-Byte `B8gAbiHeader` Contract

Every native C/C++, Rust, Zig, and WASI artifact participating in the B8G ecosystem shares a fixed 32-byte, C11-verified header defined in [`src/b8g_abi_header.h`](../src/b8g_abi_header.h).

```c
#define B8G_ABI_MAGIC_V3 0x42384733u /* ASCII "B8G3" */

_Static_assert(sizeof(B8gAbiHeader) == 32, "B8gAbiHeader must be exactly 32 bytes");
```

### Append-Only Compatibility Gate (`checkAbiCompat`)

Before linking or loading a cached `.b8p` artifact, `checkAbiCompat(provider, minVersion, expectedSchemaHash)` verifies:

1. **Magic Match**: `provider.magic === B8G_ABI_MAGIC_V3` (`0x42384733`).
2. **Monotonic Append-Only Version**: `provider.abiVersion >= minVersion` (never breaking existing offsets; new fields only append).
3. **Exact Schema Hash**: `provider.schemaHash === expectedSchemaHash` (matching the `schemaHash` hashed into the hermetic CAS key).

If any check fails, the build fails fast with an actionable ABI mismatch diagnostic instead of producing a silent runtime crash.

---

## 5. `--verify-determinism` Bit-Exact Invariant

Caching is dangerous if a compiler embeds timestamps, random temp paths, or non-deterministic section ordering. `b8g-build` treats determinism as a first-class automated invariant via `verifyDeterminism(compileFn)`:

1. **Cold Pass**: Executes `compileFn` with an empty CAS, recording the output byte buffer and its `SHA-256` digest (`coldDigest`).
2. **Warm Pass**: Re-executes `compileFn` against the populated `B8gCasStore` (and/or a clean second build), recording `warmDigest`.
3. **Bit-Exact Assertion**: Proves `coldDigest === warmDigest` and returns the verified digest + timing telemetry.

Run it anytime from the CLI or CI:

```powershell
.\bin\b8g-build.ps1 verify-determinism
```

Any non-deterministic compiler flag, un-normalized timestamp macro (`__DATE__` / `__TIME__`), or host-path leak immediately breaks the gate before artifacts reach production.

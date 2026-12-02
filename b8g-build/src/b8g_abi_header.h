#ifndef B8G_ABI_HEADER_H
#define B8G_ABI_HEADER_H

#include <stdint.h>
#include <stddef.h>

#ifdef __cplusplus
extern "C" {
#endif

/**
 * Magic constant 'B8G3' (0x42384733u) identifying a v3 B8gAbiHeader.
 */
#define B8G_ABI_MAGIC_V3 0x42384733u

/**
 * Fixed binary size of B8gAbiHeader in bytes.
 */
#define B8G_ABI_HEADER_SIZE 32u

/**
 * Append-only 32-byte ABI compatibility header embedded in .b8p artifacts
 * and paired split-sidecar manifests.
 *
 * Layout (little-endian):
 *   0..3   magic        (B8G_ABI_MAGIC_V3)
 *   4..5   abi_version  (monotonically increasing append-only version)
 *   6..7   header_size  (must equal 32)
 *   8..11  flags        (feature / plane bitflags)
 *  12..15  reserved     (must be 0 in v3)
 *  16..23  schema_hash  (64-bit schema fingerprint)
 *  24..31  build_id     (64-bit deterministic build identifier)
 */
typedef struct B8gAbiHeader {
    uint32_t magic;
    uint16_t abi_version;
    uint16_t header_size;
    uint32_t flags;
    uint32_t reserved;
    uint64_t schema_hash;
    uint64_t build_id;
} B8gAbiHeader;

#if defined(__STDC_VERSION__) && __STDC_VERSION__ >= 201112L
_Static_assert(sizeof(B8gAbiHeader) == 32, "B8gAbiHeader must be exactly 32 bytes");
_Static_assert(offsetof(B8gAbiHeader, schema_hash) == 16, "schema_hash must be at offset 16");
_Static_assert(offsetof(B8gAbiHeader, build_id) == 24, "build_id must be at offset 24");
#elif defined(__cplusplus) && __cplusplus >= 201103L
static_assert(sizeof(B8gAbiHeader) == 32, "B8gAbiHeader must be exactly 32 bytes");
static_assert(offsetof(B8gAbiHeader, schema_hash) == 16, "schema_hash must be at offset 16");
static_assert(offsetof(B8gAbiHeader, build_id) == 24, "build_id must be at offset 24");
#endif

/**
 * Validate a provider header against minimum ABI version and expected schema hash.
 * Returns 1 if compatible, 0 otherwise.
 */
static inline int b8g_abi_header_is_compatible(
    const B8gAbiHeader *provider,
    uint16_t min_version,
    uint64_t expected_schema_hash
) {
    if (provider == NULL) {
        return 0;
    }
    if (provider->magic != B8G_ABI_MAGIC_V3) {
        return 0;
    }
    if (provider->header_size != B8G_ABI_HEADER_SIZE) {
        return 0;
    }
    if (provider->abi_version < min_version) {
        return 0;
    }
    if (provider->schema_hash != expected_schema_hash) {
        return 0;
    }
    return 1;
}

#ifdef __cplusplus
}
#endif

#endif /* B8G_ABI_HEADER_H */

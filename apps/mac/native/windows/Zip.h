// Pure-C ZIP archive extractor (STORE + RFC 1951 DEFLATE + CRC-32 + optional BCrypt SHA-256)
// with full UTF-16 Win32 long-path (`\\?\`) support and hardened path/reparse-point validation.
// Shared by Installer.c (single-file Helm_<ver>_x64.exe) and Updates.c (in-place Windows self-updates).
#ifndef HELM_WIN_ZIP_H
#define HELM_WIN_ZIP_H

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#ifndef NOMINMAX
#define NOMINMAX
#endif
#include <windows.h>

// Magic footer appended to single-file installer EXEs:
//   [0..7]   "HLMZ0001"
//   [8..15]  uint64_t zip_offset (little-endian)
//   [16..23] uint64_t zip_size   (little-endian)
#define HELM_ZIP_FOOTER_MAGIC "HLMZ0001"
#define HELM_ZIP_FOOTER_SIZE  24

typedef void (*HelmZipProgressFn)(int done_files, int total_files, void *ctx);
typedef void (*HelmZipEntryFn)(const char *rel_utf8, void *ctx);

// Normalizes `path` into an extended-length `\\?\` (or `\\?\UNC\`) Win32 path so >260 char paths
// work reliably even on Windows machines without HKLM LongPathsEnabled=1.
bool HelmWinZipToLongPath(const wchar_t *path, wchar_t *out, size_t wcap);

// Returns true iff `name[0..nlen]` is a strictly safe relative archive path (no traversal, no drive letter,
// no UNC, no ADS `:`, no reserved Windows device names, no control/invalid chars, no trailing dot/space).
bool HelmWinZipIsSafeRelPath(const char *name, size_t nlen);

// Returns true if `base_dir` itself or any existing path component along `base_dir\rel_path`
// is a symlink or NTFS junction (FILE_ATTRIBUTE_REPARSE_POINT).
bool HelmWinZipHasReparseInTree(const wchar_t *base_dir, const wchar_t *rel_path);

// Checks if `file_path` ends with HELM_ZIP_FOOTER_MAGIC (scanning past optional Authenticode tail)
// and returns payload offset + size.
bool HelmWinZipFindFooter(const wchar_t *file_path, uint64_t *offset_out, uint64_t *size_out);

// Opens `zip_path` once (denying concurrent write/delete when `expected_sha256_hex` is non-empty),
// verifies SHA-256 over the exact open handle when `expected_sha256_hex` is given (eliminating TOCTOU),
// and extracts `[zip_offset, zip_offset + zip_size)` into `dst_dir`.
bool HelmWinZipExtractVerified(
    const wchar_t *zip_path,
    uint64_t zip_offset,
    uint64_t zip_size,
    const char *expected_sha256_hex,
    const wchar_t *dst_dir,
    bool replace_running,
    HelmZipProgressFn progress,
    void *progress_ctx,
    HelmZipEntryFn on_entry,
    void *entry_ctx,
    char *err_out,
    size_t err_cap);

// Convenience wrapper without SHA-256 verification or entry callback.
bool HelmWinZipExtract(
    const wchar_t *zip_path,
    uint64_t zip_offset,
    uint64_t zip_size,
    const wchar_t *dst_dir,
    bool replace_running,
    HelmZipProgressFn progress,
    void *progress_ctx,
    char *err_out,
    size_t err_cap);

#endif

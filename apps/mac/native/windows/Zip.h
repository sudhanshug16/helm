// Pure-C ZIP archive extractor (STORE + RFC 1951 DEFLATE + CRC-32) with full UTF-16 Win32 paths.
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

// Checks if `file_path` ends with HELM_ZIP_FOOTER_MAGIC and returns payload offset + size.
bool HelmWinZipFindFooter(const wchar_t *file_path, uint64_t *offset_out, uint64_t *size_out);

// Extracts a ZIP archive (or embedded slice `[zip_offset, zip_offset + zip_size)` when `zip_size > 0`)
// into `dst_dir`. Uses UTF-16 Win32 APIs so paths with spaces and Unicode (e.g. ü, हिं) work reliably.
// When `replace_running` is true, existing locked executables are renamed to `*.old` before swapping.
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

// Native Windows C security & hardening test suite (compiled and run under MSVC /analyze + /fsanitize=address).
// Tests:
//   1. Zip.c path traversal (.., absolute, drive letters, UNC, ADS, device names, trailing dot/space, symlinks/reparse)
//   2. Zip.c hostile/truncated/overflowing archives (truncated CD, mismatched LFH, bad CRC, STORE size mismatch, ZIP64/bomb)
//   3. Zip.c TOCTOU-free SHA-256 verification (HelmWinZipExtractVerified)
//   4. Zip.c NTFS junction refusal (does not write outside destination when destination contains a junction)
//   5. Zip.c >270-char long path + Unicode/spaces extraction (works even without LongPathsEnabled)
//   6. MenuJson.c bounds, deep nesting, uint64 overflow, embedded NUL, truncated escapes
//   7. Updates.c Authenticode signature verification (signed vs unsigned vs different publisher vs same publisher)
#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#ifndef NOMINMAX
#define NOMINMAX
#endif
#include <windows.h>
#include <bcrypt.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "MenuJson.h"
#include "Zip.h"

// External function from Updates.c (linked directly into this test harness).
int64_t helm_updates_check_sig(const uint8_t *cur, size_t cur_len,
                               const uint8_t *next, size_t next_len,
                               uint8_t *out, size_t room);

// Minimal stubs required by Updates.c when linked standalone in unit test harness.
bool HelmWinIsReleased(void) { return false; }
void HelmWinSetPrivateDacl(const wchar_t *path) { (void)path; }
void HelmWinMkdirP(const wchar_t *dir) { (void)dir; }
size_t HelmWinUtf8ToWide(const char *utf8, size_t len, wchar_t *out, size_t wcap) {
    if (!out || wcap == 0) return 0;
    if (!utf8 || len == 0) { out[0] = L'\0'; return 0; }
    int n = MultiByteToWideChar(CP_UTF8, 0, utf8, (int)len, out, (int)(wcap - 1));
    if (n < 0) n = 0;
    out[n] = L'\0';
    return (size_t)n;
}
size_t HelmWinWideToUtf8(const wchar_t *wide, char *out, size_t cap) {
    if (!out || cap == 0) return 0;
    if (!wide || !wide[0]) { out[0] = '\0'; return 0; }
    int n = WideCharToMultiByte(CP_UTF8, 0, wide, -1, out, (int)cap, NULL, NULL);
    if (n <= 0) { out[0] = '\0'; return 0; }
    return (size_t)(n - 1);
}

static int g_fails = 0;
#define CHECK(cond, msg) do { \
    if (!(cond)) { \
        fprintf(stderr, "FAIL [%s:%d]: %s\n", __FILE__, __LINE__, (msg)); \
        g_fails++; \
    } \
} while (0)

static void wr16(uint8_t *p, uint16_t v) { p[0] = (uint8_t)(v & 0xFFu); p[1] = (uint8_t)(v >> 8); }
static void wr32(uint8_t *p, uint32_t v) {
    p[0] = (uint8_t)(v & 0xFFu); p[1] = (uint8_t)((v >> 8) & 0xFFu);
    p[2] = (uint8_t)((v >> 16) & 0xFFu); p[3] = (uint8_t)((v >> 24) & 0xFFu);
}

static uint32_t test_crc32(const uint8_t *data, size_t len) {
    uint32_t c = 0xFFFFFFFFu;
    for (size_t i = 0; i < len; i++) {
        c ^= data[i];
        for (int b = 0; b < 8; b++) c = (c & 1u) ? (0xEDB88320u ^ (c >> 1)) : (c >> 1);
    }
    return c ^ 0xFFFFFFFFu;
}

static bool sha256_bytes_hex(const uint8_t *data, size_t len, char hex_out[65]) {
    BCRYPT_ALG_HANDLE alg = NULL;
    BCRYPT_HASH_HANDLE h = NULL;
    DWORD obj_len = 0, cb = 0;
    PUCHAR obj = NULL;
    bool ok = false;
    if (BCryptOpenAlgorithmProvider(&alg, BCRYPT_SHA256_ALGORITHM, NULL, 0) != 0) goto done;
    if (BCryptGetProperty(alg, BCRYPT_OBJECT_LENGTH, (PUCHAR)&obj_len, sizeof(obj_len), &cb, 0) != 0) goto done;
    obj = (PUCHAR)malloc(obj_len);
    if (!obj) goto done;
    if (BCryptCreateHash(alg, &h, obj, obj_len, NULL, 0, 0) != 0) goto done;
    if (len > 0 && BCryptHashData(h, (PUCHAR)data, (ULONG)len, 0) != 0) goto done;
    uint8_t dig[32];
    if (BCryptFinishHash(h, dig, sizeof(dig), 0) != 0) goto done;
    for (int i = 0; i < 32; i++) snprintf(hex_out + i * 2, 3, "%02x", dig[i]);
    hex_out[64] = '\0';
    ok = true;
done:
    if (h) BCryptDestroyHash(h);
    free(obj);
    if (alg) BCryptCloseAlgorithmProvider(alg, 0);
    return ok;
}

typedef struct ZipOpts {
    uint16_t ver_made;
    uint32_t ext_attr;
    uint32_t override_cd_uncomp;
    uint32_t override_cd_comp;
    uint16_t override_eocd_entries;
    bool     corrupt_crc;
    bool     mismatch_lfh_name;
    size_t   truncate_to;
} ZipOpts;

static bool write_crafted_zip(const wchar_t *path, const char *entry_name, const char *content, const ZipOpts *opt, char sha_out[65]) {
    size_t nlen = strlen(entry_name);
    size_t clen = strlen(content);
    uint32_t crc = test_crc32((const uint8_t *)content, clen);
    if (opt && opt->corrupt_crc) crc ^= 0x12345678u;

    size_t lfh_sz = 30 + nlen + clen;
    size_t cd_sz = 46 + nlen;
    size_t tot = lfh_sz + cd_sz + 22;
    uint8_t *buf = (uint8_t *)calloc(1, tot);
    if (!buf) return false;

    // Local File Header
    wr32(buf + 0, 0x04034B50u);
    wr16(buf + 4, 20);
    wr16(buf + 8, 0); // STORE
    wr32(buf + 14, crc);
    wr32(buf + 18, (uint32_t)clen);
    wr32(buf + 22, (uint32_t)clen);
    wr16(buf + 26, (uint16_t)nlen);
    memcpy(buf + 30, entry_name, nlen);
    if (opt && opt->mismatch_lfh_name && nlen > 0) buf[30] ^= 0x01;
    memcpy(buf + 30 + nlen, content, clen);

    // Central Directory
    uint8_t *cd = buf + lfh_sz;
    wr32(cd + 0, 0x02014B50u);
    wr16(cd + 4, opt ? opt->ver_made : 20);
    wr16(cd + 6, 20);
    wr16(cd + 10, 0); // STORE
    wr32(cd + 16, crc);
    wr32(cd + 20, (opt && opt->override_cd_comp) ? opt->override_cd_comp : (uint32_t)clen);
    wr32(cd + 24, (opt && opt->override_cd_uncomp) ? opt->override_cd_uncomp : (uint32_t)clen);
    wr16(cd + 28, (uint16_t)nlen);
    wr32(cd + 38, opt ? opt->ext_attr : 0);
    wr32(cd + 42, 0); // LFH offset
    memcpy(cd + 46, entry_name, nlen);

    // EOCD
    uint8_t *eo = cd + cd_sz;
    wr32(eo + 0, 0x06054B50u);
    uint16_t entries = (opt && opt->override_eocd_entries) ? opt->override_eocd_entries : 1;
    wr16(eo + 8, entries);
    wr16(eo + 10, entries);
    wr32(eo + 12, (uint32_t)cd_sz);
    wr32(eo + 16, (uint32_t)lfh_sz);

    size_t write_len = (opt && opt->truncate_to > 0 && opt->truncate_to < tot) ? opt->truncate_to : tot;
    if (sha_out) sha256_bytes_hex(buf, write_len, sha_out);

    wchar_t lpath[8192];
    bool ok = HelmWinZipToLongPath(path, lpath, 8192);
    HANDLE fh = CreateFileW(ok ? lpath : path, GENERIC_WRITE, 0, NULL, CREATE_ALWAYS, FILE_ATTRIBUTE_NORMAL, NULL);
    if (fh == INVALID_HANDLE_VALUE) { free(buf); return false; }
    DWORD wr = 0;
    bool wok = WriteFile(fh, buf, (DWORD)write_len, &wr, NULL) && wr == (DWORD)write_len;
    CloseHandle(fh);
    free(buf);
    return wok;
}

static void test_zip_security(const wchar_t *root) {
    wchar_t zip_path[4096], dst_dir[4096];
    _snwprintf(zip_path, 4096, L"%s\\attack.zip", root);
    _snwprintf(dst_dir, 4096, L"%s\\out", root);

    static const char *BAD_PATHS[] = {
        "../escape.txt",
        "a/../../escape.txt",
        "..\\escape.txt",
        "/abs.txt",
        "\\abs.txt",
        "C:\\drive.txt",
        "C:rel.txt",
        "\\\\server\\share\\unc.txt",
        "//server/share/unc.txt",
        "file.txt:ads_stream",
        "sub/file.txt:Zone.Identifier",
        "CON",
        "NUL.txt",
        "sub/aux.exe",
        "PRN.log",
        "COM1.dll",
        "LPT9.txt",
        "trailing.",
        "trailing ",
        "a//b.txt",
        "bad<char>.txt",
        "bad|pipe.txt",
    };

    char err[256];
    for (size_t i = 0; i < sizeof(BAD_PATHS) / sizeof(BAD_PATHS[0]); i++) {
        CHECK(!HelmWinZipIsSafeRelPath(BAD_PATHS[i], strlen(BAD_PATHS[i])), BAD_PATHS[i]);
        CHECK(write_crafted_zip(zip_path, BAD_PATHS[i], "evil", NULL, NULL), "write bad path zip");
        err[0] = '\0';
        bool extracted = HelmWinZipExtract(zip_path, 0, 0, dst_dir, false, NULL, NULL, err, sizeof(err));
        CHECK(!extracted, BAD_PATHS[i]);
    }

    // Unix symlink entry
    {
        ZipOpts opt; memset(&opt, 0, sizeof(opt));
        opt.ver_made = (3u << 8) | 20u;
        opt.ext_attr = 0xA1FF0000u; // S_IFLNK
        CHECK(write_crafted_zip(zip_path, "link_entry", "C:\\Windows\\System32", &opt, NULL), "write symlink zip");
        CHECK(!HelmWinZipExtract(zip_path, 0, 0, dst_dir, false, NULL, NULL, err, sizeof(err)), "reject unix symlink entry");
    }

    // Windows reparse point entry
    {
        ZipOpts opt; memset(&opt, 0, sizeof(opt));
        opt.ver_made = (10u << 8) | 20u;
        opt.ext_attr = FILE_ATTRIBUTE_REPARSE_POINT;
        CHECK(write_crafted_zip(zip_path, "rep_entry", "target", &opt, NULL), "write reparse zip");
        CHECK(!HelmWinZipExtract(zip_path, 0, 0, dst_dir, false, NULL, NULL, err, sizeof(err)), "reject reparse entry");
    }

    // Corrupt CRC
    {
        ZipOpts opt; memset(&opt, 0, sizeof(opt));
        opt.corrupt_crc = true;
        CHECK(write_crafted_zip(zip_path, "good.txt", "hello", &opt, NULL), "write bad crc zip");
        CHECK(!HelmWinZipExtract(zip_path, 0, 0, dst_dir, false, NULL, NULL, err, sizeof(err)), "reject bad CRC");
    }

    // Local header filename mismatch
    {
        ZipOpts opt; memset(&opt, 0, sizeof(opt));
        opt.mismatch_lfh_name = true;
        CHECK(write_crafted_zip(zip_path, "good.txt", "hello", &opt, NULL), "write lfh mismatch zip");
        CHECK(!HelmWinZipExtract(zip_path, 0, 0, dst_dir, false, NULL, NULL, err, sizeof(err)), "reject LFH filename mismatch");
    }

    // Truncated central directory (EOCD claims 5 entries, only 1 present)
    {
        ZipOpts opt; memset(&opt, 0, sizeof(opt));
        opt.override_eocd_entries = 5;
        CHECK(write_crafted_zip(zip_path, "good.txt", "hello", &opt, NULL), "write truncated CD zip");
        CHECK(!HelmWinZipExtract(zip_path, 0, 0, dst_dir, false, NULL, NULL, err, sizeof(err)), "reject truncated CD");
    }

    // ZIP64 / overflowing declared uncompressed size (0xFFFFFFFF / zip bomb)
    {
        ZipOpts opt; memset(&opt, 0, sizeof(opt));
        opt.override_cd_uncomp = 0xFFFFFFFFu;
        CHECK(write_crafted_zip(zip_path, "bomb.bin", "hello", &opt, NULL), "write zip64/bomb zip");
        CHECK(!HelmWinZipExtract(zip_path, 0, 0, dst_dir, false, NULL, NULL, err, sizeof(err)), "reject 0xFFFFFFFF bomb");
    }

    // Truncated file
    {
        ZipOpts opt; memset(&opt, 0, sizeof(opt));
        opt.truncate_to = 35;
        CHECK(write_crafted_zip(zip_path, "good.txt", "hello world payload", &opt, NULL), "write truncated zip");
        CHECK(!HelmWinZipExtract(zip_path, 0, 0, dst_dir, false, NULL, NULL, err, sizeof(err)), "reject truncated file");
    }

    // TOCTOU SHA-256 verification: wrong hash fails, right hash succeeds
    {
        char sha[65] = "";
        CHECK(write_crafted_zip(zip_path, "ok/hello.txt", "verified-content", NULL, sha), "write good zip");
        wchar_t ver_dir[4096];
        _snwprintf(ver_dir, 4096, L"%s\\verified", root);
        char bad_sha[65];
        memcpy(bad_sha, sha, 65);
        bad_sha[0] = (bad_sha[0] == '0') ? '1' : '0';
        CHECK(!HelmWinZipExtractVerified(zip_path, 0, 0, bad_sha, ver_dir, false, NULL, NULL, NULL, NULL, err, sizeof(err)),
              "reject mismatched SHA-256");
        CHECK(HelmWinZipExtractVerified(zip_path, 0, 0, sha, ver_dir, false, NULL, NULL, NULL, NULL, err, sizeof(err)),
              "accept matching SHA-256");
    }

    // Long path (>280 chars) + Unicode + spaces extraction
    {
        char sha[65] = "";
        CHECK(write_crafted_zip(zip_path, "deep/file.txt", "long-path-ok", NULL, sha), "write long path zip");
        wchar_t long_dir[4096];
        _snwprintf(long_dir, 4096,
                   L"%s\\User \x00FC \x0939\x093F\x0902\\"
                   L"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\\"
                   L"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb\\"
                   L"ccccccccccccccccccccccccccccccccccccccccccccccccccccccc\\"
                   L"ddddddddddddddddddddddddddddddddddddddddddddddddddddddd\\"
                   L"eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee\\Helm",
                   root);
        long_dir[4095] = L'\0';
        CHECK(wcslen(long_dir) > 270, "test path exceeds 270 chars");
        CHECK(HelmWinZipExtractVerified(zip_path, 0, 0, sha, long_dir, false, NULL, NULL, NULL, NULL, err, sizeof(err)),
              "extract into >270-char Unicode path");
        wchar_t check_f[4096], long_f[8192];
        _snwprintf(check_f, 4096, L"%s\\deep\\file.txt", long_dir);
        check_f[4095] = L'\0';
        CHECK(HelmWinZipToLongPath(check_f, long_f, 8192), "long path normalize");
        CHECK(GetFileAttributesW(long_f) != INVALID_FILE_ATTRIBUTES, "extracted file exists at >280-char path");
    }

    // Destination junction refusal (pre-created by caller if present at <root>\junction_dst\sub)
    {
        wchar_t jdst[4096], jsub[4096];
        _snwprintf(jdst, 4096, L"%s\\junction_dst", root);
        _snwprintf(jsub, 4096, L"%s\\junction_dst\\sub", root);
        jdst[4095] = jsub[4095] = L'\0';
        DWORD attr = GetFileAttributesW(jsub);
        if (attr != INVALID_FILE_ATTRIBUTES && (attr & FILE_ATTRIBUTE_REPARSE_POINT)) {
            CHECK(write_crafted_zip(zip_path, "sub/pwn.txt", "escaped", NULL, NULL), "write junction test zip");
            CHECK(!HelmWinZipExtract(zip_path, 0, 0, jdst, false, NULL, NULL, err, sizeof(err)),
                  "refuse extracting through NTFS junction");
        }
    }
}

static void test_menu_json_bounds(void) {
    // Deep nesting (4096 nested arrays) must not crash or overflow stack.
    size_t n = 4096;
    char *deep = (char *)malloc(n * 2 + 32);
    CHECK(deep != NULL, "alloc deep json");
    if (deep) {
        size_t pos = 0;
        memcpy(deep + pos, "{\"a\":", 5); pos += 5;
        for (size_t i = 0; i < n; i++) deep[pos++] = '[';
        for (size_t i = 0; i < n; i++) deep[pos++] = ']';
        memcpy(deep + pos, ",\"b\":\"ok\"}", 10); pos += 10;
        deep[pos] = '\0';
        char out[32] = "";
        (void)HelmParseJsonString(deep, pos, "b", out, sizeof(out));
        free(deep);
    }

    // uint64 overflow must return false (not wrap around).
    uint64_t v = 123;
    const char *ovf = "{\"x\":99999999999999999999999999999}";
    CHECK(!HelmParseJsonU64(ovf, strlen(ovf), "x", &v), "reject uint64 overflow");

    const char *ok_u64 = "{\"x\":18446744073709551615}";
    CHECK(HelmParseJsonU64(ok_u64, strlen(ok_u64), "x", &v) && v == UINT64_MAX, "accept UINT64_MAX");

    // Embedded \u0000 must not break string parsing; truncated escape must not OOB read.
    const char *nul_s = "{\"s\":\"ab\\u0000cd\"}";
    char sbuf[32] = "";
    CHECK(HelmParseJsonString(nul_s, strlen(nul_s), "s", sbuf, sizeof(sbuf)), "parse string with \\u0000");
    CHECK(strcmp(sbuf, "abcd") == 0, "skip \\u0000 cleanly");

    const char *trunc = "{\"s\":\"abc\\u12";
    CHECK(!HelmParseJsonString(trunc, strlen(trunc), "s", sbuf, sizeof(sbuf)), "reject truncated escape");

    // Oversized length bound (> 16 MB) rejected immediately without dereferencing beyond buffer.
    CHECK(!HelmParseJsonString("{\"a\":\"b\"}", (size_t)32 * 1024 * 1024, "a", sbuf, sizeof(sbuf)), "reject >16MB JSON");
}

static void test_authenticode_cli(const char *cur, const char *next, const char *expect) {
    uint8_t err[512];
    memset(err, 0, sizeof(err));
    int64_t n = helm_updates_check_sig((const uint8_t *)cur, strlen(cur),
                                       (const uint8_t *)next, strlen(next),
                                       err, sizeof(err) - 1);
    bool allowed = (n == 0);
    if (strcmp(expect, "allow") == 0) {
        CHECK(allowed, allowed ? "ok" : (const char *)err);
    } else {
        CHECK(!allowed, "expected Authenticode rejection");
    }
}

int main(int argc, char **argv) {
    if (argc == 5 && strcmp(argv[1], "--check-sig") == 0) {
        test_authenticode_cli(argv[2], argv[3], argv[4]);
        if (g_fails != 0) return 1;
        printf("PASS: check-sig (%s)\n", argv[4]);
        return 0;
    }

    if (argc < 2) {
        fprintf(stderr, "Usage: %s <temp-dir>\n", argv[0]);
        return 2;
    }
    wchar_t root[4096];
    if (HelmWinUtf8ToWide(argv[1], strlen(argv[1]), root, 4096) == 0) return 2;

    test_zip_security(root);
    test_menu_json_bounds();

    if (g_fails != 0) {
        fprintf(stderr, "FAILED %d checks.\n", g_fails);
        return 1;
    }
    printf("ALL NATIVE WINDOWS SECURITY & BOUNDS TESTS PASSED.\n");
    return 0;
}

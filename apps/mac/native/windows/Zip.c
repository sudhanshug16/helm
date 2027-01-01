// Pure-C ZIP archive extractor (STORE + RFC 1951 DEFLATE + CRC-32 + optional BCrypt SHA-256)
// with full UTF-16 Win32 extended-length (`\\?\`) paths and hardened path/reparse-point validation.
#include "Zip.h"

#include <bcrypt.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#define ZIP_MAX_ENTRIES        16384u
#define ZIP_MAX_CD_BYTES       (64u * 1024u * 1024u)
#define ZIP_MAX_ENTRY_BYTES    (512u * 1024u * 1024u)
#define ZIP_MAX_TOTAL_BYTES    (1024ULL * 1024ULL * 1024ULL)
#define ZIP_MAX_PATH_WCHARS    8192u

// --- Little-endian readers & CRC-32 -------------------------------------------------------------------------------------

static uint16_t rd16(const uint8_t *p) {
    return (uint16_t)((uint16_t)p[0] | ((uint16_t)p[1] << 8));
}
static uint32_t rd32(const uint8_t *p) {
    return (uint32_t)p[0] | ((uint32_t)p[1] << 8) | ((uint32_t)p[2] << 16) | ((uint32_t)p[3] << 24);
}
static uint64_t rd64(const uint8_t *p) {
    return (uint64_t)rd32(p) | ((uint64_t)rd32(p + 4) << 32);
}

static uint32_t crc32_table[256];
static volatile LONG crc32_init_state = 0;

static void init_crc32(void) {
    if (InterlockedCompareExchange(&crc32_init_state, 0, 0) == 2) return;
    if (InterlockedCompareExchange(&crc32_init_state, 1, 0) == 0) {
        for (uint32_t i = 0; i < 256; i++) {
            uint32_t c = i;
            for (int k = 0; k < 8; k++) c = (c & 1u) ? (0xEDB88320u ^ (c >> 1)) : (c >> 1);
            crc32_table[i] = c;
        }
        InterlockedExchange(&crc32_init_state, 2);
    } else {
        while (InterlockedCompareExchange(&crc32_init_state, 0, 0) != 2) SwitchToThread();
    }
}

static uint32_t calc_crc32(const uint8_t *data, size_t len) {
    init_crc32();
    uint32_t c = 0xFFFFFFFFu;
    for (size_t i = 0; i < len; i++) {
        c = crc32_table[(c ^ data[i]) & 0xFFu] ^ (c >> 8);
    }
    return c ^ 0xFFFFFFFFu;
}

// --- RFC 1951 DEFLATE Inflate -------------------------------------------------------------------------------------------

typedef struct BitReader {
    const uint8_t *src;
    size_t         len;
    size_t         pos;
    uint32_t       bitbuf;
    int            bitcnt;
} BitReader;

static int br_bits(BitReader *b, int n) {
    while (b->bitcnt < n) {
        if (b->pos >= b->len) return -1;
        b->bitbuf |= (uint32_t)b->src[b->pos++] << b->bitcnt;
        b->bitcnt += 8;
    }
    int v = (int)(b->bitbuf & ((1u << n) - 1u));
    b->bitbuf >>= n;
    b->bitcnt -= n;
    return v;
}

static void br_align(BitReader *b) {
    b->bitbuf = 0;
    b->bitcnt = 0;
}

#define MAX_BITS 15
typedef struct Huff {
    int count[MAX_BITS + 1];
    int symbol[288];
} Huff;

static bool huff_build(Huff *h, const uint8_t *lengths, int n) {
    int offs[MAX_BITS + 1];
    memset(h->count, 0, sizeof(h->count));
    for (int i = 0; i < n; i++) {
        if (lengths[i] > MAX_BITS) return false;
        h->count[lengths[i]]++;
    }
    if (h->count[0] == n) return true;
    int left = 1;
    for (int len = 1; len <= MAX_BITS; len++) {
        left <<= 1;
        left -= h->count[len];
        if (left < 0) return false;
    }
    offs[1] = 0;
    for (int len = 1; len < MAX_BITS; len++) {
        offs[len + 1] = offs[len] + h->count[len];
    }
    for (int sym = 0; sym < n; sym++) {
        if (lengths[sym] != 0) {
            h->symbol[offs[lengths[sym]]++] = sym;
        }
    }
    return true;
}

static int huff_decode(BitReader *b, const Huff *h) {
    int code = 0, first = 0, index = 0;
    for (int len = 1; len <= MAX_BITS; len++) {
        int bit = br_bits(b, 1);
        if (bit < 0) return -1;
        code |= bit;
        int c = h->count[len];
        if (code - c < first) return h->symbol[index + (code - first)];
        index += c;
        first += c;
        first <<= 1;
        code <<= 1;
    }
    return -1;
}

static bool inflate_block(BitReader *b, const Huff *lencode, const Huff *distcode,
                          uint8_t *dst, size_t dst_cap, size_t *dst_pos) {
    static const uint16_t len_base[29] = {
        3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31,
        35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258
    };
    static const uint8_t len_extra[29] = {
        0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2,
        3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0
    };
    static const uint16_t dist_base[30] = {
        1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193,
        257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145,
        8193, 12289, 16385, 24577
    };
    static const uint8_t dist_extra[30] = {
        0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6,
        7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13
    };

    for (;;) {
        int sym = huff_decode(b, lencode);
        if (sym < 0) return false;
        if (sym < 256) {
            if (*dst_pos >= dst_cap) return false;
            dst[(*dst_pos)++] = (uint8_t)sym;
        } else if (sym == 256) {
            return true;
        } else {
            sym -= 257;
            if (sym >= 29) return false;
            int ex = len_extra[sym] ? br_bits(b, len_extra[sym]) : 0;
            if (ex < 0) return false;
            size_t copy_len = (size_t)len_base[sym] + (size_t)ex;
            int dsym = huff_decode(b, distcode);
            if (dsym < 0 || dsym >= 30) return false;
            int dex = dist_extra[dsym] ? br_bits(b, dist_extra[dsym]) : 0;
            if (dex < 0) return false;
            size_t dist = (size_t)dist_base[dsym] + (size_t)dex;
            if (dist == 0 || dist > *dst_pos || copy_len > dst_cap - *dst_pos) return false;
            for (size_t i = 0; i < copy_len; i++) {
                dst[*dst_pos] = dst[*dst_pos - dist];
                (*dst_pos)++;
            }
        }
    }
}

static bool inflate_buffer(const uint8_t *src, size_t src_len, uint8_t *dst, size_t dst_cap, size_t *out_len) {
    BitReader b;
    b.src = src; b.len = src_len; b.pos = 0; b.bitbuf = 0; b.bitcnt = 0;
    size_t pos = 0;

    int bfinal = 0;
    do {
        bfinal = br_bits(&b, 1);
        int btype = br_bits(&b, 2);
        if (bfinal < 0 || btype < 0) return false;
        if (btype == 0) {
            br_align(&b);
            if (b.pos > b.len || b.len - b.pos < 4) return false;
            uint16_t len = rd16(b.src + b.pos);
            uint16_t nlen = rd16(b.src + b.pos + 2);
            b.pos += 4;
            if ((uint16_t)(len ^ 0xFFFFu) != nlen) return false;
            if (len > b.len - b.pos || len > dst_cap - pos) return false;
            memcpy(dst + pos, b.src + b.pos, len);
            b.pos += len;
            pos += len;
        } else if (btype == 1) {
            uint8_t ll[288], dl[32];
            int i = 0;
            for (; i < 144; i++) ll[i] = 8;
            for (; i < 256; i++) ll[i] = 9;
            for (; i < 280; i++) ll[i] = 7;
            for (; i < 288; i++) ll[i] = 8;
            for (i = 0; i < 32; i++) dl[i] = 5;
            Huff lh, dh;
            if (!huff_build(&lh, ll, 288) || !huff_build(&dh, dl, 32)) return false;
            if (!inflate_block(&b, &lh, &dh, dst, dst_cap, &pos)) return false;
        } else if (btype == 2) {
            static const uint8_t order[19] = {
                16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15
            };
            int hlit = br_bits(&b, 5);
            int hdist = br_bits(&b, 5);
            int hclen = br_bits(&b, 4);
            if (hlit < 0 || hdist < 0 || hclen < 0) return false;
            hlit += 257; hdist += 1; hclen += 4;
            if (hlit > 286 || hdist > 30) return false;

            uint8_t clen[19];
            memset(clen, 0, sizeof(clen));
            for (int i = 0; i < hclen; i++) {
                int v = br_bits(&b, 3);
                if (v < 0) return false;
                clen[order[i]] = (uint8_t)v;
            }
            Huff ch;
            if (!huff_build(&ch, clen, 19)) return false;

            uint8_t lengths[320];
            int total = hlit + hdist;
            int idx = 0;
            while (idx < total) {
                int sym = huff_decode(&b, &ch);
                if (sym < 0) return false;
                if (sym < 16) {
                    lengths[idx++] = (uint8_t)sym;
                } else {
                    uint8_t rep_val = 0;
                    int rep = 0;
                    if (sym == 16) {
                        if (idx == 0) return false;
                        rep_val = lengths[idx - 1];
                        int ex = br_bits(&b, 2);
                        if (ex < 0) return false;
                        rep = 3 + ex;
                    } else if (sym == 17) {
                        int ex = br_bits(&b, 3);
                        if (ex < 0) return false;
                        rep = 3 + ex;
                    } else if (sym == 18) {
                        int ex = br_bits(&b, 7);
                        if (ex < 0) return false;
                        rep = 11 + ex;
                    } else {
                        return false;
                    }
                    if (idx + rep > total) return false;
                    while (rep-- > 0) lengths[idx++] = rep_val;
                }
            }
            Huff lh, dh;
            if (!huff_build(&lh, lengths, hlit) || !huff_build(&dh, lengths + hlit, hdist)) return false;
            if (!inflate_block(&b, &lh, &dh, dst, dst_cap, &pos)) return false;
        } else {
            return false;
        }
    } while (!bfinal);

    if (out_len) *out_len = pos;
    return true;
}

// --- Path hardening, extended-length `\\?\` conversion, and reparse-point checks ----------------------------------------

bool HelmWinZipToLongPath(const wchar_t *path, wchar_t *out, size_t wcap) {
    if (!path || !path[0] || !out || wcap < 16) return false;
    size_t len = wcslen(path);
    if (len >= ZIP_MAX_PATH_WCHARS) return false;

    wchar_t *norm = (wchar_t *)malloc((len + 1) * sizeof(wchar_t));
    if (!norm) return false;
    for (size_t i = 0; i <= len; i++) norm[i] = (path[i] == L'/') ? L'\\' : path[i];

    if (len >= 4 && wcsncmp(norm, L"\\\\?\\", 4) == 0) {
        if (len >= wcap) { free(norm); return false; }
        memcpy(out, norm, (len + 1) * sizeof(wchar_t));
        free(norm);
        return true;
    }

    // If path is already drive-absolute and clean (no "." or ".." segments), prefix directly so
    // GetFullPathNameW doesn't choke on >260 char inputs when LongPathsEnabled is 0.
    bool is_drive_abs = (len >= 3 && ((norm[0] >= L'A' && norm[0] <= L'Z') || (norm[0] >= L'a' && norm[0] <= L'z')) &&
                         norm[1] == L':' && norm[2] == L'\\');
    bool is_unc = (len >= 3 && norm[0] == L'\\' && norm[1] == L'\\' && norm[2] != L'\\');
    bool has_dot_seg = false;
    for (size_t i = 0; i < len; i++) {
        if (norm[i] == L'.') {
            bool left_sep = (i == 0 || norm[i - 1] == L'\\');
            bool one_dot = left_sep && (i + 1 == len || norm[i + 1] == L'\\');
            bool two_dot = left_sep && (i + 1 < len && norm[i + 1] == L'.') && (i + 2 == len || norm[i + 2] == L'\\');
            if (one_dot || two_dot) { has_dot_seg = true; break; }
        }
    }

    if ((is_drive_abs || is_unc) && !has_dot_seg) {
        // Collapse duplicate backslashes after prefix.
        size_t pos = 0;
        if (is_unc) {
            if (8 >= wcap) { free(norm); return false; }
            memcpy(out, L"\\\\?\\UNC\\", 8 * sizeof(wchar_t));
            pos = 8;
            for (size_t i = 2; i < len; i++) {
                if (norm[i] == L'\\' && pos > 8 && out[pos - 1] == L'\\') continue;
                if (pos + 1 >= wcap) { free(norm); return false; }
                out[pos++] = norm[i];
            }
        } else {
            if (4 >= wcap) { free(norm); return false; }
            memcpy(out, L"\\\\?\\", 4 * sizeof(wchar_t));
            pos = 4;
            for (size_t i = 0; i < len; i++) {
                if (norm[i] == L'\\' && pos > 4 && out[pos - 1] == L'\\') continue;
                if (pos + 1 >= wcap) { free(norm); return false; }
                out[pos++] = norm[i];
            }
        }
        while (pos > 7 && out[pos - 1] == L'\\') pos--;
        out[pos] = L'\0';
        free(norm);
        return true;
    }

    wchar_t *full = (wchar_t *)malloc(ZIP_MAX_PATH_WCHARS * sizeof(wchar_t));
    if (!full) { free(norm); return false; }
    DWORD n = GetFullPathNameW(norm, ZIP_MAX_PATH_WCHARS, full, NULL);
    free(norm);
    if (n == 0 || n >= ZIP_MAX_PATH_WCHARS) { free(full); return false; }

    bool ok = false;
    if (wcsncmp(full, L"\\\\?\\", 4) == 0) {
        if ((size_t)n < wcap) { memcpy(out, full, ((size_t)n + 1) * sizeof(wchar_t)); ok = true; }
    } else if (full[0] == L'\\' && full[1] == L'\\') {
        size_t need = 8 + (size_t)(n - 2) + 1;
        if (need <= wcap) {
            memcpy(out, L"\\\\?\\UNC\\", 8 * sizeof(wchar_t));
            memcpy(out + 8, full + 2, ((size_t)(n - 2) + 1) * sizeof(wchar_t));
            ok = true;
        }
    } else if (n >= 3 && full[1] == L':' && full[2] == L'\\') {
        size_t need = 4 + (size_t)n + 1;
        if (need <= wcap) {
            memcpy(out, L"\\\\?\\", 4 * sizeof(wchar_t));
            memcpy(out + 4, full, ((size_t)n + 1) * sizeof(wchar_t));
            ok = true;
        }
    } else if ((size_t)n < wcap) {
        memcpy(out, full, ((size_t)n + 1) * sizeof(wchar_t));
        ok = true;
    }
    free(full);
    return ok;
}

static bool is_windows_device_name(const char *seg, size_t len) {
    // Strip extension (everything from first '.' onward) and trailing spaces/dots.
    size_t base = len;
    for (size_t i = 0; i < len; i++) {
        if (seg[i] == '.') { base = i; break; }
    }
    while (base > 0 && seg[base - 1] == ' ') base--;
    if (base == 3) {
        char u[4];
        for (int i = 0; i < 3; i++) {
            char c = seg[i];
            u[i] = (c >= 'a' && c <= 'z') ? (char)(c - 'a' + 'A') : c;
        }
        u[3] = '\0';
        if (strcmp(u, "CON") == 0 || strcmp(u, "PRN") == 0 || strcmp(u, "AUX") == 0 || strcmp(u, "NUL") == 0) {
            return true;
        }
    } else if (base == 4) {
        char u[5];
        for (int i = 0; i < 4; i++) {
            char c = seg[i];
            u[i] = (c >= 'a' && c <= 'z') ? (char)(c - 'a' + 'A') : c;
        }
        u[4] = '\0';
        if ((strncmp(u, "COM", 3) == 0 || strncmp(u, "LPT", 3) == 0) && u[3] >= '0' && u[3] <= '9') {
            return true;
        }
    }
    return false;
}

bool HelmWinZipIsSafeRelPath(const char *name, size_t nlen) {
    if (!name || nlen == 0 || nlen > 2048) return false;
    if (name[0] == '/' || name[0] == '\\') return false;

    // Allow a single trailing slash for directory entries, strip it for segment inspection.
    while (nlen > 0 && (name[nlen - 1] == '/' || name[nlen - 1] == '\\')) nlen--;
    if (nlen == 0) return false;

    for (size_t i = 0; i < nlen; i++) {
        unsigned char c = (unsigned char)name[i];
        if (c < 0x20 || c == ':' || c == '<' || c == '>' || c == '"' || c == '|' || c == '?' || c == '*') {
            return false;
        }
    }

    size_t seg_start = 0;
    for (size_t i = 0; i <= nlen; i++) {
        bool at_sep = (i == nlen || name[i] == '/' || name[i] == '\\');
        if (!at_sep) continue;
        size_t slen = i - seg_start;
        if (slen == 0) return false; // empty segment (e.g. "a//b")
        const char *seg = name + seg_start;
        if ((slen == 1 && seg[0] == '.') || (slen == 2 && seg[0] == '.' && seg[1] == '.')) return false;
        if (seg[slen - 1] == '.' || seg[slen - 1] == ' ') return false;
        if (is_windows_device_name(seg, slen)) return false;
        seg_start = i + 1;
    }
    return true;
}

static bool is_reparse_point_long(const wchar_t *long_path) {
    DWORD attr = GetFileAttributesW(long_path);
    return (attr != INVALID_FILE_ATTRIBUTES) && ((attr & FILE_ATTRIBUTE_REPARSE_POINT) != 0);
}

bool HelmWinZipHasReparseInTree(const wchar_t *base_dir, const wchar_t *rel_path) {
    if (!base_dir || !base_dir[0]) return true;
    wchar_t *long_base = (wchar_t *)malloc(ZIP_MAX_PATH_WCHARS * sizeof(wchar_t));
    if (!long_base) return true;
    if (!HelmWinZipToLongPath(base_dir, long_base, ZIP_MAX_PATH_WCHARS)) {
        free(long_base);
        return true;
    }
    if (is_reparse_point_long(long_base)) {
        free(long_base);
        return true;
    }
    if (!rel_path || !rel_path[0]) {
        free(long_base);
        return false;
    }

    size_t blen = wcslen(long_base);
    size_t rlen = wcslen(rel_path);
    if (blen + 1 + rlen + 1 >= ZIP_MAX_PATH_WCHARS) {
        free(long_base);
        return true;
    }

    wchar_t *cur = (wchar_t *)malloc(ZIP_MAX_PATH_WCHARS * sizeof(wchar_t));
    if (!cur) { free(long_base); return true; }
    memcpy(cur, long_base, blen * sizeof(wchar_t));
    size_t pos = blen;
    if (pos > 0 && cur[pos - 1] != L'\\') cur[pos++] = L'\\';
    size_t seg_pos = pos;
    free(long_base);

    for (size_t i = 0; i <= rlen; i++) {
        wchar_t ch = (i < rlen) ? rel_path[i] : L'\0';
        if (ch == L'/') ch = L'\\';
        if (ch == L'\\' || ch == L'\0') {
            if (pos > seg_pos) {
                cur[pos] = L'\0';
                if (is_reparse_point_long(cur)) {
                    free(cur);
                    return true;
                }
            }
            if (ch == L'\\') {
                if (pos + 1 >= ZIP_MAX_PATH_WCHARS) { free(cur); return true; }
                cur[pos++] = L'\\';
                seg_pos = pos;
            }
        } else {
            if (pos + 1 >= ZIP_MAX_PATH_WCHARS) { free(cur); return true; }
            cur[pos++] = ch;
        }
    }
    free(cur);
    return false;
}

// --- Win32 file helpers (extended-length aware) -------------------------------------------------------------------------

static bool zip_mkdir_p_long(const wchar_t *long_dir) {
    if (!long_dir || !long_dir[0]) return false;
    size_t n = wcslen(long_dir);
    if (n == 0 || n >= ZIP_MAX_PATH_WCHARS) return false;
    wchar_t *tmp = (wchar_t *)malloc((n + 1) * sizeof(wchar_t));
    if (!tmp) return false;
    memcpy(tmp, long_dir, (n + 1) * sizeof(wchar_t));

    size_t start = 0;
    if (n >= 8 && wcsncmp(tmp, L"\\\\?\\UNC\\", 8) == 0) {
        start = 8;
        while (start < n && tmp[start] != L'\\') start++;
        if (start < n) start++;
        while (start < n && tmp[start] != L'\\') start++;
        if (start < n) start++;
    } else if (n >= 7 && wcsncmp(tmp, L"\\\\?\\", 4) == 0 && tmp[5] == L':' && tmp[6] == L'\\') {
        start = 7;
    } else if (n >= 3 && tmp[1] == L':' && tmp[2] == L'\\') {
        start = 3;
    }

    for (size_t i = start; i < n; i++) {
        if (tmp[i] == L'\\') {
            tmp[i] = L'\0';
            if (tmp[0]) {
                DWORD attr = GetFileAttributesW(tmp);
                if (attr != INVALID_FILE_ATTRIBUTES) {
                    if ((attr & FILE_ATTRIBUTE_REPARSE_POINT) || !(attr & FILE_ATTRIBUTE_DIRECTORY)) {
                        free(tmp);
                        return false;
                    }
                } else if (!CreateDirectoryW(tmp, NULL) && GetLastError() != ERROR_ALREADY_EXISTS) {
                    free(tmp);
                    return false;
                }
            }
            tmp[i] = L'\\';
        }
    }
    DWORD attr = GetFileAttributesW(tmp);
    bool ok = false;
    if (attr != INVALID_FILE_ATTRIBUTES) {
        ok = !(attr & FILE_ATTRIBUTE_REPARSE_POINT) && ((attr & FILE_ATTRIBUTE_DIRECTORY) != 0);
    } else {
        ok = CreateDirectoryW(tmp, NULL) || GetLastError() == ERROR_ALREADY_EXISTS;
    }
    free(tmp);
    return ok;
}

static bool write_all_file(HANDLE fh, const uint8_t *data, size_t len) {
    size_t off = 0;
    while (off < len) {
        DWORD chunk = (len - off > 1024u * 1024u) ? (1024u * 1024u) : (DWORD)(len - off);
        DWORD wr = 0;
        if (!WriteFile(fh, data + off, chunk, &wr, NULL) || wr == 0) return false;
        off += wr;
    }
    return true;
}

static bool read_at(HANDLE fh, uint64_t offset, uint8_t *buf, size_t len) {
    if (offset > (uint64_t)0x7FFFFFFFFFFFFFFFULL) return false;
    LARGE_INTEGER li;
    li.QuadPart = (LONGLONG)offset;
    if (!SetFilePointerEx(fh, li, NULL, FILE_BEGIN)) return false;
    size_t off = 0;
    while (off < len) {
        DWORD chunk = (len - off > 1024u * 1024u) ? (1024u * 1024u) : (DWORD)(len - off);
        DWORD got = 0;
        if (!ReadFile(fh, buf + off, chunk, &got, NULL) || got == 0) return false;
        off += got;
    }
    return true;
}

static bool verify_handle_sha256(HANDLE fh, uint64_t offset, uint64_t len, const char *want_hex) {
    if (!want_hex || strlen(want_hex) != 64) return false;
    if (offset > (uint64_t)0x7FFFFFFFFFFFFFFFULL) return false;
    LARGE_INTEGER li;
    li.QuadPart = (LONGLONG)offset;
    if (!SetFilePointerEx(fh, li, NULL, FILE_BEGIN)) return false;

    BCRYPT_ALG_HANDLE alg = NULL;
    BCRYPT_HASH_HANDLE hash = NULL;
    PUCHAR obj = NULL;
    DWORD obj_len = 0, cb_res = 0;
    bool ok = false;

    if (BCryptOpenAlgorithmProvider(&alg, BCRYPT_SHA256_ALGORITHM, NULL, 0) != 0) goto done;
    if (BCryptGetProperty(alg, BCRYPT_OBJECT_LENGTH, (PUCHAR)&obj_len, sizeof(obj_len), &cb_res, 0) != 0 || obj_len == 0) goto done;
    obj = (PUCHAR)malloc(obj_len);
    if (!obj) goto done;
    if (BCryptCreateHash(alg, &hash, obj, obj_len, NULL, 0, 0) != 0) goto done;

    uint8_t buf[65536];
    uint64_t rem = len;
    while (rem > 0) {
        DWORD want = rem > sizeof(buf) ? (DWORD)sizeof(buf) : (DWORD)rem;
        DWORD got = 0;
        if (!ReadFile(fh, buf, want, &got, NULL) || got == 0) goto done;
        if (BCryptHashData(hash, buf, got, 0) != 0) goto done;
        rem -= got;
    }

    uint8_t digest[32];
    if (BCryptFinishHash(hash, digest, sizeof(digest), 0) != 0) goto done;

    char hex[65];
    for (int i = 0; i < 32; i++) snprintf(hex + i * 2, 3, "%02x", digest[i]);
    // Constant-time case-insensitive hex compare.
    unsigned char diff = 0;
    for (int i = 0; i < 64; i++) {
        char a = hex[i];
        char b = want_hex[i];
        if (b >= 'A' && b <= 'Z') b = (char)(b - 'A' + 'a');
        diff |= (unsigned char)(a ^ b);
    }
    ok = (diff == 0);

done:
    if (hash) BCryptDestroyHash(hash);
    if (obj) free(obj);
    if (alg) BCryptCloseAlgorithmProvider(alg, 0);
    return ok;
}

static bool write_file_replacing(const wchar_t *long_dst, const uint8_t *data, size_t len, bool replace_running) {
    size_t dlen = wcslen(long_dst);
    if (dlen + 32 >= ZIP_MAX_PATH_WCHARS) return false;

    wchar_t *parent = (wchar_t *)malloc((dlen + 1) * sizeof(wchar_t));
    wchar_t *tmp = (wchar_t *)malloc((dlen + 32) * sizeof(wchar_t));
    wchar_t *old = (wchar_t *)malloc((dlen + 32) * sizeof(wchar_t));
    if (!parent || !tmp || !old) {
        free(parent); free(tmp); free(old);
        return false;
    }

    memcpy(parent, long_dst, (dlen + 1) * sizeof(wchar_t));
    wchar_t *sep = wcsrchr(parent, L'\\');
    if (sep && sep > parent) {
        *sep = L'\0';
        if (!zip_mkdir_p_long(parent)) {
            free(parent); free(tmp); free(old);
            return false;
        }
    }
    free(parent);

    // Refuse to overwrite a symlink/reparse point at dst or tmp.
    if (is_reparse_point_long(long_dst)) { free(tmp); free(old); return false; }

    int tn = _snwprintf(tmp, dlen + 32, L"%s.new", long_dst);
    if (tn <= 0 || (size_t)tn >= dlen + 32) { free(tmp); free(old); return false; }
    if (is_reparse_point_long(tmp)) { free(tmp); free(old); return false; }

    HANDLE fh = CreateFileW(tmp, GENERIC_WRITE, 0, NULL, CREATE_ALWAYS,
                            FILE_ATTRIBUTE_NORMAL | FILE_FLAG_OPEN_REPARSE_POINT, NULL);
    if (fh == INVALID_HANDLE_VALUE) { free(tmp); free(old); return false; }
    bool ok = write_all_file(fh, data, len) && FlushFileBuffers(fh);
    CloseHandle(fh);
    if (!ok) {
        DeleteFileW(tmp);
        free(tmp); free(old);
        return false;
    }

    if (MoveFileExW(tmp, long_dst, MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH)) {
        free(tmp); free(old);
        return true;
    }
    if (!replace_running) {
        DeleteFileW(tmp);
        free(tmp); free(old);
        return false;
    }

    // Target may be a running .exe; rename it aside to .old and move new file into place.
    _snwprintf(old, dlen + 32, L"%s.old", long_dst);
    old[dlen + 31] = L'\0';
    DeleteFileW(old);
    if (!MoveFileExW(long_dst, old, MOVEFILE_REPLACE_EXISTING)) {
        _snwprintf(old, dlen + 32, L"%s.%lu.old", long_dst, (unsigned long)GetCurrentProcessId());
        old[dlen + 31] = L'\0';
        if (!MoveFileExW(long_dst, old, MOVEFILE_REPLACE_EXISTING)) {
            DeleteFileW(tmp);
            free(tmp); free(old);
            return false;
        }
    }
    if (MoveFileExW(tmp, long_dst, MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH)) {
        free(tmp); free(old);
        return true;
    }
    // Roll back on failure.
    MoveFileExW(old, long_dst, MOVEFILE_REPLACE_EXISTING);
    DeleteFileW(tmp);
    free(tmp); free(old);
    return false;
}

// --- Public API ---------------------------------------------------------------------------------------------------------

bool HelmWinZipFindFooter(const wchar_t *file_path, uint64_t *offset_out, uint64_t *size_out) {
    if (!file_path || !offset_out || !size_out) return false;
    wchar_t *long_path = (wchar_t *)malloc(ZIP_MAX_PATH_WCHARS * sizeof(wchar_t));
    if (!long_path) return false;
    bool lp_ok = HelmWinZipToLongPath(file_path, long_path, ZIP_MAX_PATH_WCHARS);
    HANDLE fh = CreateFileW(lp_ok ? long_path : file_path, GENERIC_READ,
                            FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
                            NULL, OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, NULL);
    free(long_path);
    if (fh == INVALID_HANDLE_VALUE) return false;
    LARGE_INTEGER fsz;
    bool ok = false;
    if (GetFileSizeEx(fh, &fsz) && fsz.QuadPart >= HELM_ZIP_FOOTER_SIZE) {
        // Scan backwards across the last 128 KB so an appended Authenticode signature table
        // (PKCS#7 certificate chain + RFC 3161 timestamp) never hides the HLMZ0001 footer.
        uint64_t file_size = (uint64_t)fsz.QuadPart;
        size_t scan_len = (file_size > 131072ULL) ? 131072u : (size_t)file_size;
        uint64_t scan_base = file_size - (uint64_t)scan_len;
        uint8_t *buf = (uint8_t *)malloc(scan_len);
        if (buf && read_at(fh, scan_base, buf, scan_len)) {
            for (size_t pos = scan_len - HELM_ZIP_FOOTER_SIZE + 1; pos-- > 0;) {
                if (memcmp(buf + pos, HELM_ZIP_FOOTER_MAGIC, 8) != 0) continue;
                uint64_t off = rd64(buf + pos + 8);
                uint64_t sz = rd64(buf + pos + 16);
                uint64_t foot_abs = scan_base + (uint64_t)pos;
                uint8_t pk[4] = { 0, 0, 0, 0 };
                if (sz >= 22 && off <= foot_abs && sz <= foot_abs - off &&
                    off + sz == foot_abs &&
                    read_at(fh, off, pk, 4) &&
                    pk[0] == 'P' && pk[1] == 'K' && pk[2] == 3 && pk[3] == 4) {
                    *offset_out = off;
                    *size_out = sz;
                    ok = true;
                    break;
                }
            }
        }
        free(buf);
    }
    CloseHandle(fh);
    return ok;
}

static void set_err(char *out, size_t cap, const char *msg) {
    if (out && cap > 0) snprintf(out, cap, "%s", msg ? msg : "");
}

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
    size_t err_cap)
{
    if (!zip_path || !dst_dir || !dst_dir[0]) {
        set_err(err_out, err_cap, "invalid arguments");
        return false;
    }

    wchar_t *long_zip = (wchar_t *)malloc(ZIP_MAX_PATH_WCHARS * sizeof(wchar_t));
    wchar_t *long_dst_dir = (wchar_t *)malloc(ZIP_MAX_PATH_WCHARS * sizeof(wchar_t));
    if (!long_zip || !long_dst_dir) {
        free(long_zip); free(long_dst_dir);
        set_err(err_out, err_cap, "out of memory");
        return false;
    }
    if (!HelmWinZipToLongPath(zip_path, long_zip, ZIP_MAX_PATH_WCHARS) ||
        !HelmWinZipToLongPath(dst_dir, long_dst_dir, ZIP_MAX_PATH_WCHARS)) {
        free(long_zip); free(long_dst_dir);
        set_err(err_out, err_cap, "invalid path");
        return false;
    }

    // When verifying SHA-256, deny concurrent write/delete sharing so no process can swap the file
    // between checksum verification and extraction (zero TOCTOU).
    DWORD share = (expected_sha256_hex && expected_sha256_hex[0])
                      ? FILE_SHARE_READ
                      : (FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE);
    HANDLE fh = CreateFileW(long_zip, GENERIC_READ, share, NULL, OPEN_EXISTING, FILE_FLAG_RANDOM_ACCESS, NULL);
    free(long_zip);
    if (fh == INVALID_HANDLE_VALUE) {
        free(long_dst_dir);
        set_err(err_out, err_cap, "could not open archive");
        return false;
    }

    LARGE_INTEGER fsz;
    if (!GetFileSizeEx(fh, &fsz) || fsz.QuadPart < 22) {
        CloseHandle(fh); free(long_dst_dir);
        set_err(err_out, err_cap, "archive is empty");
        return false;
    }
    uint64_t file_size = (uint64_t)fsz.QuadPart;
    if (zip_offset > file_size) {
        CloseHandle(fh); free(long_dst_dir);
        set_err(err_out, err_cap, "archive bounds invalid");
        return false;
    }
    uint64_t total_len = (zip_size > 0) ? zip_size : (file_size - zip_offset);
    if (total_len < 22 || total_len > file_size - zip_offset) {
        CloseHandle(fh); free(long_dst_dir);
        set_err(err_out, err_cap, "archive bounds invalid");
        return false;
    }

    if (expected_sha256_hex && expected_sha256_hex[0]) {
        if (!verify_handle_sha256(fh, zip_offset, total_len, expected_sha256_hex)) {
            CloseHandle(fh); free(long_dst_dir);
            set_err(err_out, err_cap, "SHA-256 checksum mismatch");
            return false;
        }
    }

    // Locate End of Central Directory (EOCD) within the last 65557 bytes.
    size_t tail_len = (total_len > 65557ULL) ? 65557u : (size_t)total_len;
    uint8_t *tail = (uint8_t *)malloc(tail_len);
    if (!tail) { CloseHandle(fh); free(long_dst_dir); set_err(err_out, err_cap, "out of memory"); return false; }
    if (!read_at(fh, zip_offset + total_len - tail_len, tail, tail_len)) {
        free(tail); CloseHandle(fh); free(long_dst_dir); set_err(err_out, err_cap, "read error locating EOCD"); return false;
    }

    int eocd_at = -1;
    for (int i = (int)tail_len - 22; i >= 0; i--) {
        if (rd32(tail + i) == 0x06054B50u) {
            uint16_t clen = rd16(tail + i + 20);
            if ((size_t)i + 22u + (size_t)clen == tail_len) {
                eocd_at = i;
                break;
            }
        }
    }
    if (eocd_at < 0) {
        free(tail); CloseHandle(fh); free(long_dst_dir); set_err(err_out, err_cap, "missing ZIP central directory"); return false;
    }

    uint16_t disk_no = rd16(tail + eocd_at + 4);
    uint16_t cd_disk = rd16(tail + eocd_at + 6);
    uint16_t disk_entries = rd16(tail + eocd_at + 8);
    uint16_t total_entries = rd16(tail + eocd_at + 10);
    uint32_t cd_size = rd32(tail + eocd_at + 12);
    uint32_t cd_off = rd32(tail + eocd_at + 16);
    free(tail);

    if (disk_no != 0 || cd_disk != 0 || disk_entries != total_entries ||
        total_entries == 0xFFFFu || total_entries > ZIP_MAX_ENTRIES ||
        cd_size == 0xFFFFFFFFu || cd_off == 0xFFFFFFFFu || cd_size > ZIP_MAX_CD_BYTES) {
        CloseHandle(fh); free(long_dst_dir);
        set_err(err_out, err_cap, "unsupported or oversized ZIP directory");
        return false;
    }
    if ((uint64_t)cd_off > total_len || (uint64_t)cd_size > total_len - (uint64_t)cd_off) {
        CloseHandle(fh); free(long_dst_dir);
        set_err(err_out, err_cap, "corrupt central directory bounds");
        return false;
    }

    uint8_t *cd = (uint8_t *)malloc(cd_size ? cd_size : 1);
    if (!cd) { CloseHandle(fh); free(long_dst_dir); set_err(err_out, err_cap, "out of memory"); return false; }
    if (cd_size > 0 && !read_at(fh, zip_offset + cd_off, cd, cd_size)) {
        free(cd); CloseHandle(fh); free(long_dst_dir); set_err(err_out, err_cap, "read error reading central directory"); return false;
    }

    if (is_reparse_point_long(long_dst_dir) || !zip_mkdir_p_long(long_dst_dir)) {
        free(cd); CloseHandle(fh); free(long_dst_dir);
        set_err(err_out, err_cap, "destination directory is invalid or a reparse point");
        return false;
    }

    size_t pos = 0;
    uint16_t processed = 0;
    int done_files = 0;
    uint64_t total_extracted = 0;
    bool ok = true;

    wchar_t *wrel = (wchar_t *)malloc(ZIP_MAX_PATH_WCHARS * sizeof(wchar_t));
    wchar_t *long_full = (wchar_t *)malloc(ZIP_MAX_PATH_WCHARS * sizeof(wchar_t));
    if (!wrel || !long_full) {
        free(wrel); free(long_full); free(cd); CloseHandle(fh); free(long_dst_dir);
        set_err(err_out, err_cap, "out of memory");
        return false;
    }

    for (uint16_t e = 0; e < total_entries; e++) {
        if (pos + 46u > cd_size) {
            set_err(err_out, err_cap, "truncated central directory");
            ok = false;
            break;
        }
        if (rd32(cd + pos) != 0x02014B50u) {
            set_err(err_out, err_cap, "corrupt central directory entry");
            ok = false;
            break;
        }
        uint16_t ver_made = rd16(cd + pos + 4);
        uint16_t gp_flags = rd16(cd + pos + 8);
        uint16_t method = rd16(cd + pos + 10);
        uint32_t want_crc = rd32(cd + pos + 16);
        uint32_t comp_sz = rd32(cd + pos + 20);
        uint32_t uncomp_sz = rd32(cd + pos + 24);
        uint16_t name_len = rd16(cd + pos + 28);
        uint16_t extra_len = rd16(cd + pos + 30);
        uint16_t cmt_len = rd16(cd + pos + 32);
        uint32_t ext_attr = rd32(cd + pos + 38);
        uint32_t lfh_off = rd32(cd + pos + 42);
        if (pos + 46u + (size_t)name_len + (size_t)extra_len + (size_t)cmt_len > cd_size) {
            set_err(err_out, err_cap, "truncated central directory entry");
            ok = false;
            break;
        }

        const char *raw_name = (const char *)(cd + pos + 46);
        uint16_t raw_name_len = name_len;
        pos += 46u + (size_t)name_len + (size_t)extra_len + (size_t)cmt_len;
        processed++;

        // Reject encrypted entries.
        if (gp_flags & 0x0001u) {
            set_err(err_out, err_cap, "encrypted ZIP entry not allowed");
            ok = false;
            break;
        }
        // Reject ZIP64 sentinels and oversized entries.
        if (comp_sz == 0xFFFFFFFFu || uncomp_sz == 0xFFFFFFFFu || lfh_off == 0xFFFFFFFFu ||
            comp_sz > ZIP_MAX_ENTRY_BYTES || uncomp_sz > ZIP_MAX_ENTRY_BYTES) {
            set_err(err_out, err_cap, "ZIP entry exceeds size limit");
            ok = false;
            break;
        }
        // Reject Unix symlink entries and Windows reparse-point entries.
        uint8_t host_os = (uint8_t)(ver_made >> 8);
        if (host_os == 3u) {
            uint32_t mode = (ext_attr >> 16) & 0xF000u;
            if (mode == 0xA000u) {
                set_err(err_out, err_cap, "symlink entry in archive not allowed");
                ok = false;
                break;
            }
        } else if (host_os == 0u || host_os == 10u || host_os == 11u || host_os == 14u) {
            if ((ext_attr & FILE_ATTRIBUTE_REPARSE_POINT) != 0) {
                set_err(err_out, err_cap, "reparse point entry in archive not allowed");
                ok = false;
                break;
            }
        }

        const char *name = raw_name;
        size_t nlen = raw_name_len;
        // Strip leading "./" or ".\" if tar.exe included it.
        while (nlen >= 2 && name[0] == '.' && (name[1] == '/' || name[1] == '\\')) {
            name += 2;
            nlen -= 2;
        }
        if (nlen == 0 || (nlen == 1 && name[0] == '.')) continue;
        if (!HelmWinZipIsSafeRelPath(name, nlen)) {
            set_err(err_out, err_cap, "unsafe path in archive");
            ok = false;
            break;
        }

        bool is_dir = (name[nlen - 1] == '/' || name[nlen - 1] == '\\');
        int wlen = MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, name, (int)nlen, wrel, (int)(ZIP_MAX_PATH_WCHARS - 1));
        if (wlen <= 0) {
            set_err(err_out, err_cap, "invalid UTF-8 entry name");
            ok = false;
            break;
        }
        wrel[wlen] = L'\0';
        for (int i = 0; i < wlen; i++) if (wrel[i] == L'/') wrel[i] = L'\\';

        // Refuse to traverse or overwrite any symlink/junction inside dst_dir.
        if (HelmWinZipHasReparseInTree(long_dst_dir, wrel)) {
            set_err(err_out, err_cap, "refusing to follow symlink or junction in destination");
            ok = false;
            break;
        }

        size_t dlen = wcslen(long_dst_dir);
        bool has_slash = (dlen > 0 && long_dst_dir[dlen - 1] == L'\\');
        int fn = _snwprintf(long_full, ZIP_MAX_PATH_WCHARS, has_slash ? L"%s%s" : L"%s\\%s", long_dst_dir, wrel);
        if (fn <= 0 || (size_t)fn >= ZIP_MAX_PATH_WCHARS) {
            set_err(err_out, err_cap, "extracted path exceeds limit");
            ok = false;
            break;
        }

        if (is_dir) {
            if (!zip_mkdir_p_long(long_full)) {
                set_err(err_out, err_cap, "could not create directory");
                ok = false;
                break;
            }
            continue;
        }

        if (method != 0 && method != 8) {
            set_err(err_out, err_cap, "unsupported ZIP compression method");
            ok = false;
            break;
        }
        if (method == 0 && comp_sz != uncomp_sz) {
            set_err(err_out, err_cap, "inconsistent stored entry sizes");
            ok = false;
            break;
        }
        if (uncomp_sz > ZIP_MAX_TOTAL_BYTES - total_extracted) {
            set_err(err_out, err_cap, "archive exceeds total extraction size limit");
            ok = false;
            break;
        }
        total_extracted += uncomp_sz;

        if ((uint64_t)lfh_off > total_len || 30ULL > total_len - (uint64_t)lfh_off) {
            set_err(err_out, err_cap, "corrupt local header offset");
            ok = false;
            break;
        }
        uint8_t lfh[30];
        if (!read_at(fh, zip_offset + lfh_off, lfh, sizeof(lfh)) || rd32(lfh) != 0x04034B50u) {
            set_err(err_out, err_cap, "corrupt local file header");
            ok = false;
            break;
        }
        uint16_t l_flags = rd16(lfh + 6);
        uint16_t l_method = rd16(lfh + 8);
        uint32_t l_crc = rd32(lfh + 14);
        uint32_t l_comp = rd32(lfh + 18);
        uint32_t l_uncomp = rd32(lfh + 22);
        uint16_t l_name = rd16(lfh + 26);
        uint16_t l_extra = rd16(lfh + 28);
        if (l_method != method || l_name != raw_name_len) {
            set_err(err_out, err_cap, "local header does not match central directory");
            ok = false;
            break;
        }
        if ((l_flags & 0x0008u) == 0 && (l_crc != want_crc || l_comp != comp_sz || l_uncomp != uncomp_sz)) {
            set_err(err_out, err_cap, "local header metadata mismatch");
            ok = false;
            break;
        }

        uint64_t data_off = (uint64_t)lfh_off + 30ULL + (uint64_t)l_name + (uint64_t)l_extra;
        if (data_off > total_len || (uint64_t)comp_sz > total_len - data_off) {
            set_err(err_out, err_cap, "truncated compressed entry");
            ok = false;
            break;
        }

        // Verify local filename matches central directory filename byte-for-byte.
        if (l_name > 0) {
            char *lname_buf = (char *)malloc(l_name);
            if (!lname_buf || !read_at(fh, zip_offset + (uint64_t)lfh_off + 30ULL, (uint8_t *)lname_buf, l_name) ||
                memcmp(lname_buf, raw_name, l_name) != 0) {
                free(lname_buf);
                set_err(err_out, err_cap, "local header filename mismatch");
                ok = false;
                break;
            }
            free(lname_buf);
        }

        uint8_t *comp = (uint8_t *)malloc(comp_sz ? comp_sz : 1);
        uint8_t *uncomp = (method == 0) ? comp : (uint8_t *)malloc(uncomp_sz ? uncomp_sz : 1);
        if (!comp || !uncomp) {
            if (uncomp && uncomp != comp) free(uncomp);
            free(comp);
            set_err(err_out, err_cap, "out of memory");
            ok = false;
            break;
        }
        if (comp_sz > 0 && !read_at(fh, zip_offset + data_off, comp, comp_sz)) {
            if (uncomp != comp) free(uncomp);
            free(comp);
            set_err(err_out, err_cap, "read error reading entry data");
            ok = false;
            break;
        }

        bool dec_ok = true;
        if (method == 8) {
            size_t got_len = 0;
            dec_ok = inflate_buffer(comp, comp_sz, uncomp, uncomp_sz, &got_len) && got_len == uncomp_sz;
        } else {
            dec_ok = (comp_sz == uncomp_sz);
        }
        if (!dec_ok) {
            if (uncomp != comp) free(uncomp);
            free(comp);
            set_err(err_out, err_cap, "deflate decompression failed");
            ok = false;
            break;
        }

        if (calc_crc32(uncomp, uncomp_sz) != want_crc) {
            if (uncomp != comp) free(uncomp);
            free(comp);
            set_err(err_out, err_cap, "CRC-32 mismatch in archive");
            ok = false;
            break;
        }

        bool wr_ok = write_file_replacing(long_full, uncomp, uncomp_sz, replace_running);
        if (uncomp != comp) free(uncomp);
        free(comp);
        if (!wr_ok) {
            set_err(err_out, err_cap, "could not write extracted file");
            ok = false;
            break;
        }

        if (on_entry) {
            char rel_cb[2050];
            size_t copy_n = nlen < sizeof(rel_cb) - 1 ? nlen : sizeof(rel_cb) - 1;
            for (size_t k = 0; k < copy_n; k++) rel_cb[k] = (name[k] == '\\') ? '/' : name[k];
            rel_cb[copy_n] = '\0';
            on_entry(rel_cb, entry_ctx);
        }

        done_files++;
        if (progress) progress(done_files, (int)total_entries, progress_ctx);
    }

    if (ok && processed != total_entries) {
        set_err(err_out, err_cap, "truncated central directory");
        ok = false;
    }

    free(wrel);
    free(long_full);
    free(cd);
    CloseHandle(fh);
    free(long_dst_dir);
    return ok;
}

bool HelmWinZipExtract(
    const wchar_t *zip_path,
    uint64_t zip_offset,
    uint64_t zip_size,
    const wchar_t *dst_dir,
    bool replace_running,
    HelmZipProgressFn progress,
    void *progress_ctx,
    char *err_out,
    size_t err_cap)
{
    return HelmWinZipExtractVerified(
        zip_path, zip_offset, zip_size, NULL, dst_dir, replace_running,
        progress, progress_ctx, NULL, NULL, err_out, err_cap);
}

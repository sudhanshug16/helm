// Pure-C ZIP archive extractor (STORE + RFC 1951 DEFLATE + CRC-32) with full UTF-16 Win32 paths.
// Zero external dependencies; handles Unicode filenames (UTF-8 -> UTF-16), spaces, and rename-while-running.
#include "Zip.h"

#include <stdio.h>
#include <stdlib.h>
#include <string.h>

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
static bool crc32_ready = false;

static void init_crc32(void) {
    if (crc32_ready) return;
    for (uint32_t i = 0; i < 256; i++) {
        uint32_t c = i;
        for (int k = 0; k < 8; k++) c = (c & 1u) ? (0xEDB88320u ^ (c >> 1)) : (c >> 1);
        crc32_table[i] = c;
    }
    crc32_ready = true;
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
            if (dist == 0 || dist > *dst_pos || *dst_pos + copy_len > dst_cap) return false;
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
            if (b.pos + 4 > b.len) return false;
            uint16_t len = rd16(b.src + b.pos);
            uint16_t nlen = rd16(b.src + b.pos + 2);
            b.pos += 4;
            if ((uint16_t)(len ^ 0xFFFFu) != nlen) return false;
            if (b.pos + len > b.len || pos + len > dst_cap) return false;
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

// --- Win32 file helpers -------------------------------------------------------------------------------------------------

static void zip_mkdir_p(const wchar_t *dir) {
    if (!dir || !dir[0]) return;
    wchar_t tmp[4096];
    size_t n = wcslen(dir);
    if (n == 0 || n >= 4096) return;
    for (size_t i = 0; i <= n; i++) tmp[i] = (dir[i] == L'/') ? L'\\' : dir[i];
    size_t start = 0;
    if (n >= 3 && tmp[1] == L':' && tmp[2] == L'\\') start = 3;
    else if (n >= 2 && tmp[0] == L'\\' && tmp[1] == L'\\') {
        start = 2;
        while (start < n && tmp[start] != L'\\') start++;
        if (start < n) start++;
        while (start < n && tmp[start] != L'\\') start++;
        if (start < n) start++;
    } else if (tmp[0] == L'\\') start = 1;

    for (size_t i = start; i < n; i++) {
        if (tmp[i] == L'\\') {
            tmp[i] = L'\0';
            if (tmp[0]) CreateDirectoryW(tmp, NULL);
            tmp[i] = L'\\';
        }
    }
    CreateDirectoryW(tmp, NULL);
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

static bool write_file_replacing(const wchar_t *dst, const uint8_t *data, size_t len, bool replace_running) {
    wchar_t parent[4096];
    wcsncpy(parent, dst, 4095);
    parent[4095] = L'\0';
    wchar_t *sep = wcsrchr(parent, L'\\');
    if (sep && sep > parent) {
        *sep = L'\0';
        zip_mkdir_p(parent);
    }

    wchar_t tmp[4096];
    _snwprintf(tmp, 4096, L"%s.new", dst);
    tmp[4095] = L'\0';

    HANDLE fh = CreateFileW(tmp, GENERIC_WRITE, 0, NULL, CREATE_ALWAYS, FILE_ATTRIBUTE_NORMAL, NULL);
    if (fh == INVALID_HANDLE_VALUE) return false;
    bool ok = write_all_file(fh, data, len);
    CloseHandle(fh);
    if (!ok) {
        DeleteFileW(tmp);
        return false;
    }

    if (MoveFileExW(tmp, dst, MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH)) {
        return true;
    }
    if (!replace_running) {
        DeleteFileW(tmp);
        return false;
    }

    // Target may be a running .exe; rename it aside to .old and move new file into place.
    wchar_t old[4096];
    _snwprintf(old, 4096, L"%s.old", dst);
    old[4095] = L'\0';
    DeleteFileW(old);
    if (!MoveFileExW(dst, old, MOVEFILE_REPLACE_EXISTING)) {
        _snwprintf(old, 4096, L"%s.%lu.old", dst, (unsigned long)GetCurrentProcessId());
        old[4095] = L'\0';
        if (!MoveFileExW(dst, old, MOVEFILE_REPLACE_EXISTING)) {
            DeleteFileW(tmp);
            return false;
        }
    }
    if (MoveFileExW(tmp, dst, MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH)) {
        return true;
    }
    // Roll back on failure.
    MoveFileExW(old, dst, MOVEFILE_REPLACE_EXISTING);
    DeleteFileW(tmp);
    return false;
}

static bool safe_rel_path(const char *name, size_t nlen) {
    if (nlen == 0 || name[0] == '/' || name[0] == '\\') return false;
    for (size_t i = 0; i < nlen; i++) {
        if (name[i] == ':' || name[i] == '\0') return false;
        if (name[i] == '.' && i + 1 < nlen && name[i + 1] == '.') {
            bool left_ok = (i == 0 || name[i - 1] == '/' || name[i - 1] == '\\');
            bool right_ok = (i + 2 == nlen || name[i + 2] == '/' || name[i + 2] == '\\');
            if (left_ok && right_ok) return false;
        }
    }
    return true;
}

// --- Public API ---------------------------------------------------------------------------------------------------------

bool HelmWinZipFindFooter(const wchar_t *file_path, uint64_t *offset_out, uint64_t *size_out) {
    if (!file_path || !offset_out || !size_out) return false;
    HANDLE fh = CreateFileW(file_path, GENERIC_READ, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
                            NULL, OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, NULL);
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
    if (!zip_path || !dst_dir || !dst_dir[0]) {
        set_err(err_out, err_cap, "invalid arguments");
        return false;
    }

    HANDLE fh = CreateFileW(zip_path, GENERIC_READ, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
                            NULL, OPEN_EXISTING, FILE_FLAG_RANDOM_ACCESS, NULL);
    if (fh == INVALID_HANDLE_VALUE) {
        set_err(err_out, err_cap, "could not open archive");
        return false;
    }

    LARGE_INTEGER fsz;
    if (!GetFileSizeEx(fh, &fsz) || fsz.QuadPart < 22) {
        CloseHandle(fh);
        set_err(err_out, err_cap, "archive is empty");
        return false;
    }
    uint64_t total_len = (zip_size > 0) ? zip_size : ((uint64_t)fsz.QuadPart - zip_offset);
    if (total_len < 22 || zip_offset + total_len > (uint64_t)fsz.QuadPart) {
        CloseHandle(fh);
        set_err(err_out, err_cap, "archive bounds invalid");
        return false;
    }

    // Locate End of Central Directory (EOCD) within the last 65557 bytes.
    size_t tail_len = (total_len > 65557ULL) ? 65557u : (size_t)total_len;
    uint8_t *tail = (uint8_t *)malloc(tail_len);
    if (!tail) { CloseHandle(fh); set_err(err_out, err_cap, "out of memory"); return false; }
    if (!read_at(fh, zip_offset + total_len - tail_len, tail, tail_len)) {
        free(tail); CloseHandle(fh); set_err(err_out, err_cap, "read error locating EOCD"); return false;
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
        free(tail); CloseHandle(fh); set_err(err_out, err_cap, "missing ZIP central directory"); return false;
    }

    uint16_t total_entries = rd16(tail + eocd_at + 10);
    uint32_t cd_size = rd32(tail + eocd_at + 12);
    uint32_t cd_off = rd32(tail + eocd_at + 16);
    free(tail);

    if ((uint64_t)cd_off + (uint64_t)cd_size > total_len) {
        CloseHandle(fh);
        set_err(err_out, err_cap, "corrupt central directory bounds");
        return false;
    }

    uint8_t *cd = (uint8_t *)malloc(cd_size ? cd_size : 1);
    if (!cd) { CloseHandle(fh); set_err(err_out, err_cap, "out of memory"); return false; }
    if (cd_size > 0 && !read_at(fh, zip_offset + cd_off, cd, cd_size)) {
        free(cd); CloseHandle(fh); set_err(err_out, err_cap, "read error reading central directory"); return false;
    }

    zip_mkdir_p(dst_dir);

    size_t pos = 0;
    int done_files = 0;
    bool ok = true;

    for (uint16_t e = 0; e < total_entries && pos + 46 <= cd_size; e++) {
        if (rd32(cd + pos) != 0x02014B50u) {
            set_err(err_out, err_cap, "corrupt central directory entry");
            ok = false;
            break;
        }
        uint16_t method = rd16(cd + pos + 10);
        uint32_t want_crc = rd32(cd + pos + 16);
        uint32_t comp_sz = rd32(cd + pos + 20);
        uint32_t uncomp_sz = rd32(cd + pos + 24);
        uint16_t name_len = rd16(cd + pos + 28);
        uint16_t extra_len = rd16(cd + pos + 30);
        uint16_t cmt_len = rd16(cd + pos + 32);
        uint32_t lfh_off = rd32(cd + pos + 42);
        if (pos + 46u + name_len + extra_len + cmt_len > cd_size) {
            set_err(err_out, err_cap, "truncated central directory entry");
            ok = false;
            break;
        }

        const char *name = (const char *)(cd + pos + 46);
        pos += 46u + name_len + extra_len + cmt_len;

        // Strip leading "./" or ".\" if tar.exe included it.
        while (name_len >= 2 && name[0] == '.' && (name[1] == '/' || name[1] == '\\')) {
            name += 2;
            name_len -= 2;
        }
        if (name_len == 0) continue;
        if (name_len == 1 && name[0] == '.') continue;
        if (!safe_rel_path(name, name_len)) {
            set_err(err_out, err_cap, "unsafe path in archive");
            ok = false;
            break;
        }

        bool is_dir = (name[name_len - 1] == '/' || name[name_len - 1] == '\\');

        wchar_t wrel[2048];
        int wlen = MultiByteToWideChar(CP_UTF8, 0, name, name_len, wrel, 2047);
        if (wlen <= 0) {
            set_err(err_out, err_cap, "invalid UTF-8 entry name");
            ok = false;
            break;
        }
        wrel[wlen] = L'\0';
        for (int i = 0; i < wlen; i++) if (wrel[i] == L'/') wrel[i] = L'\\';

        wchar_t full[4096];
        size_t dlen = wcslen(dst_dir);
        bool has_slash = (dlen > 0 && (dst_dir[dlen - 1] == L'\\' || dst_dir[dlen - 1] == L'/'));
        _snwprintf(full, 4096, has_slash ? L"%s%s" : L"%s\\%s", dst_dir, wrel);
        full[4095] = L'\0';

        if (is_dir) {
            zip_mkdir_p(full);
            continue;
        }

        if (method != 0 && method != 8) {
            set_err(err_out, err_cap, "unsupported ZIP compression method");
            ok = false;
            break;
        }
        if ((uint64_t)lfh_off + 30ULL > total_len) {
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
        uint16_t l_name = rd16(lfh + 26);
        uint16_t l_extra = rd16(lfh + 28);
        uint64_t data_off = (uint64_t)lfh_off + 30ULL + l_name + l_extra;
        if (data_off + comp_sz > total_len) {
            set_err(err_out, err_cap, "truncated compressed entry");
            ok = false;
            break;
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

        bool wr_ok = write_file_replacing(full, uncomp, uncomp_sz, replace_running);
        if (uncomp != comp) free(uncomp);
        free(comp);
        if (!wr_ok) {
            set_err(err_out, err_cap, "could not write extracted file");
            ok = false;
            break;
        }

        done_files++;
        if (progress) progress(done_files, (int)total_entries, progress_ctx);
    }

    free(cd);
    CloseHandle(fh);
    return ok;
}

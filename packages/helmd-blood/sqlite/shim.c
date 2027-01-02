#include "sqlite3.h"
#include <stdint.h>
#include <stddef.h>
#include <stdlib.h>
#include <string.h>
#include <stdio.h>
#include <math.h>

#define HDB_STMT_CACHE_SIZE 32

typedef struct {
    char *sql;
    size_t sql_len;
    sqlite3_stmt *stmt;
} HdbStmtSlot;

typedef struct {
    sqlite3 *db;
    sqlite3_stmt *stmt_setting;
    sqlite3_stmt *stmt_local_meta;
    sqlite3_stmt *stmt_device;
    HdbStmtSlot cache[HDB_STMT_CACHE_SIZE];
    int cache_next;
} HdbHandle;

typedef struct {
    char *data;
    size_t len;
    size_t cap;
} HdbBuf;

static int hdb_buf_reserve(HdbBuf *b, size_t extra) {
    if (b->len + extra + 1 <= b->cap) return 1;
    size_t ncap = b->cap ? b->cap * 2 : 4096;
    while (ncap < b->len + extra + 1) ncap *= 2;
    char *nd = (char *)realloc(b->data, ncap);
    if (!nd) return 0;
    b->data = nd;
    b->cap = ncap;
    return 1;
}

static int hdb_buf_append(HdbBuf *b, const char *s, size_t n) {
    if (!hdb_buf_reserve(b, n)) return 0;
    if (n > 0) memcpy(b->data + b->len, s, n);
    b->len += n;
    b->data[b->len] = '\0';
    return 1;
}

static int hdb_buf_putc(HdbBuf *b, char c) {
    if (!hdb_buf_reserve(b, 1)) return 0;
    b->data[b->len++] = c;
    b->data[b->len] = '\0';
    return 1;
}

static int hdb_buf_append_json_str(HdbBuf *b, const unsigned char *s, size_t n) {
    if (!hdb_buf_putc(b, '"')) return 0;
    size_t i = 0;
    while (i < n) {
        size_t start = i;
        while (i < n) {
            unsigned char c = s[i];
            if (c < 0x20 || c == '"' || c == '\\') break;
            i++;
        }
        if (i > start) {
            if (!hdb_buf_append(b, (const char *)(s + start), i - start)) return 0;
        }
        if (i < n) {
            unsigned char c = s[i++];
            char esc[8];
            size_t elen = 2;
            switch (c) {
                case '"':  esc[0] = '\\'; esc[1] = '"'; break;
                case '\\': esc[0] = '\\'; esc[1] = '\\'; break;
                case '\b': esc[0] = '\\'; esc[1] = 'b'; break;
                case '\f': esc[0] = '\\'; esc[1] = 'f'; break;
                case '\n': esc[0] = '\\'; esc[1] = 'n'; break;
                case '\r': esc[0] = '\\'; esc[1] = 'r'; break;
                case '\t': esc[0] = '\\'; esc[1] = 't'; break;
                default:
                    snprintf(esc, sizeof(esc), "\\u%04x", (unsigned)c);
                    elen = 6;
                    break;
            }
            if (!hdb_buf_append(b, esc, elen)) return 0;
        }
    }
    return hdb_buf_putc(b, '"');
}

static int hdb_buf_append_hex_str(HdbBuf *b, const unsigned char *s, size_t n) {
    static const char hex[] = "0123456789abcdef";
    if (!hdb_buf_reserve(b, n * 2 + 2)) return 0;
    b->data[b->len++] = '"';
    for (size_t i = 0; i < n; i++) {
        b->data[b->len++] = hex[s[i] >> 4];
        b->data[b->len++] = hex[s[i] & 0x0f];
    }
    b->data[b->len++] = '"';
    b->data[b->len] = '\0';
    return 1;
}

uint64_t hdb_open(const char *path, int32_t readonly) {
    sqlite3 *db = NULL;
    int flags = readonly ? SQLITE_OPEN_READONLY : (SQLITE_OPEN_READWRITE | SQLITE_OPEN_CREATE);
    if (sqlite3_open_v2(path, &db, flags, NULL) != SQLITE_OK) {
        if (db) sqlite3_close(db);
        return 0;
    }
    sqlite3_busy_timeout(db, 5000);
    HdbHandle *h = (HdbHandle *)calloc(1, sizeof(HdbHandle));
    if (!h) {
        sqlite3_close(db);
        return 0;
    }
    h->db = db;
    return (uint64_t)(uintptr_t)h;
}

int32_t hdb_close(uint64_t handle) {
    if (!handle) return 0;
    HdbHandle *h = (HdbHandle *)(uintptr_t)handle;
    if (h->stmt_setting) sqlite3_finalize(h->stmt_setting);
    if (h->stmt_local_meta) sqlite3_finalize(h->stmt_local_meta);
    if (h->stmt_device) sqlite3_finalize(h->stmt_device);
    for (int i = 0; i < HDB_STMT_CACHE_SIZE; i++) {
        if (h->cache[i].stmt) sqlite3_finalize(h->cache[i].stmt);
        if (h->cache[i].sql) free(h->cache[i].sql);
    }
    int rc = h->db ? sqlite3_close(h->db) : 0;
    free(h);
    return rc;
}

int32_t hdb_exec(uint64_t handle, const char *sql) {
    if (!handle) return -1;
    HdbHandle *h = (HdbHandle *)(uintptr_t)handle;
    char *err = NULL;
    int rc = sqlite3_exec(h->db, sql, NULL, NULL, &err);
    if (err) sqlite3_free(err);
    return rc;
}

static int64_t run_cached_text1(
    sqlite3 *db,
    sqlite3_stmt **slot,
    const char *sql,
    const char *p1,
    uint8_t *out_buf,
    size_t out_cap
) {
    if (!*slot) {
        int rc = sqlite3_prepare_v2(db, sql, -1, slot, NULL);
        if (rc != SQLITE_OK) return -rc;
    }
    sqlite3_stmt *stmt = *slot;
    sqlite3_reset(stmt);
    sqlite3_clear_bindings(stmt);
    if (p1 != NULL) {
        sqlite3_bind_text(stmt, 1, p1, -1, SQLITE_STATIC);
    }
    int rc = sqlite3_step(stmt);
    int64_t res = -2;
    if (rc == SQLITE_ROW) {
        if (sqlite3_column_type(stmt, 0) == SQLITE_NULL) {
            res = -4;
        } else {
            const unsigned char *txt = sqlite3_column_text(stmt, 0);
            size_t len = (size_t)sqlite3_column_bytes(stmt, 0);
            size_t copy = len < out_cap ? len : out_cap;
            if (copy > 0 && txt != NULL) memcpy(out_buf, txt, copy);
            res = (int64_t)copy;
        }
    } else if (rc == SQLITE_DONE) {
        res = -3;
    }
    sqlite3_reset(stmt);
    return res;
}

int64_t hdb_get_setting(uint64_t handle, const char *key, uint8_t *out_buf, size_t out_cap) {
    if (!handle || !key) return -1;
    HdbHandle *h = (HdbHandle *)(uintptr_t)handle;
    return run_cached_text1(
        h->db,
        &h->stmt_setting,
        "SELECT value_json FROM settings WHERE key = ?1",
        key,
        out_buf,
        out_cap
    );
}

int64_t hdb_get_local_meta(uint64_t handle, const char *key, uint8_t *out_buf, size_t out_cap) {
    if (!handle || !key) return -1;
    HdbHandle *h = (HdbHandle *)(uintptr_t)handle;
    return run_cached_text1(
        h->db,
        &h->stmt_local_meta,
        "SELECT value FROM local_meta WHERE key = ?1",
        key,
        out_buf,
        out_cap
    );
}

int64_t hdb_query_text1(
    uint64_t handle,
    const char *sql,
    const char *p1,
    uint8_t *out_buf,
    size_t out_cap
) {
    if (!handle) return -1;
    HdbHandle *h = (HdbHandle *)(uintptr_t)handle;
    sqlite3_stmt *stmt = NULL;
    int rc = sqlite3_prepare_v2(h->db, sql, -1, &stmt, NULL);
    if (rc != SQLITE_OK) return -rc;
    if (p1 != NULL) {
        sqlite3_bind_text(stmt, 1, p1, -1, SQLITE_STATIC);
    }
    rc = sqlite3_step(stmt);
    int64_t res = -2;
    if (rc == SQLITE_ROW) {
        if (sqlite3_column_type(stmt, 0) == SQLITE_NULL) {
            res = -4;
        } else {
            const unsigned char *txt = sqlite3_column_text(stmt, 0);
            size_t len = (size_t)sqlite3_column_bytes(stmt, 0);
            size_t copy = len < out_cap ? len : out_cap;
            if (copy > 0 && txt != NULL) memcpy(out_buf, txt, copy);
            res = (int64_t)copy;
        }
    } else if (rc == SQLITE_DONE) {
        res = -3;
    }
    sqlite3_finalize(stmt);
    return res;
}

int64_t hdb_lookup_device(
    uint64_t handle,
    const char *token_hash,
    uint8_t *out_buf,
    size_t out_cap
) {
    if (!handle || !token_hash) return -1;
    HdbHandle *h = (HdbHandle *)(uintptr_t)handle;
    if (!h->stmt_device) {
        const char *sql = "SELECT id, kind, COALESCE(revoked_at, '') FROM paired_devices WHERE token_hash = ?1 LIMIT 1";
        int rc = sqlite3_prepare_v2(h->db, sql, -1, &h->stmt_device, NULL);
        if (rc != SQLITE_OK) return -rc;
    }
    sqlite3_stmt *stmt = h->stmt_device;
    sqlite3_reset(stmt);
    sqlite3_clear_bindings(stmt);
    sqlite3_bind_text(stmt, 1, token_hash, -1, SQLITE_STATIC);
    int rc = sqlite3_step(stmt);
    int64_t res = -3;
    if (rc == SQLITE_ROW) {
        const char *id = (const char *)sqlite3_column_text(stmt, 0);
        const char *kind = (const char *)sqlite3_column_text(stmt, 1);
        const char *rev = (const char *)sqlite3_column_text(stmt, 2);
        if (!id) id = "";
        if (!kind) kind = "";
        if (!rev) rev = "";
        size_t l1 = strlen(id), l2 = strlen(kind), l3 = strlen(rev);
        size_t total = l1 + 1 + l2 + 1 + l3;
        if (total <= out_cap) {
            memcpy(out_buf, id, l1);
            out_buf[l1] = '\n';
            memcpy(out_buf + l1 + 1, kind, l2);
            out_buf[l1 + 1 + l2] = '\n';
            memcpy(out_buf + l1 + 1 + l2 + 1, rev, l3);
            res = (int64_t)total;
        } else {
            res = -5;
        }
    }
    sqlite3_reset(stmt);
    return res;
}

static sqlite3_stmt *get_or_prepare_stmt(HdbHandle *h, const char *sql, int *is_cached) {
    size_t slen = strlen(sql);
    if (slen <= 2048) {
        for (int i = 0; i < HDB_STMT_CACHE_SIZE; i++) {
            if (h->cache[i].stmt && h->cache[i].sql_len == slen && memcmp(h->cache[i].sql, sql, slen) == 0) {
                sqlite3_reset(h->cache[i].stmt);
                sqlite3_clear_bindings(h->cache[i].stmt);
                *is_cached = 1;
                return h->cache[i].stmt;
            }
        }
    }
    sqlite3_stmt *stmt = NULL;
    if (sqlite3_prepare_v2(h->db, sql, (int)slen, &stmt, NULL) != SQLITE_OK) {
        if (stmt) sqlite3_finalize(stmt);
        return NULL;
    }
    if (slen <= 2048) {
        char *copy = (char *)malloc(slen + 1);
        if (copy) {
            memcpy(copy, sql, slen + 1);
            int slot = h->cache_next;
            h->cache_next = (h->cache_next + 1) % HDB_STMT_CACHE_SIZE;
            if (h->cache[slot].stmt) sqlite3_finalize(h->cache[slot].stmt);
            if (h->cache[slot].sql) free(h->cache[slot].sql);
            h->cache[slot].sql = copy;
            h->cache[slot].sql_len = slen;
            h->cache[slot].stmt = stmt;
            *is_cached = 1;
            return stmt;
        }
    }
    *is_cached = 0;
    return stmt;
}

static const char *skip_ws(const char *p) {
    while (*p == ' ' || *p == '\t' || *p == '\r' || *p == '\n') p++;
    return p;
}

static int hex_val(char c) {
    if (c >= '0' && c <= '9') return c - '0';
    if (c >= 'a' && c <= 'f') return c - 'a' + 10;
    if (c >= 'A' && c <= 'F') return c - 'A' + 10;
    return -1;
}

static int append_utf8(HdbBuf *b, uint32_t cp) {
    char tmp[4];
    size_t n = 0;
    if (cp <= 0x7F) {
        tmp[0] = (char)cp; n = 1;
    } else if (cp <= 0x7FF) {
        tmp[0] = (char)(0xC0 | (cp >> 6));
        tmp[1] = (char)(0x80 | (cp & 0x3F)); n = 2;
    } else if (cp <= 0xFFFF) {
        tmp[0] = (char)(0xE0 | (cp >> 12));
        tmp[1] = (char)(0x80 | ((cp >> 6) & 0x3F));
        tmp[2] = (char)(0x80 | (cp & 0x3F)); n = 3;
    } else {
        tmp[0] = (char)(0xF0 | (cp >> 18));
        tmp[1] = (char)(0x80 | ((cp >> 12) & 0x3F));
        tmp[2] = (char)(0x80 | ((cp >> 6) & 0x3F));
        tmp[3] = (char)(0x80 | (cp & 0x3F)); n = 4;
    }
    return hdb_buf_append(b, tmp, n);
}

/* Bind SQLite parameters ?1..?N from a JSON array string (e.g. '["abc", 42, null]'). */
static int bind_params_json(sqlite3_stmt *stmt, const char *p) {
    if (!p || !*p) return 1;
    p = skip_ws(p);
    if (*p != '[') return 0;
    p = skip_ws(p + 1);
    if (*p == ']') return 1;
    int idx = 1;
    while (*p) {
        p = skip_ws(p);
        if (*p == '"') {
            p++;
            HdbBuf sb = {0, 0, 0};
            while (*p && *p != '"') {
                if (*p == '\\') {
                    p++;
                    char c = *p;
                    if (!c) { free(sb.data); return 0; }
                    p++;
                    switch (c) {
                        case '"':  hdb_buf_putc(&sb, '"'); break;
                        case '\\': hdb_buf_putc(&sb, '\\'); break;
                        case '/':  hdb_buf_putc(&sb, '/'); break;
                        case 'b':  hdb_buf_putc(&sb, '\b'); break;
                        case 'f':  hdb_buf_putc(&sb, '\f'); break;
                        case 'n':  hdb_buf_putc(&sb, '\n'); break;
                        case 'r':  hdb_buf_putc(&sb, '\r'); break;
                        case 't':  hdb_buf_putc(&sb, '\t'); break;
                        case 'u': {
                            int d0 = hex_val(p[0]), d1 = hex_val(p[1]), d2 = hex_val(p[2]), d3 = hex_val(p[3]);
                            if (d0 < 0 || d1 < 0 || d2 < 0 || d3 < 0) { free(sb.data); return 0; }
                            uint32_t cp = (uint32_t)((d0 << 12) | (d1 << 8) | (d2 << 4) | d3);
                            p += 4;
                            if (cp >= 0xD800 && cp <= 0xDBFF && p[0] == '\\' && p[1] == 'u') {
                                int e0 = hex_val(p[2]), e1 = hex_val(p[3]), e2 = hex_val(p[4]), e3 = hex_val(p[5]);
                                if (e0 >= 0 && e1 >= 0 && e2 >= 0 && e3 >= 0) {
                                    uint32_t lo = (uint32_t)((e0 << 12) | (e1 << 8) | (e2 << 4) | e3);
                                    if (lo >= 0xDC00 && lo <= 0xDFFF) {
                                        cp = 0x10000 + (((cp - 0xD800) << 10) | (lo - 0xDC00));
                                        p += 6;
                                    }
                                }
                            }
                            append_utf8(&sb, cp);
                            break;
                        }
                        default:
                            hdb_buf_putc(&sb, c);
                            break;
                    }
                } else {
                    const char *start = p;
                    while (*p && *p != '"' && *p != '\\') p++;
                    hdb_buf_append(&sb, start, (size_t)(p - start));
                }
            }
            if (*p != '"') { free(sb.data); return 0; }
            p++;
            sqlite3_bind_text(stmt, idx, sb.data ? sb.data : "", (int)sb.len, SQLITE_TRANSIENT);
            free(sb.data);
        } else if (strncmp(p, "null", 4) == 0) {
            sqlite3_bind_null(stmt, idx);
            p += 4;
        } else if (strncmp(p, "true", 4) == 0) {
            sqlite3_bind_int64(stmt, idx, 1);
            p += 4;
        } else if (strncmp(p, "false", 5) == 0) {
            sqlite3_bind_int64(stmt, idx, 0);
            p += 5;
        } else {
            const char *start = p;
            int is_float = 0;
            if (*p == '-') p++;
            while (*p >= '0' && *p <= '9') p++;
            if (*p == '.' || *p == 'e' || *p == 'E') {
                is_float = 1;
                while (*p == '.' || *p == 'e' || *p == 'E' || *p == '+' || *p == '-' || (*p >= '0' && *p <= '9')) p++;
            }
            if (p == start) return 0;
            if (is_float) {
                sqlite3_bind_double(stmt, idx, strtod(start, NULL));
            } else {
                sqlite3_bind_int64(stmt, idx, strtoll(start, NULL, 10));
            }
        }
        idx++;
        p = skip_ws(p);
        if (*p == ',') {
            p++;
            continue;
        }
        if (*p == ']') return 1;
        return 0;
    }
    return 0;
}

/* Execute a parameterized read query and return an HdbBuf containing JSON array of row arrays [[...], ...]. */
uint64_t hdb_query_rows_json(uint64_t handle, const char *sql, const char *params_json) {
    if (!handle || !sql) return 0;
    HdbHandle *h = (HdbHandle *)(uintptr_t)handle;
    int is_cached = 0;
    sqlite3_stmt *stmt = get_or_prepare_stmt(h, sql, &is_cached);
    if (!stmt) return 0;
    if (!bind_params_json(stmt, params_json)) {
        if (is_cached) sqlite3_reset(stmt);
        else sqlite3_finalize(stmt);
        return 0;
    }
    HdbBuf *out = (HdbBuf *)calloc(1, sizeof(HdbBuf));
    if (!out) {
        if (is_cached) sqlite3_reset(stmt);
        else sqlite3_finalize(stmt);
        return 0;
    }
    if (!hdb_buf_putc(out, '[')) goto fail;
    int ncols = sqlite3_column_count(stmt);
    int row_idx = 0;
    int rc;
    while ((rc = sqlite3_step(stmt)) == SQLITE_ROW) {
        if (row_idx > 0 && !hdb_buf_putc(out, ',')) goto fail;
        if (!hdb_buf_putc(out, '[')) goto fail;
        for (int c = 0; c < ncols; c++) {
            if (c > 0 && !hdb_buf_putc(out, ',')) goto fail;
            int t = sqlite3_column_type(stmt, c);
            switch (t) {
                case SQLITE_NULL:
                    if (!hdb_buf_append(out, "null", 4)) goto fail;
                    break;
                case SQLITE_INTEGER: {
                    char num[32];
                    int n = snprintf(num, sizeof(num), "%lld", (long long)sqlite3_column_int64(stmt, c));
                    if (!hdb_buf_append(out, num, (size_t)n)) goto fail;
                    break;
                }
                case SQLITE_FLOAT: {
                    double v = sqlite3_column_double(stmt, c);
                    char num[64];
                    int n = isfinite(v) ? snprintf(num, sizeof(num), "%.17g", v) : snprintf(num, sizeof(num), "0");
                    if (!hdb_buf_append(out, num, (size_t)n)) goto fail;
                    break;
                }
                case SQLITE_TEXT: {
                    const unsigned char *txt = sqlite3_column_text(stmt, c);
                    size_t len = (size_t)sqlite3_column_bytes(stmt, c);
                    if (!hdb_buf_append_json_str(out, txt ? txt : (const unsigned char *)"", len)) goto fail;
                    break;
                }
                case SQLITE_BLOB: {
                    const unsigned char *blob = (const unsigned char *)sqlite3_column_blob(stmt, c);
                    size_t len = (size_t)sqlite3_column_bytes(stmt, c);
                    if (!hdb_buf_append_hex_str(out, blob ? blob : (const unsigned char *)"", len)) goto fail;
                    break;
                }
                default:
                    if (!hdb_buf_append(out, "null", 4)) goto fail;
                    break;
            }
        }
        if (!hdb_buf_putc(out, ']')) goto fail;
        row_idx++;
    }
    if (rc != SQLITE_DONE) goto fail;
    if (!hdb_buf_putc(out, ']')) goto fail;
    if (is_cached) sqlite3_reset(stmt);
    else sqlite3_finalize(stmt);
    return (uint64_t)(uintptr_t)out;

fail:
    if (is_cached) sqlite3_reset(stmt);
    else sqlite3_finalize(stmt);
    free(out->data);
    free(out);
    return 0;
}

int64_t hdb_buf_len(uint64_t buf_handle) {
    if (!buf_handle) return -1;
    HdbBuf *b = (HdbBuf *)(uintptr_t)buf_handle;
    return (int64_t)b->len;
}

static int hdb_buf_append_u32_le(HdbBuf *b, uint32_t v) {
    char tmp[4];
    tmp[0] = (char)(v & 0xFFu);
    tmp[1] = (char)((v >> 8) & 0xFFu);
    tmp[2] = (char)((v >> 16) & 0xFFu);
    tmp[3] = (char)((v >> 24) & 0xFFu);
    return hdb_buf_append(b, tmp, 4);
}

static int hdb_buf_append_u64_le(HdbBuf *b, uint64_t v) {
    char tmp[8];
    for (int i = 0; i < 8; i++) tmp[i] = (char)((v >> (i * 8)) & 0xFFu);
    return hdb_buf_append(b, tmp, 8);
}

/*
 * Execute a parameterized read query and return an HdbBuf in compact little-endian
 * binary row framing (zero JSON escaping, zero hex encoding for BLOBs):
 *   Header: [u32_le nrows][u32_le ncols]
 *   Cell:   [u8 tag]
 *     tag 0 = NULL
 *     tag 1 = INTEGER (i64_le, 8 bytes)
 *     tag 2 = FLOAT   (f64_le IEEE-754 bits, 8 bytes)
 *     tag 3 = TEXT    (u32_le byte_len + raw UTF-8 bytes)
 *     tag 4 = BLOB    (u32_le byte_len + raw bytes)
 */
uint64_t hdb_query_rows_bin(uint64_t handle, const char *sql, const char *params_json) {
    if (!handle || !sql) return 0;
    HdbHandle *h = (HdbHandle *)(uintptr_t)handle;
    int is_cached = 0;
    sqlite3_stmt *stmt = get_or_prepare_stmt(h, sql, &is_cached);
    if (!stmt) return 0;
    if (!bind_params_json(stmt, params_json)) {
        if (is_cached) sqlite3_reset(stmt);
        else sqlite3_finalize(stmt);
        return 0;
    }
    HdbBuf *out = (HdbBuf *)calloc(1, sizeof(HdbBuf));
    if (!out) {
        if (is_cached) sqlite3_reset(stmt);
        else sqlite3_finalize(stmt);
        return 0;
    }
    uint32_t ncols = (uint32_t)sqlite3_column_count(stmt);
    if (!hdb_buf_append_u32_le(out, 0) || !hdb_buf_append_u32_le(out, ncols)) goto fail;

    uint32_t nrows = 0;
    int rc;
    while ((rc = sqlite3_step(stmt)) == SQLITE_ROW) {
        for (int c = 0; c < (int)ncols; c++) {
            int t = sqlite3_column_type(stmt, c);
            switch (t) {
                case SQLITE_NULL:
                    if (!hdb_buf_putc(out, 0)) goto fail;
                    break;
                case SQLITE_INTEGER: {
                    int64_t iv = sqlite3_column_int64(stmt, c);
                    if (!hdb_buf_putc(out, 1) || !hdb_buf_append_u64_le(out, (uint64_t)iv)) goto fail;
                    break;
                }
                case SQLITE_FLOAT: {
                    double dv = sqlite3_column_double(stmt, c);
                    uint64_t bits = 0;
                    memcpy(&bits, &dv, sizeof(bits));
                    if (!hdb_buf_putc(out, 2) || !hdb_buf_append_u64_le(out, bits)) goto fail;
                    break;
                }
                case SQLITE_TEXT: {
                    const char *txt = (const char *)sqlite3_column_text(stmt, c);
                    uint32_t len = (uint32_t)sqlite3_column_bytes(stmt, c);
                    if (!hdb_buf_putc(out, 3) || !hdb_buf_append_u32_le(out, len)) goto fail;
                    if (len > 0 && txt && !hdb_buf_append(out, txt, len)) goto fail;
                    break;
                }
                case SQLITE_BLOB: {
                    const char *blob = (const char *)sqlite3_column_blob(stmt, c);
                    uint32_t len = (uint32_t)sqlite3_column_bytes(stmt, c);
                    if (!hdb_buf_putc(out, 4) || !hdb_buf_append_u32_le(out, len)) goto fail;
                    if (len > 0 && blob && !hdb_buf_append(out, blob, len)) goto fail;
                    break;
                }
                default:
                    if (!hdb_buf_putc(out, 0)) goto fail;
                    break;
            }
        }
        nrows++;
    }
    if (rc != SQLITE_DONE) goto fail;
    /* Patch nrows into first 4 bytes */
    out->data[0] = (char)(nrows & 0xFFu);
    out->data[1] = (char)((nrows >> 8) & 0xFFu);
    out->data[2] = (char)((nrows >> 16) & 0xFFu);
    out->data[3] = (char)((nrows >> 24) & 0xFFu);

    if (is_cached) sqlite3_reset(stmt);
    else sqlite3_finalize(stmt);
    return (uint64_t)(uintptr_t)out;

fail:
    if (is_cached) sqlite3_reset(stmt);
    else sqlite3_finalize(stmt);
    free(out->data);
    free(out);
    return 0;
}

int64_t hdb_buf_read(uint64_t buf_handle, uint64_t offset, uint8_t *out_buf, size_t out_cap) {
    if (!buf_handle) return -1;
    HdbBuf *b = (HdbBuf *)(uintptr_t)buf_handle;
    if (offset >= b->len) return 0;
    size_t avail = b->len - (size_t)offset;
    size_t copy = avail < out_cap ? avail : out_cap;
    if (copy > 0) memcpy(out_buf, b->data + offset, copy);
    return (int64_t)copy;
}

void hdb_buf_free(uint64_t buf_handle) {
    if (!buf_handle) return;
    HdbBuf *b = (HdbBuf *)(uintptr_t)buf_handle;
    free(b->data);
    free(b);
}

int64_t hdb_sqlite_version(uint8_t *out_buf, size_t out_cap) {
    const char *v = sqlite3_libversion();
    size_t len = strlen(v);
    size_t copy = len < out_cap ? len : out_cap;
    if (copy > 0) memcpy(out_buf, v, copy);
    return (int64_t)copy;
}

/* ============================================================================
 * OS parent-death watchdog: ensures `--worker` exits immediately when the
 * supervisor is killed (even via SIGKILL).
 *   - macOS: detached pthread blocked on kqueue(EVFILT_PROC, NOTE_EXIT)
 *   - Linux: prctl(PR_SET_PDEATHSIG, SIGKILL)
 *   - Windows: detached thread blocked on WaitForSingleObject(parent_handle)
 * ============================================================================ */
#if defined(_WIN32)
#include <process.h>
#include <windows.h>

static DWORD WINAPI hdb_win_pdeath_thread(LPVOID arg) {
    HANDLE h = (HANDLE)arg;
    if (h) {
        WaitForSingleObject(h, INFINITE);
        CloseHandle(h);
    }
    _exit(0);
    return 0;
}
#else
#include <unistd.h>
#endif
#if defined(__APPLE__)
#include <pthread.h>
#include <sys/event.h>
#include <sys/time.h>

static void *hdb_kqueue_pdeath_thread(void *arg) {
    pid_t ppid = (pid_t)(intptr_t)arg;
    if (ppid <= 1 || getppid() != ppid) {
        _exit(0);
    }
    int kq = kqueue();
    if (kq < 0) return NULL;
    struct kevent kev;
    EV_SET(&kev, (uintptr_t)ppid, EVFILT_PROC, EV_ADD | EV_ENABLE | EV_ONESHOT, NOTE_EXIT, 0, NULL);
    struct kevent out;
    if (kevent(kq, &kev, 1, NULL, 0, NULL) < 0) {
        /* ESRCH means parent already exited between getppid() and kevent() */
        close(kq);
        _exit(0);
    }
    if (getppid() != ppid) {
        close(kq);
        _exit(0);
    }
    for (;;) {
        int n = kevent(kq, NULL, 0, &out, 1, NULL);
        if (n > 0) {
            close(kq);
            _exit(0);
        }
        if (getppid() != ppid) {
            close(kq);
            _exit(0);
        }
    }
    return NULL;
}
#elif defined(__linux__)
#include <sys/prctl.h>
#include <signal.h>
#endif

int32_t hdb_exec_params(uint64_t handle, const char *sql, const char *params_json) {
    if (!handle || !sql) return -1;
    HdbHandle *h = (HdbHandle *)(uintptr_t)handle;
    int is_cached = 0;
    sqlite3_stmt *stmt = get_or_prepare_stmt(h, sql, &is_cached);
    if (!stmt) return sqlite3_errcode(h->db);
    if (!bind_params_json(stmt, params_json)) {
        if (is_cached) sqlite3_reset(stmt);
        else sqlite3_finalize(stmt);
        return SQLITE_MISUSE;
    }
    int rc = sqlite3_step(stmt);
    if (is_cached) sqlite3_reset(stmt);
    else sqlite3_finalize(stmt);
    return (rc == SQLITE_DONE || rc == SQLITE_ROW) ? 0 : rc;
}

int32_t hdb_getpid(void) {
#if defined(_WIN32)
    return (int32_t)_getpid();
#else
    return (int32_t)getpid();
#endif
}

int32_t hdb_watch_parent_death(int32_t expected_ppid) {
    if (expected_ppid <= 1) return 0;
#if defined(_WIN32)
    HANDLE ph = OpenProcess(SYNCHRONIZE, FALSE, (DWORD)expected_ppid);
    if (!ph) {
        _exit(0);
    }
    HANDLE th = CreateThread(NULL, 0, hdb_win_pdeath_thread, (LPVOID)ph, 0, NULL);
    if (!th) {
        CloseHandle(ph);
        return 0;
    }
    CloseHandle(th);
    return 1;
#elif defined(__APPLE__)
    pthread_t thr;
    pthread_attr_t attr;
    pthread_attr_init(&attr);
    pthread_attr_setdetachstate(&attr, PTHREAD_CREATE_DETACHED);
    int rc = pthread_create(&thr, &attr, hdb_kqueue_pdeath_thread, (void *)(intptr_t)expected_ppid);
    pthread_attr_destroy(&attr);
    return rc == 0 ? 1 : 0;
#elif defined(__linux__)
    if (prctl(PR_SET_PDEATHSIG, SIGKILL) != 0) return 0;
    if ((int32_t)getppid() != expected_ppid) {
        _exit(0);
    }
    return 1;
#else
    (void)expected_ppid;
    return 0;
#endif
}

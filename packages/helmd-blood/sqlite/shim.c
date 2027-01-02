#include "sqlite3.h"
#include <stdint.h>
#include <stddef.h>
#include <string.h>

uint64_t hdb_open(const char *path, int32_t readonly) {
    sqlite3 *db = NULL;
    int flags = readonly ? SQLITE_OPEN_READONLY : (SQLITE_OPEN_READWRITE | SQLITE_OPEN_CREATE);
    if (sqlite3_open_v2(path, &db, flags, NULL) != SQLITE_OK) {
        if (db) sqlite3_close(db);
        return 0;
    }
    sqlite3_busy_timeout(db, 5000);
    return (uint64_t)(uintptr_t)db;
}

int32_t hdb_close(uint64_t handle) {
    if (!handle) return 0;
    return sqlite3_close((sqlite3 *)(uintptr_t)handle);
}

int32_t hdb_exec(uint64_t handle, const char *sql) {
    if (!handle) return -1;
    char *err = NULL;
    int rc = sqlite3_exec((sqlite3 *)(uintptr_t)handle, sql, NULL, NULL, &err);
    if (err) sqlite3_free(err);
    return rc;
}

/* Query single text column from SQL with 0 or 1 bound text parameter (pass NULL p1 when unused).
   Returns >=0 byte length copied, -1 on error, -3 on SQLITE_DONE (no row), -4 on NULL column. */
int64_t hdb_query_text1(
    uint64_t handle,
    const char *sql,
    const char *p1,
    uint8_t *out_buf,
    size_t out_cap
) {
    if (!handle) return -1;
    sqlite3_stmt *stmt = NULL;
    int rc = sqlite3_prepare_v2((sqlite3 *)(uintptr_t)handle, sql, -1, &stmt, NULL);
    if (rc != SQLITE_OK) return -rc;
    if (p1 != NULL) {
        sqlite3_bind_text(stmt, 1, p1, -1, SQLITE_TRANSIENT);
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

/* Query 3 columns from paired_devices by token_hash: writes "id\nkind\nrevoked" into out_buf. */
int64_t hdb_lookup_device(
    uint64_t handle,
    const char *token_hash,
    uint8_t *out_buf,
    size_t out_cap
) {
    if (!handle || !token_hash) return -1;
    sqlite3_stmt *stmt = NULL;
    const char *sql = "SELECT id, kind, COALESCE(revoked_at, '') FROM paired_devices WHERE token_hash = ?1 LIMIT 1";
    int rc = sqlite3_prepare_v2((sqlite3 *)(uintptr_t)handle, sql, -1, &stmt, NULL);
    if (rc != SQLITE_OK) return -rc;
    sqlite3_bind_text(stmt, 1, token_hash, -1, SQLITE_TRANSIENT);
    rc = sqlite3_step(stmt);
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
    sqlite3_finalize(stmt);
    return res;
}

int64_t hdb_sqlite_version(uint8_t *out_buf, size_t out_cap) {
    const char *v = sqlite3_libversion();
    size_t len = strlen(v);
    size_t copy = len < out_cap ? len : out_cap;
    if (copy > 0) memcpy(out_buf, v, copy);
    return (int64_t)copy;
}

#include <sqlite3.h>
#include <stdint.h>
#include <stddef.h>
#include <string.h>

typedef struct {
    sqlite3 *db;
} HSqlDb;

uint64_t hsql_open(const char *path) {
    sqlite3 *db = NULL;
    if (sqlite3_open_v2(path, &db, SQLITE_OPEN_READWRITE, NULL) != SQLITE_OK) {
        if (db) sqlite3_close(db);
        return 0;
    }
    sqlite3_busy_timeout(db, 5000);
    return (uint64_t)(uintptr_t)db;
}

int32_t hsql_close(uint64_t handle) {
    if (!handle) return 0;
    return sqlite3_close((sqlite3 *)(uintptr_t)handle);
}

int32_t hsql_exec(uint64_t handle, const char *sql) {
    if (!handle) return -1;
    char *err = NULL;
    int rc = sqlite3_exec((sqlite3 *)(uintptr_t)handle, sql, NULL, NULL, &err);
    if (err) sqlite3_free(err);
    return rc;
}

int64_t hsql_query_scalar_text(uint64_t handle, const char *sql, uint8_t *out_buf, size_t out_cap) {
    if (!handle) return -1;
    sqlite3_stmt *stmt = NULL;
    int rc = sqlite3_prepare_v2((sqlite3 *)(uintptr_t)handle, sql, -1, &stmt, NULL);
    if (rc != SQLITE_OK) return -rc;
    rc = sqlite3_step(stmt);
    int64_t res = -2;
    if (rc == SQLITE_ROW) {
        const unsigned char *txt = sqlite3_column_text(stmt, 0);
        if (!txt) {
            res = 0;
        } else {
            size_t len = (size_t)sqlite3_column_bytes(stmt, 0);
            size_t copy = len < out_cap ? len : out_cap;
            if (copy > 0) memcpy(out_buf, txt, copy);
            res = (int64_t)copy;
        }
    } else if (rc == SQLITE_DONE) {
        res = -3;
    }
    sqlite3_finalize(stmt);
    return res;
}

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

/* Query latest op_log row for pod_id: writes "pod_seq\nhash\nhlc" into out_buf (-3 if none). */
int64_t hdb_last_op(
    uint64_t handle,
    const char *pod_id,
    uint8_t *out_buf,
    size_t out_cap
) {
    if (!handle || !pod_id) return -1;
    sqlite3_stmt *stmt = NULL;
    const char *sql = "SELECT CAST(pod_seq AS TEXT), hash, hlc FROM op_log WHERE pod_id = ?1 ORDER BY pod_seq DESC LIMIT 1";
    int rc = sqlite3_prepare_v2((sqlite3 *)(uintptr_t)handle, sql, -1, &stmt, NULL);
    if (rc != SQLITE_OK) return -rc;
    sqlite3_bind_text(stmt, 1, pod_id, -1, SQLITE_TRANSIENT);
    rc = sqlite3_step(stmt);
    int64_t res = -3;
    if (rc == SQLITE_ROW) {
        const char *seq = (const char *)sqlite3_column_text(stmt, 0);
        const char *hash = (const char *)sqlite3_column_text(stmt, 1);
        const char *hlc = (const char *)sqlite3_column_text(stmt, 2);
        if (!seq) seq = "0";
        if (!hash) hash = "";
        if (!hlc) hlc = "";
        size_t l1 = strlen(seq), l2 = strlen(hash), l3 = strlen(hlc);
        size_t total = l1 + 1 + l2 + 1 + l3;
        if (total <= out_cap) {
            memcpy(out_buf, seq, l1);
            out_buf[l1] = '\n';
            memcpy(out_buf + l1 + 1, hash, l2);
            out_buf[l1 + 1 + l2] = '\n';
            memcpy(out_buf + l1 + 1 + l2 + 1, hlc, l3);
            res = (int64_t)total;
        } else {
            res = -5;
        }
    }
    sqlite3_finalize(stmt);
    return res;
}

/* Atomically commit a replicated setting change to op_log + sync_entity_state + settings. */
int32_t hdb_commit_setting_op(
    uint64_t handle,
    const char *pod_id,
    int64_t pod_seq,
    const char *hlc,
    const char *op_id,
    const char *entity_id,
    const char *payload_json,
    const char *prev_hash,
    const char *hash,
    const char *created_at,
    const char *setting_key,
    const char *value_json,
    const char *doc_json,
    const char *clocks_json
) {
    if (!handle) return -1;
    sqlite3 *db = (sqlite3 *)(uintptr_t)handle;
    char *err = NULL;
    int rc = sqlite3_exec(db, "BEGIN IMMEDIATE", NULL, NULL, &err);
    if (err) { sqlite3_free(err); err = NULL; }
    if (rc != SQLITE_OK) return rc;

    sqlite3_stmt *s1 = NULL, *s2 = NULL, *s3 = NULL;
    rc = sqlite3_prepare_v2(
        db,
        "INSERT INTO op_log (pod_id, pod_seq, hlc, op_id, kind, entity_id, payload_json, prev_hash, hash, created_at) "
        "VALUES (?1, ?2, ?3, ?4, 'upsert', ?5, ?6, ?7, ?8, ?9)",
        -1, &s1, NULL
    );
    if (rc != SQLITE_OK) goto fail;
    sqlite3_bind_text(s1, 1, pod_id, -1, SQLITE_TRANSIENT);
    sqlite3_bind_int64(s1, 2, pod_seq);
    sqlite3_bind_text(s1, 3, hlc, -1, SQLITE_TRANSIENT);
    sqlite3_bind_text(s1, 4, op_id, -1, SQLITE_TRANSIENT);
    sqlite3_bind_text(s1, 5, entity_id, -1, SQLITE_TRANSIENT);
    sqlite3_bind_text(s1, 6, payload_json, -1, SQLITE_TRANSIENT);
    sqlite3_bind_text(s1, 7, prev_hash, -1, SQLITE_TRANSIENT);
    sqlite3_bind_text(s1, 8, hash, -1, SQLITE_TRANSIENT);
    sqlite3_bind_text(s1, 9, created_at, -1, SQLITE_TRANSIENT);
    rc = sqlite3_step(s1);
    if (rc != SQLITE_DONE) goto fail;

    rc = sqlite3_prepare_v2(
        db,
        "INSERT INTO sync_entity_state (entity_id, tbl, doc_json, clocks_json, deleted_hlc, projected) "
        "VALUES (?1, 'settings', ?2, ?3, NULL, 1) "
        "ON CONFLICT(entity_id) DO UPDATE SET doc_json = excluded.doc_json, clocks_json = excluded.clocks_json, deleted_hlc = NULL, projected = 1",
        -1, &s2, NULL
    );
    if (rc != SQLITE_OK) goto fail;
    sqlite3_bind_text(s2, 1, entity_id, -1, SQLITE_TRANSIENT);
    sqlite3_bind_text(s2, 2, doc_json, -1, SQLITE_TRANSIENT);
    sqlite3_bind_text(s2, 3, clocks_json, -1, SQLITE_TRANSIENT);
    rc = sqlite3_step(s2);
    if (rc != SQLITE_DONE) goto fail;

    rc = sqlite3_prepare_v2(
        db,
        "INSERT INTO settings (key, value_json, updated_at) VALUES (?1, ?2, ?3) "
        "ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at",
        -1, &s3, NULL
    );
    if (rc != SQLITE_OK) goto fail;
    sqlite3_bind_text(s3, 1, setting_key, -1, SQLITE_TRANSIENT);
    sqlite3_bind_text(s3, 2, value_json, -1, SQLITE_TRANSIENT);
    sqlite3_bind_text(s3, 3, created_at, -1, SQLITE_TRANSIENT);
    rc = sqlite3_step(s3);
    if (rc != SQLITE_DONE) goto fail;

    sqlite3_finalize(s1);
    sqlite3_finalize(s2);
    sqlite3_finalize(s3);
    rc = sqlite3_exec(db, "COMMIT", NULL, NULL, &err);
    if (err) sqlite3_free(err);
    return rc;

fail:
    if (s1) sqlite3_finalize(s1);
    if (s2) sqlite3_finalize(s2);
    if (s3) sqlite3_finalize(s3);
    sqlite3_exec(db, "ROLLBACK", NULL, NULL, &err);
    if (err) sqlite3_free(err);
    return rc == SQLITE_OK ? -1 : rc;
}

int64_t hdb_sqlite_version(uint8_t *out_buf, size_t out_cap) {
    const char *v = sqlite3_libversion();
    size_t len = strlen(v);
    size_t copy = len < out_cap ? len : out_cap;
    if (copy > 0) memcpy(out_buf, v, copy);
    return (int64_t)copy;
}

// Linux notifications over org.freedesktop.Notifications (D-Bus).
// Tracks notification ids per Helm key for in-place replacement, handles CloseNotification on drop,
// and routes ActionInvoked("default") back to ("notices", "clicked", at_json).
#define _GNU_SOURCE
#include "HelmLinux.h"

#include <pthread.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#define MAX_NOTICES 64
#define MAX_QUEUE   32

typedef struct {
    bool used;
    uint32_t dbus_id;
    char key[256];
    char at[512];
} ActiveNotice;

typedef struct {
    bool is_drop;
    char key[256];
    char body[512];
    char at[512];
} NoticeOp;

static pthread_mutex_t n_mu = PTHREAD_MUTEX_INITIALIZER;
static ActiveNotice active[MAX_NOTICES];
static NoticeOp pending[MAX_QUEUE];
static int pending_count = 0;
static bool filter_added = false;

static int find_slot_by_key(const char *key) {
    for (int i = 0; i < MAX_NOTICES; i++) {
        if (active[i].used && strcmp(active[i].key, key) == 0) return i;
    }
    return -1;
}

static int find_slot_by_id(uint32_t id) {
    if (id == 0) return -1;
    for (int i = 0; i < MAX_NOTICES; i++) {
        if (active[i].used && active[i].dbus_id == id) return i;
    }
    return -1;
}

static int alloc_slot(const char *key) {
    int ix = find_slot_by_key(key);
    if (ix >= 0) return ix;
    for (int i = 0; i < MAX_NOTICES; i++) {
        if (!active[i].used) {
            memset(&active[i], 0, sizeof(active[i]));
            active[i].used = true;
            snprintf(active[i].key, sizeof(active[i].key), "%s", key);
            return i;
        }
    }
    // Overwrite slot 0 when full.
    memset(&active[0], 0, sizeof(active[0]));
    active[0].used = true;
    snprintf(active[0].key, sizeof(active[0].key), "%s", key);
    return 0;
}

static void on_notify_reply(DBusPendingCall *pc, void *user) {
    int slot = (int)(intptr_t)user;
    DBusMessage *reply = dbus_pending_call_steal_reply(pc);
    if (reply) {
        uint32_t nid = 0;
        if (dbus_message_get_type(reply) == DBUS_MESSAGE_TYPE_METHOD_RETURN &&
            dbus_message_get_args(reply, NULL, DBUS_TYPE_UINT32, &nid, DBUS_TYPE_INVALID)) {
            pthread_mutex_lock(&n_mu);
            if (slot >= 0 && slot < MAX_NOTICES && active[slot].used) {
                active[slot].dbus_id = nid;
            }
            pthread_mutex_unlock(&n_mu);
        }
        dbus_message_unref(reply);
    }
    dbus_pending_call_unref(pc);
}

DBusHandlerResult HelmLinuxNoticesFilter(DBusConnection *conn, DBusMessage *msg, void *user) {
    (void)conn; (void)user;
    if (dbus_message_is_signal(msg, "org.freedesktop.Notifications", "ActionInvoked")) {
        uint32_t nid = 0;
        const char *action = NULL;
        if (dbus_message_get_args(msg, NULL, DBUS_TYPE_UINT32, &nid, DBUS_TYPE_STRING, &action, DBUS_TYPE_INVALID)) {
            if (action && strcmp(action, "default") == 0) {
                char at[512] = "";
                pthread_mutex_lock(&n_mu);
                int ix = find_slot_by_id(nid);
                if (ix >= 0) {
                    snprintf(at, sizeof(at), "%s", active[ix].at);
                    active[ix].used = false;
                }
                pthread_mutex_unlock(&n_mu);
                if (at[0]) HelmLinuxPost("notices", "clicked", at);
            }
        }
        return DBUS_HANDLER_RESULT_NOT_YET_HANDLED;
    }
    if (dbus_message_is_signal(msg, "org.freedesktop.Notifications", "NotificationClosed")) {
        uint32_t nid = 0, reason = 0;
        if (dbus_message_get_args(msg, NULL, DBUS_TYPE_UINT32, &nid, DBUS_TYPE_UINT32, &reason, DBUS_TYPE_INVALID)) {
            pthread_mutex_lock(&n_mu);
            int ix = find_slot_by_id(nid);
            if (ix >= 0) active[ix].used = false;
            pthread_mutex_unlock(&n_mu);
        }
        return DBUS_HANDLER_RESULT_NOT_YET_HANDLED;
    }
    return DBUS_HANDLER_RESULT_NOT_YET_HANDLED;
}

void HelmLinuxNoticesStart(DBusConnection *conn) {
    if (!conn || filter_added) return;
    DBusError err;
    dbus_error_init(&err);
    dbus_bus_add_match(conn, "type='signal',interface='org.freedesktop.Notifications',member='ActionInvoked'", &err);
    dbus_error_free(&err);
    dbus_bus_add_match(conn, "type='signal',interface='org.freedesktop.Notifications',member='NotificationClosed'", &err);
    dbus_error_free(&err);
    dbus_connection_add_filter(conn, HelmLinuxNoticesFilter, NULL, NULL);
    filter_added = true;
}

void HelmLinuxNoticesStop(void) {
    DBusConnection *conn = HelmLinuxSessionBus();
    if (conn && filter_added) {
        dbus_connection_remove_filter(conn, HelmLinuxNoticesFilter, NULL);
        filter_added = false;
    }
}

void HelmLinuxNoticesPump(DBusConnection *conn) {
    if (!conn) return;
    NoticeOp batch[MAX_QUEUE];
    int count = 0;
    pthread_mutex_lock(&n_mu);
    count = pending_count;
    if (count > 0) {
        memcpy(batch, pending, (size_t)count * sizeof(NoticeOp));
        pending_count = 0;
    }
    pthread_mutex_unlock(&n_mu);

    for (int i = 0; i < count; i++) {
        if (batch[i].is_drop) {
            uint32_t nid = 0;
            pthread_mutex_lock(&n_mu);
            int ix = find_slot_by_key(batch[i].key);
            if (ix >= 0) { nid = active[ix].dbus_id; active[ix].used = false; }
            pthread_mutex_unlock(&n_mu);
            if (nid != 0) {
                DBusMessage *call = dbus_message_new_method_call(
                    "org.freedesktop.Notifications", "/org/freedesktop/Notifications",
                    "org.freedesktop.Notifications", "CloseNotification");
                if (call) {
                    dbus_message_append_args(call, DBUS_TYPE_UINT32, &nid, DBUS_TYPE_INVALID);
                    dbus_connection_send(conn, call, NULL);
                    dbus_message_unref(call);
                }
            }
            continue;
        }

        uint32_t replaces_id = 0;
        int slot = -1;
        pthread_mutex_lock(&n_mu);
        slot = alloc_slot(batch[i].key);
        replaces_id = active[slot].dbus_id;
        snprintf(active[slot].at, sizeof(active[slot].at), "%s", batch[i].at);
        pthread_mutex_unlock(&n_mu);

        DBusMessage *call = dbus_message_new_method_call(
            "org.freedesktop.Notifications", "/org/freedesktop/Notifications",
            "org.freedesktop.Notifications", "Notify");
        if (!call) continue;

        const char *app_name = "Helm", *icon = "helm", *summary = "Helm", *body = batch[i].body;
        const char *act_key = "default", *act_label = "Open";
        const char *hint_k = "desktop-entry", *hint_v = "helm";
        int32_t expire = -1;
        DBusMessageIter it, acts, hints, entry, var;
        dbus_message_iter_init_append(call, &it);
        dbus_message_iter_append_basic(&it, DBUS_TYPE_STRING, &app_name);
        dbus_message_iter_append_basic(&it, DBUS_TYPE_UINT32, &replaces_id);
        dbus_message_iter_append_basic(&it, DBUS_TYPE_STRING, &icon);
        dbus_message_iter_append_basic(&it, DBUS_TYPE_STRING, &summary);
        dbus_message_iter_append_basic(&it, DBUS_TYPE_STRING, &body);
        dbus_message_iter_open_container(&it, DBUS_TYPE_ARRAY, "s", &acts);
        dbus_message_iter_append_basic(&acts, DBUS_TYPE_STRING, &act_key);
        dbus_message_iter_append_basic(&acts, DBUS_TYPE_STRING, &act_label);
        dbus_message_iter_close_container(&it, &acts);
        dbus_message_iter_open_container(&it, DBUS_TYPE_ARRAY, "{sv}", &hints);
        dbus_message_iter_open_container(&hints, DBUS_TYPE_DICT_ENTRY, NULL, &entry);
        dbus_message_iter_append_basic(&entry, DBUS_TYPE_STRING, &hint_k);
        dbus_message_iter_open_container(&entry, DBUS_TYPE_VARIANT, "s", &var);
        dbus_message_iter_append_basic(&var, DBUS_TYPE_STRING, &hint_v);
        dbus_message_iter_close_container(&entry, &var);
        dbus_message_iter_close_container(&hints, &entry);
        dbus_message_iter_close_container(&it, &hints);
        dbus_message_iter_append_basic(&it, DBUS_TYPE_INT32, &expire);

        DBusPendingCall *pc = NULL;
        if (dbus_connection_send_with_reply(conn, call, &pc, 5000) && pc) {
            dbus_pending_call_set_notify(pc, on_notify_reply, (void *)(intptr_t)slot, NULL);
        }
        dbus_message_unref(call);
    }
    if (count > 0) dbus_connection_flush(conn);
}

void helm_notices_show(const uint8_t *json, size_t length) {
    const char *p = (const char *)json, *end = p + length;
    NoticeOp op;
    memset(&op, 0, sizeof(op));
    snprintf(op.at, sizeof(op.at), "{}");
    p = HelmJsonSkipWs(p, end);
    if (p < end && *p == '{') {
        p++;
        while (p < end) {
            p = HelmJsonSkipWs(p, end);
            if (p >= end || *p == '}') break;
            if (*p == ',') { p++; continue; }
            char k[64] = "";
            p = HelmJsonParseStr(p, end, k, sizeof(k));
            if (!p) break;
            p = HelmJsonSkipWs(p, end);
            if (p >= end || *p != ':') break;
            p = HelmJsonSkipWs(p + 1, end);
            if (strcmp(k, "id") == 0 && p < end && *p == '"') {
                p = HelmJsonParseStr(p, end, op.key, sizeof(op.key)) ?: end;
            } else if (strcmp(k, "body") == 0 && p < end && *p == '"') {
                p = HelmJsonParseStr(p, end, op.body, sizeof(op.body)) ?: end;
            } else if (strcmp(k, "at") == 0) {
                const char *rs = NULL;
                size_t rl = 0;
                p = HelmJsonRawVal(p, end, &rs, &rl);
                if (rs && rl > 0 && rl < sizeof(op.at)) { memcpy(op.at, rs, rl); op.at[rl] = '\0'; }
            } else {
                p = HelmJsonSkipVal(p, end);
            }
        }
    }
    if (!op.body[0]) return;
    pthread_mutex_lock(&n_mu);
    if (pending_count < MAX_QUEUE) pending[pending_count++] = op;
    pthread_mutex_unlock(&n_mu);
    HelmLinuxWake();
}

void helm_notices_drop(const uint8_t *id, size_t length) {
    NoticeOp op;
    memset(&op, 0, sizeof(op));
    op.is_drop = true;
    size_t n = length < sizeof(op.key) - 1 ? length : sizeof(op.key) - 1;
    memcpy(op.key, id, n);
    op.key[n] = '\0';
    pthread_mutex_lock(&n_mu);
    if (pending_count < MAX_QUEUE) pending[pending_count++] = op;
    pthread_mutex_unlock(&n_mu);
    HelmLinuxWake();
}

// Linux tray over D-Bus: org.kde.StatusNotifierItem (/StatusNotifierItem) + com.canonical.dbusmenu (/MenuBar).
// Also owns the shared session DBusConnection, watches StatusNotifierWatcher restarts, and fires ("tray", "open", "")
// on com.canonical.dbusmenu.AboutToShow so menu opens trigger a quiet update check just like native/Tray.m.
#define _GNU_SOURCE
#include "HelmLinux.h"

#include <pthread.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

#define MAX_MENU_ITEMS 128

typedef struct {
    int32_t db_id;
    char to[64];
    char id[128];
    char label[256];
    bool on;
} MenuItem;

static pthread_mutex_t tray_mu = PTHREAD_MUTEX_INITIALIZER;
static DBusConnection *bus = NULL;
static int bus_fd = -1;
static char service_name[128] = "";

static MenuItem items[MAX_MENU_ITEMS];
static int item_count = 0;
static uint32_t menu_rev = 1;
static char tray_title[128] = "";
static char tray_tip[256] = "Helm";
static bool dirty_menu = false;
static bool dirty_title = false;

// --- Shared minimal JSON helpers ----------------------------------------------------------------------------------------

const char *HelmJsonSkipWs(const char *p, const char *end) {
    while (p < end && (*p == ' ' || *p == '\t' || *p == '\n' || *p == '\r')) p++;
    return p;
}

const char *HelmJsonParseStr(const char *p, const char *end, char *out, size_t cap) {
    if (p >= end || *p != '"') return NULL;
    p++;
    size_t n = 0;
    while (p < end && *p != '"') {
        char c = *p++;
        if (c == '\\' && p < end) {
            char e = *p++;
            switch (e) {
                case 'n': c = '\n'; break;
                case 'r': c = '\r'; break;
                case 't': c = '\t'; break;
                case '"': c = '"'; break;
                case '\\': c = '\\'; break;
                case '/': c = '/'; break;
                case 'u': {
                    unsigned int cp = 0;
                    if (p + 4 <= end && sscanf(p, "%4x", &cp) == 1) {
                        p += 4;
                        if (out && cap) {
                            if (cp < 0x80) {
                                if (n + 1 < cap) out[n++] = (char)cp;
                            } else if (cp < 0x800) {
                                if (n + 2 < cap) { out[n++] = (char)(0xC0 | (cp >> 6)); out[n++] = (char)(0x80 | (cp & 0x3F)); }
                            } else {
                                if (n + 3 < cap) {
                                    out[n++] = (char)(0xE0 | (cp >> 12));
                                    out[n++] = (char)(0x80 | ((cp >> 6) & 0x3F));
                                    out[n++] = (char)(0x80 | (cp & 0x3F));
                                }
                            }
                        }
                    }
                    continue;
                }
                default: c = e; break;
            }
        }
        if (out && cap && n + 1 < cap) out[n++] = c;
    }
    if (out && cap) out[n] = '\0';
    return (p < end && *p == '"') ? p + 1 : NULL;
}

const char *HelmJsonSkipVal(const char *p, const char *end) {
    p = HelmJsonSkipWs(p, end);
    if (p >= end) return end;
    if (*p == '"') return HelmJsonParseStr(p, end, NULL, 0) ?: end;
    if (*p == '{' || *p == '[') {
        int depth = 1;
        p++;
        while (p < end && depth > 0) {
            if (*p == '"') { p = HelmJsonParseStr(p, end, NULL, 0) ?: end; continue; }
            if (*p == '{' || *p == '[') depth++;
            else if (*p == '}' || *p == ']') depth--;
            p++;
        }
        return p;
    }
    while (p < end && *p != ',' && *p != '}' && *p != ']') p++;
    return p;
}

const char *HelmJsonRawVal(const char *p, const char *end, const char **start_out, size_t *len_out) {
    p = HelmJsonSkipWs(p, end);
    const char *s = p;
    const char *e = HelmJsonSkipVal(p, end);
    while (e > s && (e[-1] == ' ' || e[-1] == '\t' || e[-1] == '\n' || e[-1] == '\r')) e--;
    if (start_out) *start_out = s;
    if (len_out) *len_out = (size_t)(e - s);
    return e;
}

static void parse_menu_items(const char *json, size_t len) {
    const char *p = json, *end = json + len;
    int count = 0;
    p = HelmJsonSkipWs(p, end);
    if (p >= end || *p != '[') return;
    p++;
    while (p < end && count < MAX_MENU_ITEMS) {
        p = HelmJsonSkipWs(p, end);
        if (p >= end || *p == ']') break;
        if (*p == ',') { p++; continue; }
        if (*p != '{') break;
        p++;
        MenuItem it;
        memset(&it, 0, sizeof(it));
        it.db_id = count + 1;
        while (p < end) {
            p = HelmJsonSkipWs(p, end);
            if (p >= end || *p == '}') { if (p < end) p++; break; }
            if (*p == ',') { p++; continue; }
            char k[64] = "";
            p = HelmJsonParseStr(p, end, k, sizeof(k));
            if (!p) break;
            p = HelmJsonSkipWs(p, end);
            if (p >= end || *p != ':') break;
            p = HelmJsonSkipWs(p + 1, end);
            if (strcmp(k, "to") == 0 && p < end && *p == '"') {
                p = HelmJsonParseStr(p, end, it.to, sizeof(it.to)) ?: end;
            } else if (strcmp(k, "id") == 0 && p < end && *p == '"') {
                p = HelmJsonParseStr(p, end, it.id, sizeof(it.id)) ?: end;
            } else if (strcmp(k, "label") == 0 && p < end && *p == '"') {
                p = HelmJsonParseStr(p, end, it.label, sizeof(it.label)) ?: end;
            } else if (strcmp(k, "on") == 0) {
                it.on = (p + 4 <= end && strncmp(p, "true", 4) == 0);
                p = HelmJsonSkipVal(p, end);
            } else {
                p = HelmJsonSkipVal(p, end);
            }
        }
        items[count++] = it;
    }
    item_count = count;
    menu_rev++;
}

// --- D-Bus helpers & 22x22 ARGB32 fallback tray icon --------------------------------------------------------------------

static void append_variant_str(DBusMessageIter *dict, const char *key, const char *val) {
    DBusMessageIter entry, var;
    dbus_message_iter_open_container(dict, DBUS_TYPE_DICT_ENTRY, NULL, &entry);
    dbus_message_iter_append_basic(&entry, DBUS_TYPE_STRING, &key);
    dbus_message_iter_open_container(&entry, DBUS_TYPE_VARIANT, "s", &var);
    dbus_message_iter_append_basic(&var, DBUS_TYPE_STRING, &val);
    dbus_message_iter_close_container(&entry, &var);
    dbus_message_iter_close_container(dict, &entry);
}

static void append_variant_bool(DBusMessageIter *dict, const char *key, dbus_bool_t val) {
    DBusMessageIter entry, var;
    dbus_message_iter_open_container(dict, DBUS_TYPE_DICT_ENTRY, NULL, &entry);
    dbus_message_iter_append_basic(&entry, DBUS_TYPE_STRING, &key);
    dbus_message_iter_open_container(&entry, DBUS_TYPE_VARIANT, "b", &var);
    dbus_message_iter_append_basic(&var, DBUS_TYPE_BOOLEAN, &val);
    dbus_message_iter_close_container(&entry, &var);
    dbus_message_iter_close_container(dict, &entry);
}

static void append_variant_i32(DBusMessageIter *dict, const char *key, int32_t val) {
    DBusMessageIter entry, var;
    dbus_message_iter_open_container(dict, DBUS_TYPE_DICT_ENTRY, NULL, &entry);
    dbus_message_iter_append_basic(&entry, DBUS_TYPE_STRING, &key);
    dbus_message_iter_open_container(&entry, DBUS_TYPE_VARIANT, "i", &var);
    dbus_message_iter_append_basic(&var, DBUS_TYPE_INT32, &val);
    dbus_message_iter_close_container(&entry, &var);
    dbus_message_iter_close_container(dict, &entry);
}

static void append_variant_objpath(DBusMessageIter *dict, const char *key, const char *path) {
    DBusMessageIter entry, var;
    dbus_message_iter_open_container(dict, DBUS_TYPE_DICT_ENTRY, NULL, &entry);
    dbus_message_iter_append_basic(&entry, DBUS_TYPE_STRING, &key);
    dbus_message_iter_open_container(&entry, DBUS_TYPE_VARIANT, "o", &var);
    dbus_message_iter_append_basic(&var, DBUS_TYPE_OBJECT_PATH, &path);
    dbus_message_iter_close_container(&entry, &var);
    dbus_message_iter_close_container(dict, &entry);
}

static void append_icon_pixmap_value(DBusMessageIter *iter) {
    // 22x22 ARGB32 (network byte order) monochrome ring-and-dot mark so trays always show an icon even without a theme file.
    enum { S = 22 };
    uint8_t px[S * S * 4];
    memset(px, 0, sizeof(px));
    for (int y = 0; y < S; y++) {
        for (int x = 0; x < S; x++) {
            int dx = x * 2 - (S - 1), dy = y * 2 - (S - 1);
            int r2 = dx * dx + dy * dy;
            // Outer ring (r ~ 8..9.5 px) and center dot (r ~ 2.5 px).
            bool on = (r2 >= 220 && r2 <= 360) || (r2 <= 30);
            if (on) {
                size_t off = (size_t)(y * S + x) * 4;
                px[off + 0] = 0xFF; px[off + 1] = 0xF3; px[off + 2] = 0xF4; px[off + 3] = 0xF6;
            }
        }
    }
    DBusMessageIter arr, st, bytes;
    int32_t w = S, h = S;
    const uint8_t *ptr = px;
    dbus_message_iter_open_container(iter, DBUS_TYPE_ARRAY, "(iiay)", &arr);
    dbus_message_iter_open_container(&arr, DBUS_TYPE_STRUCT, NULL, &st);
    dbus_message_iter_append_basic(&st, DBUS_TYPE_INT32, &w);
    dbus_message_iter_append_basic(&st, DBUS_TYPE_INT32, &h);
    dbus_message_iter_open_container(&st, DBUS_TYPE_ARRAY, "y", &bytes);
    dbus_message_iter_append_fixed_array(&bytes, DBUS_TYPE_BYTE, &ptr, (int)sizeof(px));
    dbus_message_iter_close_container(&st, &bytes);
    dbus_message_iter_close_container(&arr, &st);
    dbus_message_iter_close_container(iter, &arr);
}

static void append_tooltip_value(DBusMessageIter *iter, const char *tip) {
    DBusMessageIter st, pix;
    const char *empty = "";
    dbus_message_iter_open_container(iter, DBUS_TYPE_STRUCT, NULL, &st);
    dbus_message_iter_append_basic(&st, DBUS_TYPE_STRING, &empty);
    dbus_message_iter_open_container(&st, DBUS_TYPE_ARRAY, "(iiay)", &pix);
    dbus_message_iter_close_container(&st, &pix);
    dbus_message_iter_append_basic(&st, DBUS_TYPE_STRING, &tip);
    dbus_message_iter_append_basic(&st, DBUS_TYPE_STRING, &empty);
    dbus_message_iter_close_container(iter, &st);
}

// --- /StatusNotifierItem handler ----------------------------------------------------------------------------------------

static const char *SNI_INTROSPECT =
    "<!DOCTYPE node PUBLIC \"-//freedesktop//DTD D-BUS Object Introspection 1.0//EN\"\n"
    "\"http://www.freedesktop.org/standards/dbus/1.0/introspect.dtd\">\n"
    "<node>\n"
    "  <interface name=\"org.kde.StatusNotifierItem\">\n"
    "    <property name=\"Category\" type=\"s\" access=\"read\"/>\n"
    "    <property name=\"Id\" type=\"s\" access=\"read\"/>\n"
    "    <property name=\"Title\" type=\"s\" access=\"read\"/>\n"
    "    <property name=\"Status\" type=\"s\" access=\"read\"/>\n"
    "    <property name=\"IconName\" type=\"s\" access=\"read\"/>\n"
    "    <property name=\"IconPixmap\" type=\"a(iiay)\" access=\"read\"/>\n"
    "    <property name=\"ItemIsMenu\" type=\"b\" access=\"read\"/>\n"
    "    <property name=\"Menu\" type=\"o\" access=\"read\"/>\n"
    "    <property name=\"ToolTip\" type=\"(sa(iiay)ss)\" access=\"read\"/>\n"
    "    <method name=\"Activate\"><arg name=\"x\" type=\"i\" direction=\"in\"/><arg name=\"y\" type=\"i\" direction=\"in\"/></method>\n"
    "    <signal name=\"NewTitle\"/><signal name=\"NewToolTip\"/><signal name=\"NewStatus\"><arg name=\"status\" type=\"s\"/></signal>\n"
    "  </interface>\n"
    "  <interface name=\"org.freedesktop.DBus.Properties\">\n"
    "    <method name=\"Get\"><arg type=\"s\" direction=\"in\"/><arg type=\"s\" direction=\"in\"/><arg type=\"v\" direction=\"out\"/></method>\n"
    "    <method name=\"GetAll\"><arg type=\"s\" direction=\"in\"/><arg type=\"a{sv}\" direction=\"out\"/></method>\n"
    "  </interface>\n"
    "  <interface name=\"org.freedesktop.DBus.Introspectable\">\n"
    "    <method name=\"Introspect\"><arg type=\"s\" direction=\"out\"/></method>\n"
    "  </interface>\n"
    "</node>\n";

static DBusHandlerResult handle_sni(DBusConnection *conn, DBusMessage *msg, void *user) {
    (void)user;
    if (dbus_message_is_method_call(msg, "org.freedesktop.DBus.Introspectable", "Introspect")) {
        DBusMessage *reply = dbus_message_new_method_return(msg);
        dbus_message_append_args(reply, DBUS_TYPE_STRING, &SNI_INTROSPECT, DBUS_TYPE_INVALID);
        dbus_connection_send(conn, reply, NULL);
        dbus_message_unref(reply);
        return DBUS_HANDLER_RESULT_HANDLED;
    }
    if (dbus_message_is_method_call(msg, "org.kde.StatusNotifierItem", "Activate")) {
        HelmLinuxPost("ardia", "menu", "open");
        DBusMessage *reply = dbus_message_new_method_return(msg);
        dbus_connection_send(conn, reply, NULL);
        dbus_message_unref(reply);
        return DBUS_HANDLER_RESULT_HANDLED;
    }
    if (dbus_message_is_method_call(msg, "org.freedesktop.DBus.Properties", "Get")) {
        const char *iface = NULL, *prop = NULL;
        if (!dbus_message_get_args(msg, NULL, DBUS_TYPE_STRING, &iface, DBUS_TYPE_STRING, &prop, DBUS_TYPE_INVALID))
            return DBUS_HANDLER_RESULT_NOT_YET_HANDLED;
        pthread_mutex_lock(&tray_mu);
        char title_copy[128], tip_copy[256];
        snprintf(title_copy, sizeof(title_copy), "%s", tray_title[0] ? tray_title : "Helm");
        snprintf(tip_copy, sizeof(tip_copy), "%s", tray_tip);
        pthread_mutex_unlock(&tray_mu);

        DBusMessage *reply = dbus_message_new_method_return(msg);
        DBusMessageIter it, var;
        dbus_message_iter_init_append(reply, &it);
        const char *sval = NULL;
        if (strcmp(prop, "Category") == 0) sval = "ApplicationStatus";
        else if (strcmp(prop, "Id") == 0) sval = "helm";
        else if (strcmp(prop, "Title") == 0) sval = title_copy;
        else if (strcmp(prop, "Status") == 0) sval = "Active";
        else if (strcmp(prop, "IconName") == 0) sval = "helm";
        if (sval) {
            dbus_message_iter_open_container(&it, DBUS_TYPE_VARIANT, "s", &var);
            dbus_message_iter_append_basic(&var, DBUS_TYPE_STRING, &sval);
            dbus_message_iter_close_container(&it, &var);
        } else if (strcmp(prop, "ItemIsMenu") == 0) {
            dbus_bool_t yes = TRUE;
            dbus_message_iter_open_container(&it, DBUS_TYPE_VARIANT, "b", &var);
            dbus_message_iter_append_basic(&var, DBUS_TYPE_BOOLEAN, &yes);
            dbus_message_iter_close_container(&it, &var);
        } else if (strcmp(prop, "Menu") == 0) {
            const char *mp = "/MenuBar";
            dbus_message_iter_open_container(&it, DBUS_TYPE_VARIANT, "o", &var);
            dbus_message_iter_append_basic(&var, DBUS_TYPE_OBJECT_PATH, &mp);
            dbus_message_iter_close_container(&it, &var);
        } else if (strcmp(prop, "IconPixmap") == 0) {
            dbus_message_iter_open_container(&it, DBUS_TYPE_VARIANT, "a(iiay)", &var);
            append_icon_pixmap_value(&var);
            dbus_message_iter_close_container(&it, &var);
        } else if (strcmp(prop, "ToolTip") == 0) {
            dbus_message_iter_open_container(&it, DBUS_TYPE_VARIANT, "(sa(iiay)ss)", &var);
            append_tooltip_value(&var, tip_copy);
            dbus_message_iter_close_container(&it, &var);
        } else {
            dbus_message_unref(reply);
            DBusMessage *err = dbus_message_new_error(msg, DBUS_ERROR_UNKNOWN_PROPERTY, prop);
            dbus_connection_send(conn, err, NULL);
            dbus_message_unref(err);
            return DBUS_HANDLER_RESULT_HANDLED;
        }
        dbus_connection_send(conn, reply, NULL);
        dbus_message_unref(reply);
        return DBUS_HANDLER_RESULT_HANDLED;
    }
    if (dbus_message_is_method_call(msg, "org.freedesktop.DBus.Properties", "GetAll")) {
        pthread_mutex_lock(&tray_mu);
        char title_copy[128], tip_copy[256];
        snprintf(title_copy, sizeof(title_copy), "%s", tray_title[0] ? tray_title : "Helm");
        snprintf(tip_copy, sizeof(tip_copy), "%s", tray_tip);
        pthread_mutex_unlock(&tray_mu);

        DBusMessage *reply = dbus_message_new_method_return(msg);
        DBusMessageIter it, dict, entry, var;
        dbus_message_iter_init_append(reply, &it);
        dbus_message_iter_open_container(&it, DBUS_TYPE_ARRAY, "{sv}", &dict);
        append_variant_str(&dict, "Category", "ApplicationStatus");
        append_variant_str(&dict, "Id", "helm");
        append_variant_str(&dict, "Title", title_copy);
        append_variant_str(&dict, "Status", "Active");
        append_variant_str(&dict, "IconName", "helm");
        append_variant_bool(&dict, "ItemIsMenu", TRUE);
        append_variant_objpath(&dict, "Menu", "/MenuBar");

        const char *kpix = "IconPixmap";
        dbus_message_iter_open_container(&dict, DBUS_TYPE_DICT_ENTRY, NULL, &entry);
        dbus_message_iter_append_basic(&entry, DBUS_TYPE_STRING, &kpix);
        dbus_message_iter_open_container(&entry, DBUS_TYPE_VARIANT, "a(iiay)", &var);
        append_icon_pixmap_value(&var);
        dbus_message_iter_close_container(&entry, &var);
        dbus_message_iter_close_container(&dict, &entry);

        const char *ktip = "ToolTip";
        dbus_message_iter_open_container(&dict, DBUS_TYPE_DICT_ENTRY, NULL, &entry);
        dbus_message_iter_append_basic(&entry, DBUS_TYPE_STRING, &ktip);
        dbus_message_iter_open_container(&entry, DBUS_TYPE_VARIANT, "(sa(iiay)ss)", &var);
        append_tooltip_value(&var, tip_copy);
        dbus_message_iter_close_container(&entry, &var);
        dbus_message_iter_close_container(&dict, &entry);

        dbus_message_iter_close_container(&it, &dict);
        dbus_connection_send(conn, reply, NULL);
        dbus_message_unref(reply);
        return DBUS_HANDLER_RESULT_HANDLED;
    }
    return DBUS_HANDLER_RESULT_NOT_YET_HANDLED;
}

// --- /MenuBar (com.canonical.dbusmenu) handler --------------------------------------------------------------------------

static const char *MENU_INTROSPECT =
    "<!DOCTYPE node PUBLIC \"-//freedesktop//DTD D-BUS Object Introspection 1.0//EN\"\n"
    "\"http://www.freedesktop.org/standards/dbus/1.0/introspect.dtd\">\n"
    "<node>\n"
    "  <interface name=\"com.canonical.dbusmenu\">\n"
    "    <property name=\"Version\" type=\"u\" access=\"read\"/>\n"
    "    <property name=\"Status\" type=\"s\" access=\"read\"/>\n"
    "    <method name=\"GetLayout\">\n"
    "      <arg name=\"parentId\" type=\"i\" direction=\"in\"/>\n"
    "      <arg name=\"recursionDepth\" type=\"i\" direction=\"in\"/>\n"
    "      <arg name=\"propertyNames\" type=\"as\" direction=\"in\"/>\n"
    "      <arg name=\"revision\" type=\"u\" direction=\"out\"/>\n"
    "      <arg name=\"layout\" type=\"(ia{sv}av)\" direction=\"out\"/>\n"
    "    </method>\n"
    "    <method name=\"GetGroupProperties\">\n"
    "      <arg name=\"ids\" type=\"ai\" direction=\"in\"/>\n"
    "      <arg name=\"propertyNames\" type=\"as\" direction=\"in\"/>\n"
    "      <arg name=\"properties\" type=\"a(ia{sv})\" direction=\"out\"/>\n"
    "    </method>\n"
    "    <method name=\"AboutToShow\">\n"
    "      <arg name=\"id\" type=\"i\" direction=\"in\"/>\n"
    "      <arg name=\"needUpdate\" type=\"b\" direction=\"out\"/>\n"
    "    </method>\n"
    "    <method name=\"Event\">\n"
    "      <arg name=\"id\" type=\"i\" direction=\"in\"/>\n"
    "      <arg name=\"eventId\" type=\"s\" direction=\"in\"/>\n"
    "      <arg name=\"data\" type=\"v\" direction=\"in\"/>\n"
    "      <arg name=\"timestamp\" type=\"u\" direction=\"in\"/>\n"
    "    </method>\n"
    "    <signal name=\"LayoutUpdated\"><arg name=\"revision\" type=\"u\"/><arg name=\"parent\" type=\"i\"/></signal>\n"
    "  </interface>\n"
    "  <interface name=\"org.freedesktop.DBus.Properties\">\n"
    "    <method name=\"Get\"><arg type=\"s\" direction=\"in\"/><arg type=\"s\" direction=\"in\"/><arg type=\"v\" direction=\"out\"/></method>\n"
    "  </interface>\n"
    "  <interface name=\"org.freedesktop.DBus.Introspectable\">\n"
    "    <method name=\"Introspect\"><arg type=\"s\" direction=\"out\"/></method>\n"
    "  </interface>\n"
    "</node>\n";

static void append_item_props(DBusMessageIter *dict, const MenuItem *it) {
    if (it->label[0] == '\0') {
        append_variant_str(dict, "type", "separator");
    } else {
        append_variant_str(dict, "label", it->label);
        append_variant_bool(dict, "enabled", it->id[0] != '\0' ? TRUE : FALSE);
        if (it->on) {
            append_variant_str(dict, "toggle-type", "checkmark");
            append_variant_i32(dict, "toggle-state", 1);
        }
    }
}

static DBusHandlerResult handle_menu(DBusConnection *conn, DBusMessage *msg, void *user) {
    (void)user;
    if (dbus_message_is_method_call(msg, "org.freedesktop.DBus.Introspectable", "Introspect")) {
        DBusMessage *reply = dbus_message_new_method_return(msg);
        dbus_message_append_args(reply, DBUS_TYPE_STRING, &MENU_INTROSPECT, DBUS_TYPE_INVALID);
        dbus_connection_send(conn, reply, NULL);
        dbus_message_unref(reply);
        return DBUS_HANDLER_RESULT_HANDLED;
    }
    if (dbus_message_is_method_call(msg, "com.canonical.dbusmenu", "AboutToShow")) {
        // Same as menuWillOpen: in native/Tray.m — starts a quiet update check when stale.
        HelmLinuxPost("tray", "open", "");
        dbus_bool_t need_update = FALSE;
        DBusMessage *reply = dbus_message_new_method_return(msg);
        dbus_message_append_args(reply, DBUS_TYPE_BOOLEAN, &need_update, DBUS_TYPE_INVALID);
        dbus_connection_send(conn, reply, NULL);
        dbus_message_unref(reply);
        return DBUS_HANDLER_RESULT_HANDLED;
    }
    if (dbus_message_is_method_call(msg, "com.canonical.dbusmenu", "GetGroupProperties")) {
        pthread_mutex_lock(&tray_mu);
        int n = item_count;
        MenuItem copy[MAX_MENU_ITEMS];
        if (n > 0) memcpy(copy, items, (size_t)n * sizeof(MenuItem));
        pthread_mutex_unlock(&tray_mu);

        DBusMessage *reply = dbus_message_new_method_return(msg);
        DBusMessageIter it, arr;
        dbus_message_iter_init_append(reply, &it);
        dbus_message_iter_open_container(&it, DBUS_TYPE_ARRAY, "(ia{sv})", &arr);
        for (int i = 0; i < n; i++) {
            DBusMessageIter st, props;
            dbus_message_iter_open_container(&arr, DBUS_TYPE_STRUCT, NULL, &st);
            dbus_message_iter_append_basic(&st, DBUS_TYPE_INT32, &copy[i].db_id);
            dbus_message_iter_open_container(&st, DBUS_TYPE_ARRAY, "{sv}", &props);
            append_item_props(&props, &copy[i]);
            dbus_message_iter_close_container(&st, &props);
            dbus_message_iter_close_container(&arr, &st);
        }
        dbus_message_iter_close_container(&it, &arr);
        dbus_connection_send(conn, reply, NULL);
        dbus_message_unref(reply);
        return DBUS_HANDLER_RESULT_HANDLED;
    }
    if (dbus_message_is_method_call(msg, "com.canonical.dbusmenu", "GetLayout")) {
        pthread_mutex_lock(&tray_mu);
        uint32_t rev = menu_rev;
        int n = item_count;
        MenuItem copy[MAX_MENU_ITEMS];
        if (n > 0) memcpy(copy, items, (size_t)n * sizeof(MenuItem));
        pthread_mutex_unlock(&tray_mu);

        DBusMessage *reply = dbus_message_new_method_return(msg);
        DBusMessageIter it, root_st, root_props, children;
        dbus_message_iter_init_append(reply, &it);
        dbus_message_iter_append_basic(&it, DBUS_TYPE_UINT32, &rev);
        dbus_message_iter_open_container(&it, DBUS_TYPE_STRUCT, NULL, &root_st);
        int32_t root_id = 0;
        dbus_message_iter_append_basic(&root_st, DBUS_TYPE_INT32, &root_id);
        dbus_message_iter_open_container(&root_st, DBUS_TYPE_ARRAY, "{sv}", &root_props);
        append_variant_str(&root_props, "children-display", "submenu");
        dbus_message_iter_close_container(&root_st, &root_props);
        dbus_message_iter_open_container(&root_st, DBUS_TYPE_ARRAY, "v", &children);
        for (int i = 0; i < n; i++) {
            DBusMessageIter cvar, cst, cprops, csub;
            dbus_message_iter_open_container(&children, DBUS_TYPE_VARIANT, "(ia{sv}av)", &cvar);
            dbus_message_iter_open_container(&cvar, DBUS_TYPE_STRUCT, NULL, &cst);
            dbus_message_iter_append_basic(&cst, DBUS_TYPE_INT32, &copy[i].db_id);
            dbus_message_iter_open_container(&cst, DBUS_TYPE_ARRAY, "{sv}", &cprops);
            append_item_props(&cprops, &copy[i]);
            dbus_message_iter_close_container(&cst, &cprops);
            dbus_message_iter_open_container(&cst, DBUS_TYPE_ARRAY, "v", &csub);
            dbus_message_iter_close_container(&cst, &csub);
            dbus_message_iter_close_container(&cvar, &cst);
            dbus_message_iter_close_container(&children, &cvar);
        }
        dbus_message_iter_close_container(&root_st, &children);
        dbus_message_iter_close_container(&it, &root_st);
        dbus_connection_send(conn, reply, NULL);
        dbus_message_unref(reply);
        return DBUS_HANDLER_RESULT_HANDLED;
    }
    if (dbus_message_is_method_call(msg, "com.canonical.dbusmenu", "Event")) {
        DBusMessageIter it;
        int32_t id = 0;
        const char *ev = NULL;
        if (dbus_message_iter_init(msg, &it) && dbus_message_iter_get_arg_type(&it) == DBUS_TYPE_INT32) {
            dbus_message_iter_get_basic(&it, &id);
            if (dbus_message_iter_next(&it) && dbus_message_iter_get_arg_type(&it) == DBUS_TYPE_STRING) {
                dbus_message_iter_get_basic(&it, &ev);
            }
        }
        if (ev && strcmp(ev, "clicked") == 0 && id > 0) {
            char to[64] = "", item_id[128] = "";
            pthread_mutex_lock(&tray_mu);
            for (int i = 0; i < item_count; i++) {
                if (items[i].db_id == id && items[i].to[0] && items[i].id[0]) {
                    snprintf(to, sizeof(to), "%s", items[i].to);
                    snprintf(item_id, sizeof(item_id), "%s", items[i].id);
                    break;
                }
            }
            pthread_mutex_unlock(&tray_mu);
            if (to[0] && item_id[0]) HelmLinuxPost(to, "menu", item_id);
        } else if (ev && strcmp(ev, "opened") == 0) {
            HelmLinuxPost("tray", "open", "");
        }
        DBusMessage *reply = dbus_message_new_method_return(msg);
        dbus_connection_send(conn, reply, NULL);
        dbus_message_unref(reply);
        return DBUS_HANDLER_RESULT_HANDLED;
    }
    if (dbus_message_is_method_call(msg, "org.freedesktop.DBus.Properties", "Get")) {
        const char *iface = NULL, *prop = NULL;
        if (!dbus_message_get_args(msg, NULL, DBUS_TYPE_STRING, &iface, DBUS_TYPE_STRING, &prop, DBUS_TYPE_INVALID))
            return DBUS_HANDLER_RESULT_NOT_YET_HANDLED;
        DBusMessage *reply = dbus_message_new_method_return(msg);
        DBusMessageIter it, var;
        dbus_message_iter_init_append(reply, &it);
        if (strcmp(prop, "Version") == 0) {
            uint32_t v = 3;
            dbus_message_iter_open_container(&it, DBUS_TYPE_VARIANT, "u", &var);
            dbus_message_iter_append_basic(&var, DBUS_TYPE_UINT32, &v);
            dbus_message_iter_close_container(&it, &var);
        } else if (strcmp(prop, "Status") == 0) {
            const char *st = "normal";
            dbus_message_iter_open_container(&it, DBUS_TYPE_VARIANT, "s", &var);
            dbus_message_iter_append_basic(&var, DBUS_TYPE_STRING, &st);
            dbus_message_iter_close_container(&it, &var);
        } else {
            dbus_message_unref(reply);
            return DBUS_HANDLER_RESULT_NOT_YET_HANDLED;
        }
        dbus_connection_send(conn, reply, NULL);
        dbus_message_unref(reply);
        return DBUS_HANDLER_RESULT_HANDLED;
    }
    return DBUS_HANDLER_RESULT_NOT_YET_HANDLED;
}

static void register_with_watcher(DBusConnection *conn) {
    if (!conn || !service_name[0]) return;
    DBusMessage *reg = dbus_message_new_method_call(
        "org.kde.StatusNotifierWatcher", "/StatusNotifierWatcher",
        "org.kde.StatusNotifierWatcher", "RegisterStatusNotifierItem");
    if (!reg) return;
    const char *svc = service_name;
    dbus_message_append_args(reg, DBUS_TYPE_STRING, &svc, DBUS_TYPE_INVALID);
    dbus_connection_send(conn, reg, NULL);
    dbus_message_unref(reg);
}

static DBusHandlerResult watcher_filter(DBusConnection *conn, DBusMessage *msg, void *user) {
    (void)user;
    if (dbus_message_is_signal(msg, "org.freedesktop.DBus", "NameOwnerChanged")) {
        const char *name = NULL, *old_owner = NULL, *new_owner = NULL;
        if (dbus_message_get_args(msg, NULL,
                                  DBUS_TYPE_STRING, &name,
                                  DBUS_TYPE_STRING, &old_owner,
                                  DBUS_TYPE_STRING, &new_owner,
                                  DBUS_TYPE_INVALID)) {
            if (name && strcmp(name, "org.kde.StatusNotifierWatcher") == 0 && new_owner && new_owner[0]) {
                register_with_watcher(conn);
            }
        }
    }
    return DBUS_HANDLER_RESULT_NOT_YET_HANDLED;
}

static const DBusObjectPathVTable sni_vtable = { .message_function = handle_sni };
static const DBusObjectPathVTable menu_vtable = { .message_function = handle_menu };

// --- Lifecycle & updates ------------------------------------------------------------------------------------------------

void HelmLinuxTrayStart(void) {
    DBusError err;
    dbus_error_init(&err);
    bus = dbus_bus_get(DBUS_BUS_SESSION, &err);
    if (!bus || dbus_error_is_set(&err)) {
        dbus_error_free(&err);
        bus = NULL;
        return;
    }
    dbus_connection_set_exit_on_disconnect(bus, FALSE);

    snprintf(service_name, sizeof(service_name), "dev.helm.desktop.StatusNotifierItem-%d", (int)getpid());
    dbus_bus_request_name(bus, service_name, DBUS_NAME_FLAG_REPLACE_EXISTING, &err);
    dbus_error_free(&err);

    dbus_bus_request_name(bus, "dev.helm.desktop.Tray", DBUS_NAME_FLAG_REPLACE_EXISTING, &err);
    dbus_error_free(&err);

    dbus_connection_register_object_path(bus, "/StatusNotifierItem", &sni_vtable, NULL);
    dbus_connection_register_object_path(bus, "/MenuBar", &menu_vtable, NULL);

    dbus_bus_add_match(bus, "type='signal',interface='org.freedesktop.DBus',member='NameOwnerChanged',arg0='org.kde.StatusNotifierWatcher'", &err);
    dbus_error_free(&err);
    dbus_connection_add_filter(bus, watcher_filter, NULL, NULL);

    register_with_watcher(bus);
    dbus_connection_get_unix_fd(bus, &bus_fd);
    dbus_connection_flush(bus);
}

void HelmLinuxTrayStop(void) {
    if (bus) {
        dbus_connection_remove_filter(bus, watcher_filter, NULL);
        dbus_connection_unref(bus);
        bus = NULL;
    }
    bus_fd = -1;
}

int HelmLinuxTrayFd(void) { return bus_fd; }
DBusConnection *HelmLinuxSessionBus(void) { return bus; }

void HelmLinuxTrayPump(void) {
    if (!bus) return;

    bool emit_menu = false, emit_title = false;
    uint32_t rev = 0;
    pthread_mutex_lock(&tray_mu);
    if (dirty_menu) { emit_menu = true; dirty_menu = false; rev = menu_rev; }
    if (dirty_title) { emit_title = true; dirty_title = false; }
    pthread_mutex_unlock(&tray_mu);

    if (emit_menu) {
        DBusMessage *sig = dbus_message_new_signal("/MenuBar", "com.canonical.dbusmenu", "LayoutUpdated");
        if (sig) {
            int32_t parent = 0;
            dbus_message_append_args(sig, DBUS_TYPE_UINT32, &rev, DBUS_TYPE_INT32, &parent, DBUS_TYPE_INVALID);
            dbus_connection_send(bus, sig, NULL);
            dbus_message_unref(sig);
        }
    }
    if (emit_title) {
        DBusMessage *s1 = dbus_message_new_signal("/StatusNotifierItem", "org.kde.StatusNotifierItem", "NewTitle");
        if (s1) { dbus_connection_send(bus, s1, NULL); dbus_message_unref(s1); }
        DBusMessage *s2 = dbus_message_new_signal("/StatusNotifierItem", "org.kde.StatusNotifierItem", "NewToolTip");
        if (s2) { dbus_connection_send(bus, s2, NULL); dbus_message_unref(s2); }
    }

    dbus_connection_read_write(bus, 0);
    while (dbus_connection_dispatch(bus) == DBUS_DISPATCH_DATA_REMAINS) {}
    dbus_connection_flush(bus);
}

void HelmLinuxTrayApplyMenu(const char *json, size_t len) {
    pthread_mutex_lock(&tray_mu);
    parse_menu_items(json, len);
    dirty_menu = true;
    pthread_mutex_unlock(&tray_mu);
    HelmLinuxWake();
}

void HelmLinuxTrayApplyTitle(const char *title, size_t title_len, const char *tip, size_t tip_len) {
    pthread_mutex_lock(&tray_mu);
    size_t tl = title_len < sizeof(tray_title) - 1 ? title_len : sizeof(tray_title) - 1;
    memcpy(tray_title, title, tl);
    tray_title[tl] = '\0';
    size_t pl = tip_len < sizeof(tray_tip) - 1 ? tip_len : sizeof(tray_tip) - 1;
    memcpy(tray_tip, tip, pl);
    tray_tip[pl] = '\0';
    dirty_title = true;
    pthread_mutex_unlock(&tray_mu);
    HelmLinuxWake();
}

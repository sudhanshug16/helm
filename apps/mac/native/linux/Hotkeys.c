// Linux global hotkeys (`helm_hotkeys_*`, `helm_clips_key`):
//   1. Wayland primary: XDG Desktop Portal `org.freedesktop.portal.GlobalShortcuts` over D-Bus
//      (works natively with xdg-desktop-portal-hyprland on Hyprland/Arch, KDE, GNOME 48+).
//   2. Hyprland fallback when the portal isn't present: direct Hyprland IPC socket (`keyword bind` / `unbind`)
//      calling `<self> --trigger id:<id>` (also usable manually in hyprland.conf with `--trigger dictation|ask|clips`).
//   3. X11 fallback: `XGrabKey` / `XUngrabKey` on a lightweight Xlib thread.
#define _GNU_SOURCE
#include "HelmLinux.h"

#include <X11/Xlib.h>
#include <X11/keysym.h>

#include <ctype.h>
#include <limits.h>
#include <poll.h>
#include <pthread.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/un.h>
#include <unistd.h>

#define MAX_HOTKEYS 16
#define CLIPS_HK_ID 999999U

typedef struct BoundKey {
    bool     used;
    uint32_t id;
    uint32_t code;
    uint32_t mods;
    bool     hypr_bound;
    char     hypr_spec[128];
    bool     x11_bound;
    KeyCode  x11_kc;
    unsigned int x11_mods;
} BoundKey;

static pthread_mutex_t hk_mu = PTHREAD_MUTEX_INITIALIZER;
static BoundKey        hk_list[MAX_HOTKEYS];

// Portal state
static bool            portal_checked = false;
static bool            portal_available = false;
static char            portal_session[256] = "";
static unsigned int    portal_tok = 0;

// X11 grab thread state
static Display        *x11_dpy = NULL;
static pthread_t       x11_thr;
static bool            x11_running = false;

// --- Carbon keycode -> XDG/Hyprland/X11 key mapping (matches apps/mac/src/hotkeys.blood) --------------------------------

typedef struct KeyMap {
    uint32_t carbon;
    const char *xdg;      // XDG GlobalShortcuts preferred_trigger key name
    const char *hypr;     // Hyprland bind key name
    KeySym      x11;
} KeyMap;

static const KeyMap KEY_MAP[] = {
    { 0, "a", "A", XK_a }, { 1, "s", "S", XK_s }, { 2, "d", "D", XK_d }, { 3, "f", "F", XK_f },
    { 4, "h", "H", XK_h }, { 5, "g", "G", XK_g }, { 6, "z", "Z", XK_z }, { 7, "x", "X", XK_x },
    { 8, "c", "C", XK_c }, { 9, "v", "V", XK_v }, { 11, "b", "B", XK_b }, { 12, "q", "Q", XK_q },
    { 13, "w", "W", XK_w }, { 14, "e", "E", XK_e }, { 15, "r", "R", XK_r }, { 16, "y", "Y", XK_y },
    { 17, "t", "T", XK_t }, { 31, "o", "O", XK_o }, { 32, "u", "U", XK_u }, { 34, "i", "I", XK_i },
    { 35, "p", "P", XK_p }, { 37, "l", "L", XK_l }, { 38, "j", "J", XK_j }, { 40, "k", "K", XK_k },
    { 45, "n", "N", XK_n }, { 46, "m", "M", XK_m },
    { 18, "1", "1", XK_1 }, { 19, "2", "2", XK_2 }, { 20, "3", "3", XK_3 }, { 21, "4", "4", XK_4 },
    { 23, "5", "5", XK_5 }, { 22, "6", "6", XK_6 }, { 26, "7", "7", XK_7 }, { 28, "8", "8", XK_8 },
    { 25, "9", "9", XK_9 }, { 29, "0", "0", XK_0 },
    { 49, "space", "SPACE", XK_space }, { 48, "Tab", "TAB", XK_Tab }, { 36, "Return", "RETURN", XK_Return },
    { 51, "BackSpace", "BACKSPACE", XK_BackSpace }, { 117, "Delete", "DELETE", XK_Delete },
    { 53, "Escape", "ESCAPE", XK_Escape },
    { 126, "Up", "UP", XK_Up }, { 125, "Down", "DOWN", XK_Down }, { 123, "Left", "LEFT", XK_Left }, { 124, "Right", "RIGHT", XK_Right },
    { 122, "F1", "F1", XK_F1 }, { 120, "F2", "F2", XK_F2 }, { 99, "F3", "F3", XK_F3 }, { 118, "F4", "F4", XK_F4 },
    { 96, "F5", "F5", XK_F5 }, { 97, "F6", "F6", XK_F6 }, { 98, "F7", "F7", XK_F7 }, { 100, "F8", "F8", XK_F8 },
    { 101, "F9", "F9", XK_F9 }, { 109, "F10", "F10", XK_F10 }, { 103, "F11", "F11", XK_F11 }, { 111, "F12", "F12", XK_F12 },
};

static const KeyMap *lookup_key(uint32_t code) {
    for (size_t i = 0; i < sizeof(KEY_MAP) / sizeof(KEY_MAP[0]); i++) {
        if (KEY_MAP[i].carbon == code) return &KEY_MAP[i];
    }
    return NULL;
}

static void format_xdg_trigger(uint32_t code, uint32_t mods, char *out, size_t cap) {
    out[0] = '\0';
    // Carbon bits: COMMAND=0x100, SHIFT=0x200, OPTION=0x800, CONTROL=0x1000.
    // On Linux, CommandOrControl (0x100 alone) maps to CTRL; if both COMMAND and CONTROL are set, COMMAND is LOGO.
    bool ctrl = (mods & 0x1000) != 0 || ((mods & 0x100) != 0 && (mods & 0x1000) == 0);
    bool logo = (mods & 0x100) != 0 && (mods & 0x1000) != 0;
    bool alt = (mods & 0x800) != 0;
    bool shift = (mods & 0x200) != 0;
    const KeyMap *km = lookup_key(code);
    snprintf(out, cap, "%s%s%s%s%s",
             logo ? "LOGO+" : "",
             ctrl ? "CTRL+" : "",
             alt ? "ALT+" : "",
             shift ? "SHIFT+" : "",
             km ? km->xdg : "j");
}

static void format_hypr_bind(uint32_t code, uint32_t mods, char *out, size_t cap) {
    bool ctrl = (mods & 0x1000) != 0 || ((mods & 0x100) != 0 && (mods & 0x1000) == 0);
    bool logo = (mods & 0x100) != 0 && (mods & 0x1000) != 0;
    bool alt = (mods & 0x800) != 0;
    bool shift = (mods & 0x200) != 0;
    const KeyMap *km = lookup_key(code);
    char m[64] = "";
    if (logo)  strncat(m, "SUPER ", sizeof(m) - strlen(m) - 1);
    if (ctrl)  strncat(m, "CTRL ", sizeof(m) - strlen(m) - 1);
    if (alt)   strncat(m, "ALT ", sizeof(m) - strlen(m) - 1);
    if (shift) strncat(m, "SHIFT ", sizeof(m) - strlen(m) - 1);
    size_t ml = strlen(m);
    if (ml > 0 && m[ml - 1] == ' ') m[ml - 1] = '\0';
    snprintf(out, cap, "%s,%s", m, km ? km->hypr : "J");
}

// --- Direct Hyprland IPC helper (`$XDG_RUNTIME_DIR/hypr/$HYPRLAND_INSTANCE_SIGNATURE/.socket.sock`) ----------------------

bool HelmLinuxHyprIpc(const char *cmd, char *out, size_t cap) {
    if (out && cap) out[0] = '\0';
    const char *sig = getenv("HYPRLAND_INSTANCE_SIGNATURE");
    if (!sig || !*sig) return false;
    const char *rt = getenv("XDG_RUNTIME_DIR");
    char path[PATH_MAX];
    if (rt && *rt) snprintf(path, sizeof(path), "%s/hypr/%s/.socket.sock", rt, sig);
    else snprintf(path, sizeof(path), "/tmp/hypr/%s/.socket.sock", sig);

    int fd = socket(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0);
    if (fd < 0) return false;
    struct sockaddr_un addr;
    memset(&addr, 0, sizeof(addr));
    addr.sun_family = AF_UNIX;
    if (strlen(path) >= sizeof(addr.sun_path)) { close(fd); return false; }
    snprintf(addr.sun_path, sizeof(addr.sun_path), "%s", path);
    if (connect(fd, (struct sockaddr *)&addr, sizeof(addr)) != 0) { close(fd); return false; }

    ssize_t w = write(fd, cmd, strlen(cmd));
    if (w < 0) { close(fd); return false; }
    if (out && cap > 1) {
        size_t total = 0;
        struct pollfd p = { .fd = fd, .events = POLLIN };
        while (total + 1 < cap && poll(&p, 1, 300) > 0) {
            ssize_t r = read(fd, out + total, cap - 1 - total);
            if (r <= 0) break;
            total += (size_t)r;
        }
        out[total] = '\0';
    }
    close(fd);
    return true;
}

// --- XDG Desktop Portal `org.freedesktop.portal.GlobalShortcuts` over D-Bus ---------------------------------------------

static void append_dict_str(DBusMessageIter *dict, const char *k, const char *v) {
    DBusMessageIter e, var;
    dbus_message_iter_open_container(dict, DBUS_TYPE_DICT_ENTRY, NULL, &e);
    dbus_message_iter_append_basic(&e, DBUS_TYPE_STRING, &k);
    dbus_message_iter_open_container(&e, DBUS_TYPE_VARIANT, "s", &var);
    dbus_message_iter_append_basic(&var, DBUS_TYPE_STRING, &v);
    dbus_message_iter_close_container(&e, &var);
    dbus_message_iter_close_container(dict, &e);
}

static bool portal_wait_response(DBusConnection *conn, const char *req_path, char *session_out, size_t session_cap) {
    bool ok = false;
    for (int i = 0; i < 60; i++) {
        DBusMessage *m;
        while ((m = dbus_connection_pop_message(conn)) != NULL) {
            bool matched = dbus_message_is_signal(m, "org.freedesktop.portal.Request", "Response") &&
                           dbus_message_get_path(m) && strcmp(dbus_message_get_path(m), req_path) == 0;
            if (matched) {
                DBusMessageIter it;
                if (dbus_message_iter_init(m, &it) && dbus_message_iter_get_arg_type(&it) == DBUS_TYPE_UINT32) {
                    dbus_uint32_t code = 1;
                    dbus_message_iter_get_basic(&it, &code);
                    ok = (code == 0);
                    if (ok && session_out && dbus_message_iter_next(&it) && dbus_message_iter_get_arg_type(&it) == DBUS_TYPE_ARRAY) {
                        DBusMessageIter arr;
                        dbus_message_iter_recurse(&it, &arr);
                        while (dbus_message_iter_get_arg_type(&arr) == DBUS_TYPE_DICT_ENTRY) {
                            DBusMessageIter ent, var;
                            const char *key = NULL;
                            dbus_message_iter_recurse(&arr, &ent);
                            dbus_message_iter_get_basic(&ent, &key);
                            if (key && strcmp(key, "session_handle") == 0 && dbus_message_iter_next(&ent)) {
                                dbus_message_iter_recurse(&ent, &var);
                                int vt = dbus_message_iter_get_arg_type(&var);
                                if (vt == DBUS_TYPE_STRING || vt == DBUS_TYPE_OBJECT_PATH) {
                                    const char *val = NULL;
                                    dbus_message_iter_get_basic(&var, &val);
                                    if (val) snprintf(session_out, session_cap, "%s", val);
                                }
                            }
                            dbus_message_iter_next(&arr);
                        }
                    }
                }
                dbus_message_unref(m);
                return ok;
            }
            dbus_message_unref(m);
        }
        dbus_connection_read_write(conn, 50);
    }
    return false;
}

static bool ensure_portal_session(void) {
    if (portal_checked) return portal_available;
    portal_checked = true;
    portal_available = false;

    const char *addr = getenv("DBUS_SESSION_BUS_ADDRESS");
    if (!addr || !*addr) return false;

    DBusError err;
    dbus_error_init(&err);
    // Dedicated connection for synchronous portal CreateSession/BindShortcuts so we don't stall Tray/Notices.
    DBusConnection *c = dbus_connection_open_private(addr, &err);
    if (!c || !dbus_bus_register(c, &err)) {
        if (dbus_error_is_set(&err)) dbus_error_free(&err);
        if (c) { dbus_connection_close(c); dbus_connection_unref(c); }
        return false;
    }

    // Check if org.freedesktop.portal.Desktop exists on the session bus.
    DBusMessage *q = dbus_message_new_method_call("org.freedesktop.DBus", "/org/freedesktop/DBus", "org.freedesktop.DBus", "NameHasOwner");
    const char *portal_name = "org.freedesktop.portal.Desktop";
    dbus_message_append_args(q, DBUS_TYPE_STRING, &portal_name, DBUS_TYPE_INVALID);
    DBusMessage *qr = dbus_connection_send_with_reply_and_block(c, q, 400, &err);
    dbus_message_unref(q);
    dbus_bool_t has = FALSE;
    if (qr) {
        dbus_message_get_args(qr, NULL, DBUS_TYPE_BOOLEAN, &has, DBUS_TYPE_INVALID);
        dbus_message_unref(qr);
    }
    if (dbus_error_is_set(&err)) dbus_error_free(&err);
    if (!has) {
        dbus_connection_close(c);
        dbus_connection_unref(c);
        return false;
    }

    // Subscribe BEFORE sending CreateSession so an instant Response signal is never missed.
    dbus_bus_add_match(c, "type='signal',interface='org.freedesktop.portal.Request',member='Response'", NULL);
    dbus_connection_flush(c);

    // Call GlobalShortcuts.CreateSession
    DBusMessage *m = dbus_message_new_method_call("org.freedesktop.portal.Desktop", "/org/freedesktop/portal/desktop",
                                                  "org.freedesktop.portal.GlobalShortcuts", "CreateSession");
    DBusMessageIter it, dict;
    dbus_message_iter_init_append(m, &it);
    dbus_message_iter_open_container(&it, DBUS_TYPE_ARRAY, "{sv}", &dict);
    char tok[64], stok[64];
    snprintf(tok, sizeof(tok), "helm_gs_%u_%d", ++portal_tok, (int)getpid());
    snprintf(stok, sizeof(stok), "helm_gs_sess_%d", (int)getpid());
    append_dict_str(&dict, "handle_token", tok);
    append_dict_str(&dict, "session_handle_token", stok);
    dbus_message_iter_close_container(&it, &dict);

    DBusMessage *r = dbus_connection_send_with_reply_and_block(c, m, 1500, &err);
    dbus_message_unref(m);
    if (!r) {
        if (dbus_error_is_set(&err)) dbus_error_free(&err);
        dbus_connection_close(c);
        dbus_connection_unref(c);
        return false;
    }
    const char *req_path = NULL;
    if (dbus_message_get_args(r, NULL, DBUS_TYPE_OBJECT_PATH, &req_path, DBUS_TYPE_INVALID) && req_path) {
        char req_copy[256];
        snprintf(req_copy, sizeof(req_copy), "%s", req_path);
        dbus_message_unref(r);
        if (portal_wait_response(c, req_copy, portal_session, sizeof(portal_session)) && portal_session[0]) {
            portal_available = true;
        }
    } else {
        dbus_message_unref(r);
    }

    dbus_connection_close(c);
    dbus_connection_unref(c);
    return portal_available;
}

static bool portal_bind_all(void) {
    if (!portal_available || !portal_session[0]) return false;
    const char *addr = getenv("DBUS_SESSION_BUS_ADDRESS");
    if (!addr || !*addr) return false;
    DBusError err;
    dbus_error_init(&err);
    DBusConnection *c = dbus_connection_open_private(addr, &err);
    if (!c || !dbus_bus_register(c, &err)) {
        if (dbus_error_is_set(&err)) dbus_error_free(&err);
        if (c) { dbus_connection_close(c); dbus_connection_unref(c); }
        return false;
    }

    // Subscribe BEFORE sending BindShortcuts so an instant Response signal is never missed.
    dbus_bus_add_match(c, "type='signal',interface='org.freedesktop.portal.Request',member='Response'", NULL);
    dbus_connection_flush(c);

    DBusMessage *m = dbus_message_new_method_call("org.freedesktop.portal.Desktop", "/org/freedesktop/portal/desktop",
                                                  "org.freedesktop.portal.GlobalShortcuts", "BindShortcuts");
    DBusMessageIter it, arr, opts;
    const char *sess = portal_session;
    const char *parent = "";
    dbus_message_iter_init_append(m, &it);
    dbus_message_iter_append_basic(&it, DBUS_TYPE_OBJECT_PATH, &sess);
    dbus_message_iter_open_container(&it, DBUS_TYPE_ARRAY, "(sa{sv})", &arr);
    for (int i = 0; i < MAX_HOTKEYS; i++) {
        if (!hk_list[i].used || hk_list[i].id == 1) continue; // Don't globally bind bare Escape via portal.
        DBusMessageIter st, sdict;
        char sid[32], trig[64];
        snprintf(sid, sizeof(sid), "helm_%u", hk_list[i].id);
        format_xdg_trigger(hk_list[i].code, hk_list[i].mods, trig, sizeof(trig));
        const char *sid_p = sid;
        dbus_message_iter_open_container(&arr, DBUS_TYPE_STRUCT, NULL, &st);
        dbus_message_iter_append_basic(&st, DBUS_TYPE_STRING, &sid_p);
        dbus_message_iter_open_container(&st, DBUS_TYPE_ARRAY, "{sv}", &sdict);
        append_dict_str(&sdict, "description", hk_list[i].id == CLIPS_HK_ID ? "Record a Clip" : "Helm Shortcut");
        append_dict_str(&sdict, "preferred_trigger", trig);
        dbus_message_iter_close_container(&st, &sdict);
        dbus_message_iter_close_container(&arr, &st);
    }
    dbus_message_iter_close_container(&it, &arr);
    dbus_message_iter_append_basic(&it, DBUS_TYPE_STRING, &parent);
    dbus_message_iter_open_container(&it, DBUS_TYPE_ARRAY, "{sv}", &opts);
    char tok[64];
    snprintf(tok, sizeof(tok), "helm_gs_bind_%u_%d", ++portal_tok, (int)getpid());
    append_dict_str(&opts, "handle_token", tok);
    dbus_message_iter_close_container(&it, &opts);

    DBusMessage *r = dbus_connection_send_with_reply_and_block(c, m, 1500, &err);
    dbus_message_unref(m);
    bool ok = false;
    if (r) {
        const char *req_path = NULL;
        if (dbus_message_get_args(r, NULL, DBUS_TYPE_OBJECT_PATH, &req_path, DBUS_TYPE_INVALID) && req_path) {
            char req_copy[256];
            snprintf(req_copy, sizeof(req_copy), "%s", req_path);
            dbus_message_unref(r);
            ok = portal_wait_response(c, req_copy, NULL, 0);
        } else {
            dbus_message_unref(r);
        }
    } else if (dbus_error_is_set(&err)) {
        dbus_error_free(&err);
    }

    dbus_connection_close(c);
    dbus_connection_unref(c);
    return ok;
}

// Listen on shared session D-Bus for GlobalShortcuts.Activated signals.
DBusHandlerResult HelmLinuxHotkeysFilter(DBusConnection *conn, DBusMessage *msg, void *user) {
    (void)conn; (void)user;
    if (!dbus_message_is_signal(msg, "org.freedesktop.portal.GlobalShortcuts", "Activated")) {
        return DBUS_HANDLER_RESULT_NOT_YET_HANDLED;
    }
    DBusMessageIter it;
    if (!dbus_message_iter_init(msg, &it)) return DBUS_HANDLER_RESULT_HANDLED;
    // args: (o session_handle, s shortcut_id, t timestamp, a{sv} options)
    if (dbus_message_iter_get_arg_type(&it) == DBUS_TYPE_OBJECT_PATH && dbus_message_iter_next(&it)) {
        if (dbus_message_iter_get_arg_type(&it) == DBUS_TYPE_STRING) {
            const char *sid = NULL;
            dbus_message_iter_get_basic(&it, &sid);
            if (sid && strncmp(sid, "helm_", 5) == 0) {
                unsigned long id = strtoul(sid + 5, NULL, 10);
                if (id == CLIPS_HK_ID) {
                    HelmLinuxPost("clips", "key", "");
                } else if (id > 0) {
                    char buf[32];
                    snprintf(buf, sizeof(buf), "%lu", id);
                    HelmLinuxPost("hotkeys", "pressed", buf);
                }
            }
        }
    }
    return DBUS_HANDLER_RESULT_HANDLED;
}

void HelmLinuxHotkeysStart(DBusConnection *conn) {
    if (!conn) return;
    dbus_bus_add_match(conn, "type='signal',interface='org.freedesktop.portal.GlobalShortcuts',member='Activated'", NULL);
    dbus_connection_add_filter(conn, HelmLinuxHotkeysFilter, NULL, NULL);
    dbus_connection_flush(conn);
}

// --- X11 fallback (`XGrabKey`) ------------------------------------------------------------------------------------------

static void *x11_loop(void *arg) {
    (void)arg;
    while (x11_running && x11_dpy) {
        int fd = ConnectionNumber(x11_dpy);
        struct pollfd p = { .fd = fd, .events = POLLIN };
        if (poll(&p, 1, 150) <= 0) continue;
        while (XPending(x11_dpy) > 0) {
            XEvent ev;
            XNextEvent(x11_dpy, &ev);
            if (ev.type != KeyPress) continue;
            unsigned int clean = ev.xkey.state & (ShiftMask | ControlMask | Mod1Mask | Mod4Mask);
            pthread_mutex_lock(&hk_mu);
            for (int i = 0; i < MAX_HOTKEYS; i++) {
                if (!hk_list[i].used || !hk_list[i].x11_bound) continue;
                if (hk_list[i].x11_kc == ev.xkey.keycode && hk_list[i].x11_mods == clean) {
                    uint32_t id = hk_list[i].id;
                    pthread_mutex_unlock(&hk_mu);
                    if (id == CLIPS_HK_ID) HelmLinuxPost("clips", "key", "");
                    else { char b[32]; snprintf(b, sizeof(b), "%u", id); HelmLinuxPost("hotkeys", "pressed", b); }
                    pthread_mutex_lock(&hk_mu);
                    break;
                }
            }
            pthread_mutex_unlock(&hk_mu);
        }
    }
    return NULL;
}

static bool is_x11_only(void) {
    const char *wl = getenv("WAYLAND_DISPLAY");
    const char *x11 = getenv("DISPLAY");
    return (!wl || !*wl) && x11 && *x11;
}

static bool x11_grab(BoundKey *bk) {
    if (!is_x11_only()) return false;
    if (!x11_dpy) {
        x11_dpy = XOpenDisplay(NULL);
        if (!x11_dpy) return false;
        x11_running = true;
        pthread_create(&x11_thr, NULL, x11_loop, NULL);
    }
    const KeyMap *km = lookup_key(bk->code);
    if (!km) return false;
    KeyCode kc = XKeysymToKeycode(x11_dpy, km->x11);
    if (kc == 0) return false;
    unsigned int m = 0;
    bool ctrl = (bk->mods & 0x1000) != 0 || ((bk->mods & 0x100) != 0 && (bk->mods & 0x1000) == 0);
    bool logo = (bk->mods & 0x100) != 0 && (bk->mods & 0x1000) != 0;
    if (ctrl) m |= ControlMask;
    if (logo) m |= Mod4Mask;
    if (bk->mods & 0x800) m |= Mod1Mask;
    if (bk->mods & 0x200) m |= ShiftMask;

    Window root = DefaultRootWindow(x11_dpy);
    unsigned int ignores[4] = { 0, LockMask, Mod2Mask, LockMask | Mod2Mask };
    for (int i = 0; i < 4; i++) {
        XGrabKey(x11_dpy, kc, m | ignores[i], root, False, GrabModeAsync, GrabModeAsync);
    }
    XFlush(x11_dpy);
    bk->x11_bound = true;
    bk->x11_kc = kc;
    bk->x11_mods = m;
    return true;
}

static void x11_ungrab(BoundKey *bk) {
    if (!bk->x11_bound || !x11_dpy) return;
    Window root = DefaultRootWindow(x11_dpy);
    unsigned int ignores[4] = { 0, LockMask, Mod2Mask, LockMask | Mod2Mask };
    for (int i = 0; i < 4; i++) {
        XUngrabKey(x11_dpy, bk->x11_kc, bk->x11_mods | ignores[i], root);
    }
    XFlush(x11_dpy);
    bk->x11_bound = false;
}

// --- Public FFI (`helm_hotkeys_*`, `helm_clips_key`, and `--trigger` handover handler) ----------------------------------

void HelmLinuxHandleTrigger(const char *what) {
    if (!what || !*what) return;
    if (strncmp(what, "id:", 3) == 0) {
        unsigned long id = strtoul(what + 3, NULL, 10);
        if (id == CLIPS_HK_ID) HelmLinuxPost("clips", "key", "");
        else if (id > 0) { char b[32]; snprintf(b, sizeof(b), "%lu", id); HelmLinuxPost("hotkeys", "pressed", b); }
    } else if (strcmp(what, "dictation") == 0) {
        HelmLinuxPost("dictation", "key", "toggle");
    } else if (strcmp(what, "ask") == 0 || strcmp(what, "point") == 0) {
        HelmLinuxPost("point", "key", "");
    } else if (strcmp(what, "clips") == 0 || strcmp(what, "record") == 0) {
        HelmLinuxPost("clips", "key", "");
    } else if (strcmp(what, "escape") == 0) {
        HelmLinuxPost("hotkeys", "pressed", "1");
    }
}

int32_t helm_hotkeys_on(uint32_t id, uint32_t code, uint32_t mods) {
    // Bare Escape (id == 1) is handled by GTK4 window key controllers on Wayland; only grab on X11.
    if (id == 1 && !is_x11_only()) return 0;

    pthread_mutex_lock(&hk_mu);
    BoundKey *slot = NULL;
    for (int i = 0; i < MAX_HOTKEYS; i++) {
        if (hk_list[i].used && hk_list[i].id == id) { slot = &hk_list[i]; break; }
        if (!hk_list[i].used && !slot) slot = &hk_list[i];
    }
    if (!slot) { pthread_mutex_unlock(&hk_mu); return -1; }
    memset(slot, 0, sizeof(*slot));
    slot->used = true;
    slot->id = id;
    slot->code = code;
    slot->mods = mods;

    // 1. Try XDG GlobalShortcuts portal (Hyprland with xdg-desktop-portal-hyprland, KDE, GNOME 48+).
    if (ensure_portal_session() && portal_bind_all()) {
        pthread_mutex_unlock(&hk_mu);
        return 0;
    }

    // 2. Fallback on Hyprland when portal isn't running: bind directly via Hyprland IPC socket.
    if (getenv("HYPRLAND_INSTANCE_SIGNATURE")) {
        char exe[PATH_MAX] = "";
        if (HelmLinuxBundleValue("path", exe, sizeof(exe)) && exe[0]) {
            char spec[128], cmd[PATH_MAX + 192], resp[128];
            format_hypr_bind(code, mods, spec, sizeof(spec));
            snprintf(cmd, sizeof(cmd), "keyword bind %s,exec,%s --trigger id:%u", spec, exe, id);
            if (HelmLinuxHyprIpc(cmd, resp, sizeof(resp)) && strstr(resp, "ok")) {
                slot->hypr_bound = true;
                snprintf(slot->hypr_spec, sizeof(slot->hypr_spec), "%s", spec);
                pthread_mutex_unlock(&hk_mu);
                return 0;
            }
        }
    }

    // 3. Fallback on X11: XGrabKey.
    if (x11_grab(slot)) {
        pthread_mutex_unlock(&hk_mu);
        return 0;
    }

    slot->used = false;
    pthread_mutex_unlock(&hk_mu);
    return -2;
}

void helm_hotkeys_off(uint32_t id) {
    pthread_mutex_lock(&hk_mu);
    bool changed = false;
    for (int i = 0; i < MAX_HOTKEYS; i++) {
        if (!hk_list[i].used || hk_list[i].id != id) continue;
        if (hk_list[i].hypr_bound) {
            char cmd[192], resp[64];
            snprintf(cmd, sizeof(cmd), "keyword unbind %s", hk_list[i].hypr_spec);
            HelmLinuxHyprIpc(cmd, resp, sizeof(resp));
        }
        x11_ungrab(&hk_list[i]);
        hk_list[i].used = false;
        changed = true;
    }
    if (changed && portal_available) portal_bind_all();
    pthread_mutex_unlock(&hk_mu);
}

int32_t helm_hotkeys_listen(uint32_t code) {
    // Wayland has no global lone-modifier key-up tap; tell hotkeys.blood to inform the user to use a combination.
    (void)code;
    return 3;
}

void helm_hotkeys_deaf(void) {}

int32_t helm_clips_key(void) {
    // Default Shift+CmdOrCtrl+2 (Carbon code 19, mods COMMAND|SHIFT = 0x300).
    return helm_hotkeys_on(CLIPS_HK_ID, 19, 0x300) == 0 ? 1 : 0;
}

// Lightweight libdbus-1 mock for XDG Desktop Portal (`org.freedesktop.portal.Desktop`:
// GlobalShortcuts, ScreenCast, Screenshot) and `org.freedesktop.ScreenSaver` on a private D-Bus.
// Used by `apps/mac/scripts/try-step5-linux.ts`.
#define _GNU_SOURCE
#include <dbus/dbus.h>
#include <poll.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

static unsigned int req_seq = 0;
static unsigned int sess_seq = 0;
static unsigned int ss_cookie = 0;
static char last_gs_session[256] = "";
static char screenshot_file[512] = "";

static void append_kv_str(DBusMessageIter *dict, const char *k, const char *v) {
    DBusMessageIter e, var;
    dbus_message_iter_open_container(dict, DBUS_TYPE_DICT_ENTRY, NULL, &e);
    dbus_message_iter_append_basic(&e, DBUS_TYPE_STRING, &k);
    dbus_message_iter_open_container(&e, DBUS_TYPE_VARIANT, "s", &var);
    dbus_message_iter_append_basic(&var, DBUS_TYPE_STRING, &v);
    dbus_message_iter_close_container(&e, &var);
    dbus_message_iter_close_container(dict, &e);
}

static void reply_req_and_response(DBusConnection *conn, DBusMessage *msg, const char *session_handle,
                                   uint32_t pw_node, const char *uri) {
    char req_path[128];
    snprintf(req_path, sizeof(req_path), "/org/freedesktop/portal/desktop/request/mock/r%u", ++req_seq);
    const char *rp = req_path;
    DBusMessage *rep = dbus_message_new_method_return(msg);
    dbus_message_append_args(rep, DBUS_TYPE_OBJECT_PATH, &rp, DBUS_TYPE_INVALID);
    dbus_connection_send(conn, rep, NULL);
    dbus_message_unref(rep);
    dbus_connection_flush(conn);

    // Emit org.freedesktop.portal.Request.Response(0, results)
    DBusMessage *sig = dbus_message_new_signal(req_path, "org.freedesktop.portal.Request", "Response");
    DBusMessageIter it, dict;
    dbus_uint32_t code = 0;
    dbus_message_iter_init_append(sig, &it);
    dbus_message_iter_append_basic(&it, DBUS_TYPE_UINT32, &code);
    dbus_message_iter_open_container(&it, DBUS_TYPE_ARRAY, "{sv}", &dict);
    if (session_handle && *session_handle) append_kv_str(&dict, "session_handle", session_handle);
    if (uri && *uri) append_kv_str(&dict, "uri", uri);
    if (pw_node > 0) {
        // streams: a(ua{sv}) with size=(640,360)
        DBusMessageIter e, var, sarr, sst, props, pe, pv, sz;
        const char *sk = "streams", *szk = "size";
        dbus_message_iter_open_container(&dict, DBUS_TYPE_DICT_ENTRY, NULL, &e);
        dbus_message_iter_append_basic(&e, DBUS_TYPE_STRING, &sk);
        dbus_message_iter_open_container(&e, DBUS_TYPE_VARIANT, "a(ua{sv})", &var);
        dbus_message_iter_open_container(&var, DBUS_TYPE_ARRAY, "(ua{sv})", &sarr);
        dbus_message_iter_open_container(&sarr, DBUS_TYPE_STRUCT, NULL, &sst);
        dbus_uint32_t nid = pw_node;
        dbus_message_iter_append_basic(&sst, DBUS_TYPE_UINT32, &nid);
        dbus_message_iter_open_container(&sst, DBUS_TYPE_ARRAY, "{sv}", &props);
        dbus_message_iter_open_container(&props, DBUS_TYPE_DICT_ENTRY, NULL, &pe);
        dbus_message_iter_append_basic(&pe, DBUS_TYPE_STRING, &szk);
        dbus_message_iter_open_container(&pe, DBUS_TYPE_VARIANT, "(ii)", &pv);
        dbus_message_iter_open_container(&pv, DBUS_TYPE_STRUCT, NULL, &sz);
        dbus_int32_t sw = 640, sh = 360;
        dbus_message_iter_append_basic(&sz, DBUS_TYPE_INT32, &sw);
        dbus_message_iter_append_basic(&sz, DBUS_TYPE_INT32, &sh);
        dbus_message_iter_close_container(&pv, &sz);
        dbus_message_iter_close_container(&pe, &pv);
        dbus_message_iter_close_container(&props, &pe);
        dbus_message_iter_close_container(&sst, &props);
        dbus_message_iter_close_container(&sarr, &sst);
        dbus_message_iter_close_container(&var, &sarr);
        dbus_message_iter_close_container(&e, &var);
        dbus_message_iter_close_container(&dict, &e);
    }
    dbus_message_iter_close_container(&it, &dict);
    dbus_connection_send(conn, sig, NULL);
    dbus_message_unref(sig);
    dbus_connection_flush(conn);
}

static DBusHandlerResult on_msg(DBusConnection *conn, DBusMessage *msg, void *user) {
    (void)user;
    if (dbus_message_get_type(msg) != DBUS_MESSAGE_TYPE_METHOD_CALL) return DBUS_HANDLER_RESULT_NOT_YET_HANDLED;
    const char *iface = dbus_message_get_interface(msg) ?: "";
    const char *member = dbus_message_get_member(msg) ?: "";

    if (strcmp(iface, "org.freedesktop.portal.GlobalShortcuts") == 0) {
        if (strcmp(member, "CreateSession") == 0) {
            snprintf(last_gs_session, sizeof(last_gs_session), "/org/freedesktop/portal/desktop/session/mock/gs%u", ++sess_seq);
            printf("GS_SESSION %s\n", last_gs_session); fflush(stdout);
            reply_req_and_response(conn, msg, last_gs_session, 0, NULL);
            return DBUS_HANDLER_RESULT_HANDLED;
        }
        if (strcmp(member, "BindShortcuts") == 0) {
            DBusMessageIter it, arr;
            char ids[512] = "";
            if (dbus_message_iter_init(msg, &it) && dbus_message_iter_next(&it) && dbus_message_iter_get_arg_type(&it) == DBUS_TYPE_ARRAY) {
                dbus_message_iter_recurse(&it, &arr);
                while (dbus_message_iter_get_arg_type(&arr) == DBUS_TYPE_STRUCT) {
                    DBusMessageIter st;
                    dbus_message_iter_recurse(&arr, &st);
                    const char *sid = NULL;
                    if (dbus_message_iter_get_arg_type(&st) == DBUS_TYPE_STRING) {
                        dbus_message_iter_get_basic(&st, &sid);
                        if (sid) {
                            if (ids[0]) strncat(ids, ",", sizeof(ids) - strlen(ids) - 1);
                            strncat(ids, sid, sizeof(ids) - strlen(ids) - 1);
                        }
                    }
                    dbus_message_iter_next(&arr);
                }
            }
            printf("GS_BOUND %s\n", ids); fflush(stdout);
            reply_req_and_response(conn, msg, NULL, 0, NULL);
            return DBUS_HANDLER_RESULT_HANDLED;
        }
    }

    if (strcmp(iface, "org.freedesktop.portal.ScreenCast") == 0) {
        if (strcmp(member, "CreateSession") == 0) {
            char sess[128];
            snprintf(sess, sizeof(sess), "/org/freedesktop/portal/desktop/session/mock/sc%u", ++sess_seq);
            printf("SC_SESSION %s\n", sess); fflush(stdout);
            reply_req_and_response(conn, msg, sess, 0, NULL);
            return DBUS_HANDLER_RESULT_HANDLED;
        }
        if (strcmp(member, "SelectSources") == 0) {
            printf("SC_SELECT\n"); fflush(stdout);
            reply_req_and_response(conn, msg, NULL, 0, NULL);
            return DBUS_HANDLER_RESULT_HANDLED;
        }
        if (strcmp(member, "Start") == 0) {
            printf("SC_START 42\n"); fflush(stdout);
            reply_req_and_response(conn, msg, NULL, 42, NULL);
            return DBUS_HANDLER_RESULT_HANDLED;
        }
        if (strcmp(member, "OpenPipeWireRemote") == 0) {
            int pfd[2];
            if (pipe(pfd) == 0) {
                DBusMessage *rep = dbus_message_new_method_return(msg);
                dbus_message_append_args(rep, DBUS_TYPE_UNIX_FD, &pfd[0], DBUS_TYPE_INVALID);
                dbus_connection_send(conn, rep, NULL);
                dbus_message_unref(rep);
                dbus_connection_flush(conn);
                close(pfd[0]);
                close(pfd[1]);
                printf("SC_PW_REMOTE\n"); fflush(stdout);
                return DBUS_HANDLER_RESULT_HANDLED;
            }
        }
    }

    if (strcmp(iface, "org.freedesktop.portal.Session") == 0 && strcmp(member, "Close") == 0) {
        printf("PORTAL_SESSION_CLOSED\n"); fflush(stdout);
        DBusMessage *rep = dbus_message_new_method_return(msg);
        dbus_connection_send(conn, rep, NULL);
        dbus_message_unref(rep);
        dbus_connection_flush(conn);
        return DBUS_HANDLER_RESULT_HANDLED;
    }

    if (strcmp(iface, "org.freedesktop.portal.Screenshot") == 0 && strcmp(member, "Screenshot") == 0) {
        char uri[600];
        snprintf(uri, sizeof(uri), "file://%s", screenshot_file);
        printf("SCREENSHOT_TAKEN %s\n", screenshot_file); fflush(stdout);
        reply_req_and_response(conn, msg, NULL, 0, uri);
        return DBUS_HANDLER_RESULT_HANDLED;
    }

    if (strcmp(iface, "org.freedesktop.ScreenSaver") == 0) {
        if (strcmp(member, "Inhibit") == 0) {
            dbus_uint32_t ck = ++ss_cookie;
            printf("SS_INHIBIT %u\n", ck); fflush(stdout);
            DBusMessage *rep = dbus_message_new_method_return(msg);
            dbus_message_append_args(rep, DBUS_TYPE_UINT32, &ck, DBUS_TYPE_INVALID);
            dbus_connection_send(conn, rep, NULL);
            dbus_message_unref(rep);
            dbus_connection_flush(conn);
            return DBUS_HANDLER_RESULT_HANDLED;
        }
        if (strcmp(member, "UnInhibit") == 0) {
            dbus_uint32_t ck = 0;
            dbus_message_get_args(msg, NULL, DBUS_TYPE_UINT32, &ck, DBUS_TYPE_INVALID);
            printf("SS_UNINHIBIT %u\n", ck); fflush(stdout);
            DBusMessage *rep = dbus_message_new_method_return(msg);
            dbus_connection_send(conn, rep, NULL);
            dbus_message_unref(rep);
            dbus_connection_flush(conn);
            return DBUS_HANDLER_RESULT_HANDLED;
        }
    }

    return DBUS_HANDLER_RESULT_NOT_YET_HANDLED;
}

int main(int argc, char **argv) {
    if (argc > 1) snprintf(screenshot_file, sizeof(screenshot_file), "%s", argv[1]);

    DBusError err;
    dbus_error_init(&err);
    DBusConnection *conn = dbus_bus_get(DBUS_BUS_SESSION, &err);
    if (!conn) { fprintf(stderr, "dbus_bus_get: %s\n", err.message); return 1; }
    dbus_bus_request_name(conn, "org.freedesktop.portal.Desktop", DBUS_NAME_FLAG_REPLACE_EXISTING, &err);
    dbus_bus_request_name(conn, "org.freedesktop.ScreenSaver", DBUS_NAME_FLAG_REPLACE_EXISTING, &err);
    dbus_connection_add_filter(conn, on_msg, NULL, NULL);
    dbus_connection_flush(conn);
    printf("READY portal\n");
    fflush(stdout);

    int dfd = -1;
    dbus_connection_get_unix_fd(conn, &dfd);
    char inbuf[256];
    size_t inlen = 0;
    for (;;) {
        struct pollfd pfds[2];
        int n = 0;
        pfds[n++] = (struct pollfd){ .fd = STDIN_FILENO, .events = POLLIN };
        if (dfd >= 0) pfds[n++] = (struct pollfd){ .fd = dfd, .events = POLLIN };
        if (poll(pfds, (nfds_t)n, 100) < 0) break;
        if (pfds[0].revents & (POLLIN | POLLHUP)) {
            char ch;
            ssize_t r = read(STDIN_FILENO, &ch, 1);
            if (r <= 0) break;
            if (ch == '\n') {
                inbuf[inlen] = '\0';
                inlen = 0;
                if (strncmp(inbuf, "ACTIVATE ", 9) == 0 && last_gs_session[0]) {
                    const char *sess = last_gs_session;
                    const char *sid = inbuf + 9;
                    dbus_uint64_t ts = 12345;
                    DBusMessage *sig = dbus_message_new_signal("/org/freedesktop/portal/desktop",
                                                               "org.freedesktop.portal.GlobalShortcuts", "Activated");
                    DBusMessageIter it, dict;
                    dbus_message_iter_init_append(sig, &it);
                    dbus_message_iter_append_basic(&it, DBUS_TYPE_OBJECT_PATH, &sess);
                    dbus_message_iter_append_basic(&it, DBUS_TYPE_STRING, &sid);
                    dbus_message_iter_append_basic(&it, DBUS_TYPE_UINT64, &ts);
                    dbus_message_iter_open_container(&it, DBUS_TYPE_ARRAY, "{sv}", &dict);
                    dbus_message_iter_close_container(&it, &dict);
                    dbus_connection_send(conn, sig, NULL);
                    dbus_message_unref(sig);
                    dbus_connection_flush(conn);
                    printf("GS_ACTIVATED %s\n", sid); fflush(stdout);
                } else if (strcmp(inbuf, "QUIT") == 0) {
                    break;
                }
            } else if (inlen + 1 < sizeof(inbuf)) {
                inbuf[inlen++] = ch;
            }
        }
        dbus_connection_read_write(conn, 0);
        while (dbus_connection_dispatch(conn) == DBUS_DISPATCH_DATA_REMAINS) {}
        dbus_connection_flush(conn);
    }
    dbus_connection_unref(conn);
    return 0;
}

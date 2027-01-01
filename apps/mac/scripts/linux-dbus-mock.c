// Private D-Bus mock daemon for apps/mac/scripts/try-linux.ts.
// Implements:
//   --mode=notices : org.freedesktop.Notifications (Notify, CloseNotification, ActionInvoked via stdin "CLICK <id>")
//   --mode=logind  : org.freedesktop.login1.Manager (Inhibit returning a real pipe fd, PrepareForSleep via stdin "SLEEP 1|0")
// Prints structured events to stdout (line-buffered) so try-linux.ts can assert exact ordering.
#define _GNU_SOURCE
#include <dbus/dbus.h>
#include <fcntl.h>
#include <poll.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>
#include <unistd.h>

static uint64_t now_ms(void) {
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return (uint64_t)ts.tv_sec * 1000ULL + (uint64_t)(ts.tv_nsec / 1000000L);
}

static uint32_t next_notice_id = 1;
static int inhibit_read_fd = -1;
static int inhibit_count = 0;

static DBusHandlerResult handle_notices(DBusConnection *conn, DBusMessage *msg, void *user) {
    (void)user;
    if (dbus_message_is_method_call(msg, "org.freedesktop.Notifications", "Notify")) {
        DBusMessageIter it;
        const char *app = "", *icon = "", *summary = "", *body = "";
        uint32_t replaces = 0;
        if (dbus_message_iter_init(msg, &it)) {
            if (dbus_message_iter_get_arg_type(&it) == DBUS_TYPE_STRING) { dbus_message_iter_get_basic(&it, &app); dbus_message_iter_next(&it); }
            if (dbus_message_iter_get_arg_type(&it) == DBUS_TYPE_UINT32) { dbus_message_iter_get_basic(&it, &replaces); dbus_message_iter_next(&it); }
            if (dbus_message_iter_get_arg_type(&it) == DBUS_TYPE_STRING) { dbus_message_iter_get_basic(&it, &icon); dbus_message_iter_next(&it); }
            if (dbus_message_iter_get_arg_type(&it) == DBUS_TYPE_STRING) { dbus_message_iter_get_basic(&it, &summary); dbus_message_iter_next(&it); }
            if (dbus_message_iter_get_arg_type(&it) == DBUS_TYPE_STRING) { dbus_message_iter_get_basic(&it, &body); }
        }
        uint32_t id = replaces ? replaces : next_notice_id++;
        printf("NOTIFY %u %s\n", id, body);
        fflush(stdout);
        DBusMessage *reply = dbus_message_new_method_return(msg);
        dbus_message_append_args(reply, DBUS_TYPE_UINT32, &id, DBUS_TYPE_INVALID);
        dbus_connection_send(conn, reply, NULL);
        dbus_message_unref(reply);
        return DBUS_HANDLER_RESULT_HANDLED;
    }
    if (dbus_message_is_method_call(msg, "org.freedesktop.Notifications", "CloseNotification")) {
        uint32_t id = 0;
        dbus_message_get_args(msg, NULL, DBUS_TYPE_UINT32, &id, DBUS_TYPE_INVALID);
        printf("CLOSED %u\n", id);
        fflush(stdout);
        DBusMessage *reply = dbus_message_new_method_return(msg);
        dbus_connection_send(conn, reply, NULL);
        dbus_message_unref(reply);
        return DBUS_HANDLER_RESULT_HANDLED;
    }
    return DBUS_HANDLER_RESULT_NOT_YET_HANDLED;
}

static DBusHandlerResult handle_logind(DBusConnection *conn, DBusMessage *msg, void *user) {
    (void)user;
    if (dbus_message_is_method_call(msg, "org.freedesktop.login1.Manager", "Inhibit")) {
        const char *what = "", *who = "", *why = "", *mode = "";
        dbus_message_get_args(msg, NULL,
                              DBUS_TYPE_STRING, &what,
                              DBUS_TYPE_STRING, &who,
                              DBUS_TYPE_STRING, &why,
                              DBUS_TYPE_STRING, &mode,
                              DBUS_TYPE_INVALID);
        int fds[2];
        if (pipe2(fds, O_NONBLOCK | O_CLOEXEC) != 0) return DBUS_HANDLER_RESULT_NOT_YET_HANDLED;
        if (inhibit_read_fd >= 0) close(inhibit_read_fd);
        inhibit_read_fd = fds[0];
        inhibit_count++;
        printf("LOCK_ACQUIRED %d %s %s %llu\n", inhibit_count, what, mode, (unsigned long long)now_ms());
        fflush(stdout);

        DBusMessage *reply = dbus_message_new_method_return(msg);
        dbus_message_append_args(reply, DBUS_TYPE_UNIX_FD, &fds[1], DBUS_TYPE_INVALID);
        dbus_connection_send(conn, reply, NULL);
        dbus_connection_flush(conn);
        dbus_message_unref(reply);
        // Close our write end so read end receives POLLHUP the instant the client closes its fd.
        close(fds[1]);
        return DBUS_HANDLER_RESULT_HANDLED;
    }
    return DBUS_HANDLER_RESULT_NOT_YET_HANDLED;
}

int main(int argc, char **argv) {
    bool is_logind = (argc > 1 && strcmp(argv[1], "--mode=logind") == 0);
    DBusError err;
    dbus_error_init(&err);
    DBusConnection *conn = dbus_bus_get(DBUS_BUS_SESSION, &err);
    if (!conn || dbus_error_is_set(&err)) {
        fprintf(stderr, "mock dbus connect failed: %s\n", err.message ? err.message : "unknown");
        return 1;
    }
    dbus_connection_set_exit_on_disconnect(conn, FALSE);

    const char *name = is_logind ? "org.freedesktop.login1" : "org.freedesktop.Notifications";
    const char *path = is_logind ? "/org/freedesktop/login1" : "/org/freedesktop/Notifications";
    DBusObjectPathVTable vt = { .message_function = is_logind ? handle_logind : handle_notices };
    if (dbus_bus_request_name(conn, name, DBUS_NAME_FLAG_REPLACE_EXISTING, &err) < 0) {
        fprintf(stderr, "mock request_name failed: %s\n", err.message ? err.message : "unknown");
        return 1;
    }
    dbus_connection_register_object_path(conn, path, &vt, NULL);
    dbus_connection_flush(conn);

    printf("READY %s\n", name);
    fflush(stdout);

    int dfd = -1;
    dbus_connection_get_unix_fd(conn, &dfd);
    char inbuf[256];
    size_t inlen = 0;

    for (;;) {
        struct pollfd pfds[3];
        int n = 0;
        int stdin_ix = n; pfds[n++] = (struct pollfd){ .fd = STDIN_FILENO, .events = POLLIN };
        int dbus_ix = -1;
        if (dfd >= 0) { dbus_ix = n; pfds[n++] = (struct pollfd){ .fd = dfd, .events = POLLIN }; }
        int lock_ix = -1;
        if (inhibit_read_fd >= 0) { lock_ix = n; pfds[n++] = (struct pollfd){ .fd = inhibit_read_fd, .events = POLLIN | POLLHUP }; }

        int rc = poll(pfds, (nfds_t)n, 100);
        if (rc < 0) break;

        if (lock_ix >= 0 && (pfds[lock_ix].revents & (POLLHUP | POLLERR | POLLIN))) {
            char tmp[16];
            ssize_t r = read(inhibit_read_fd, tmp, sizeof(tmp));
            if (r <= 0) {
                close(inhibit_read_fd);
                inhibit_read_fd = -1;
                printf("LOCK_RELEASED %d %llu\n", inhibit_count, (unsigned long long)now_ms());
                fflush(stdout);
            }
        }
        if (stdin_ix >= 0 && (pfds[stdin_ix].revents & (POLLIN | POLLHUP))) {
            char ch;
            ssize_t r = read(STDIN_FILENO, &ch, 1);
            if (r <= 0) break;
            if (ch == '\n') {
                inbuf[inlen] = '\0';
                inlen = 0;
                if (!is_logind && strncmp(inbuf, "CLICK ", 6) == 0) {
                    uint32_t id = (uint32_t)strtoul(inbuf + 6, NULL, 10);
                    const char *act = "default";
                    DBusMessage *sig = dbus_message_new_signal("/org/freedesktop/Notifications", "org.freedesktop.Notifications", "ActionInvoked");
                    dbus_message_append_args(sig, DBUS_TYPE_UINT32, &id, DBUS_TYPE_STRING, &act, DBUS_TYPE_INVALID);
                    dbus_connection_send(conn, sig, NULL);
                    dbus_message_unref(sig);
                    dbus_connection_flush(conn);
                } else if (is_logind && strncmp(inbuf, "SLEEP ", 6) == 0) {
                    dbus_bool_t start = (inbuf[6] == '1') ? TRUE : FALSE;
                    DBusMessage *sig = dbus_message_new_signal("/org/freedesktop/login1", "org.freedesktop.login1.Manager", "PrepareForSleep");
                    dbus_message_append_args(sig, DBUS_TYPE_BOOLEAN, &start, DBUS_TYPE_INVALID);
                    dbus_connection_send(conn, sig, NULL);
                    dbus_message_unref(sig);
                    dbus_connection_flush(conn);
                    printf("SLEEP_SENT %d %llu\n", start ? 1 : 0, (unsigned long long)now_ms());
                    fflush(stdout);
                } else if (strcmp(inbuf, "QUIT") == 0) {
                    break;
                }
            } else if (inlen + 1 < sizeof(inbuf)) {
                inbuf[inlen++] = ch;
            }
        }
        (void)dbus_ix;
        dbus_connection_read_write(conn, 0);
        while (dbus_connection_dispatch(conn) == DBUS_DISPATCH_DATA_REMAINS) {}
        dbus_connection_flush(conn);
    }

    if (inhibit_read_fd >= 0) close(inhibit_read_fd);
    dbus_connection_unref(conn);
    return 0;
}

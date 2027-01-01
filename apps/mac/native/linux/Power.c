// Linux sleep & wake over systemd-logind D-Bus (org.freedesktop.login1.Manager).
// Takes a "delay" sleep inhibitor lock so PrepareForSleep(true) lets the core tell helmd
// `power.sleeping` (up to 2 seconds) before closing the lock fd, then re-acquires the lock
// and sends `power.woke` on PrepareForSleep(false).
//
// Test builds can point HELM_LOGIND_BUS_ADDRESS at a private D-Bus running a fake login1 service.
#define _GNU_SOURCE
#include "HelmLinux.h"

#include <pthread.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>
#include <unistd.h>

static pthread_mutex_t pwr_mu = PTHREAD_MUTEX_INITIALIZER;
static DBusConnection *sys_bus = NULL;
static bool            sys_bus_private = false;
static int             sys_fd = -1;
static int             inhibit_fd = -1;
static bool            waiting_sleep = false;
static uint64_t        sleep_deadline_ms = 0;
static bool            told_pending = false;

static uint64_t mono_ms(void) {
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return (uint64_t)ts.tv_sec * 1000ULL + (uint64_t)(ts.tv_nsec / 1000000L);
}

static void release_lock_locked(void) {
    if (inhibit_fd >= 0) {
        close(inhibit_fd);
        inhibit_fd = -1;
    }
    waiting_sleep = false;
    sleep_deadline_ms = 0;
    told_pending = false;
}

static void on_inhibit_reply(DBusPendingCall *pc, void *user) {
    (void)user;
    DBusMessage *reply = dbus_pending_call_steal_reply(pc);
    if (reply) {
        int fd = -1;
        if (dbus_message_get_type(reply) == DBUS_MESSAGE_TYPE_METHOD_RETURN &&
            dbus_message_get_args(reply, NULL, DBUS_TYPE_UNIX_FD, &fd, DBUS_TYPE_INVALID) && fd >= 0) {
            pthread_mutex_lock(&pwr_mu);
            if (inhibit_fd >= 0) close(inhibit_fd);
            inhibit_fd = fd;
            pthread_mutex_unlock(&pwr_mu);
        }
        dbus_message_unref(reply);
    }
    dbus_pending_call_unref(pc);
}

static void acquire_delay_lock(DBusConnection *conn) {
    if (!conn) return;
    DBusMessage *call = dbus_message_new_method_call(
        "org.freedesktop.login1", "/org/freedesktop/login1",
        "org.freedesktop.login1.Manager", "Inhibit");
    if (!call) return;
    const char *what = "sleep";
    const char *who = "Helm";
    const char *why = "Tell Helm engine before suspend";
    const char *mode = "delay";
    dbus_message_append_args(call,
                             DBUS_TYPE_STRING, &what,
                             DBUS_TYPE_STRING, &who,
                             DBUS_TYPE_STRING, &why,
                             DBUS_TYPE_STRING, &mode,
                             DBUS_TYPE_INVALID);
    DBusPendingCall *pc = NULL;
    if (dbus_connection_send_with_reply(conn, call, &pc, 5000) && pc) {
        dbus_pending_call_set_notify(pc, on_inhibit_reply, NULL, NULL);
    }
    dbus_message_unref(call);
    dbus_connection_flush(conn);
}

static DBusHandlerResult logind_filter(DBusConnection *conn, DBusMessage *msg, void *user) {
    (void)user;
    if (dbus_message_is_signal(msg, "org.freedesktop.login1.Manager", "PrepareForSleep")) {
        dbus_bool_t starting = FALSE;
        if (dbus_message_get_args(msg, NULL, DBUS_TYPE_BOOLEAN, &starting, DBUS_TYPE_INVALID)) {
            if (starting) {
                pthread_mutex_lock(&pwr_mu);
                waiting_sleep = true;
                sleep_deadline_ms = mono_ms() + 2000ULL;
                told_pending = false;
                pthread_mutex_unlock(&pwr_mu);
                HelmLinuxPost("power", "sleep", "");
            } else {
                pthread_mutex_lock(&pwr_mu);
                release_lock_locked();
                pthread_mutex_unlock(&pwr_mu);
                acquire_delay_lock(conn);
                HelmLinuxPost("power", "wake", "");
            }
        }
        return DBUS_HANDLER_RESULT_HANDLED;
    }
    return DBUS_HANDLER_RESULT_NOT_YET_HANDLED;
}

void HelmLinuxPowerStart(void) {
    DBusError err;
    dbus_error_init(&err);

    const char *custom = !HelmLinuxIsReleased() ? getenv("HELM_LOGIND_BUS_ADDRESS") : NULL;
    if (custom && *custom) {
        sys_bus = dbus_connection_open_private(custom, &err);
        if (sys_bus && !dbus_error_is_set(&err) && dbus_bus_register(sys_bus, &err)) {
            sys_bus_private = true;
        } else {
            if (sys_bus) { dbus_connection_close(sys_bus); dbus_connection_unref(sys_bus); sys_bus = NULL; }
            dbus_error_free(&err);
            return;
        }
    } else {
        sys_bus = dbus_bus_get(DBUS_BUS_SYSTEM, &err);
        if (!sys_bus || dbus_error_is_set(&err)) {
            dbus_error_free(&err);
            sys_bus = NULL;
            return;
        }
        sys_bus_private = false;
    }
    dbus_connection_set_exit_on_disconnect(sys_bus, FALSE);
    dbus_bus_add_match(sys_bus, "type='signal',interface='org.freedesktop.login1.Manager',member='PrepareForSleep'", &err);
    dbus_error_free(&err);
    dbus_connection_add_filter(sys_bus, logind_filter, NULL, NULL);
    dbus_connection_get_unix_fd(sys_bus, &sys_fd);
    acquire_delay_lock(sys_bus);
}

void HelmLinuxPowerStop(void) {
    pthread_mutex_lock(&pwr_mu);
    release_lock_locked();
    pthread_mutex_unlock(&pwr_mu);
    if (sys_bus) {
        dbus_connection_remove_filter(sys_bus, logind_filter, NULL);
        if (sys_bus_private) dbus_connection_close(sys_bus);
        dbus_connection_unref(sys_bus);
        sys_bus = NULL;
    }
    sys_fd = -1;
}

int HelmLinuxPowerFd(void) { return sys_fd; }

void HelmLinuxPowerPump(void) {
    pthread_mutex_lock(&pwr_mu);
    if (waiting_sleep && (told_pending || (sleep_deadline_ms > 0 && mono_ms() >= sleep_deadline_ms))) {
        release_lock_locked();
    }
    pthread_mutex_unlock(&pwr_mu);

    if (!sys_bus) return;
    dbus_connection_read_write(sys_bus, 0);
    while (dbus_connection_dispatch(sys_bus) == DBUS_DISPATCH_DATA_REMAINS) {}
    dbus_connection_flush(sys_bus);
}

void helm_power_told(void) {
    pthread_mutex_lock(&pwr_mu);
    if (waiting_sleep) {
        told_pending = true;
        // Release immediately on the calling thread too so suspend doesn't wait a poll tick.
        release_lock_locked();
    }
    pthread_mutex_unlock(&pwr_mu);
    HelmLinuxWake();
}

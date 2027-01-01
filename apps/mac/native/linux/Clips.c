// Linux screen/camera/audio clip capture (`helm_clips_*` capture symbols) and portal screenshots:
//   - XDG Desktop Portal `org.freedesktop.portal.ScreenCast` (CreateSession -> SelectSources -> Start -> OpenPipeWireRemote)
//   - PipeWire video/audio recording via `gst-launch-1.0` (`pipewiresrc fd=... path=... ! x264enc ! mp4mux`)
//     with X11 `ffmpeg -f x11grab` fallback and `HELM_TEST_CLIP_SRC=lavfi` headless CI mode
//   - V4L2 `/dev/video*` camera enumeration via `VIDIOC_QUERYCAP` (pure kernel ioctl)
//   - `org.freedesktop.portal.Screenshot` + `grim` (wlroots/Hyprland/Sway) screenshot helper for Ask Helm
#define _GNU_SOURCE
#include "HelmLinux.h"

#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <linux/videodev2.h>
#include <pthread.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/ioctl.h>
#include <sys/stat.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>

// --- Permissions & source/device enumeration ----------------------------------------------------------------------------

int32_t helm_clips_right(const uint8_t *kind, size_t len) {
    (void)kind; (void)len;
    // Wayland portals ask when recording opens; no pre-use TCC prompt on Linux.
    return 1;
}

void helm_clips_allow(const uint8_t *kind, size_t len) {
    char k[64] = "";
    if (len < sizeof(k)) { memcpy(k, kind, len); k[len] = '\0'; }
    HelmLinuxPost("clips", "allowed", k);
}

static size_t enum_v4l2_cams(char *out, size_t cap) {
    size_t used = (size_t)snprintf(out, cap, "[");
    int count = 0;
    for (int i = 0; i < 16 && count < 8; i++) {
        char dev[32];
        snprintf(dev, sizeof(dev), "/dev/video%d", i);
        int fd = open(dev, O_RDONLY | O_NONBLOCK | O_CLOEXEC);
        if (fd < 0) continue;
        struct v4l2_capability vcap;
        memset(&vcap, 0, sizeof(vcap));
        if (ioctl(fd, VIDIOC_QUERYCAP, &vcap) == 0 && (vcap.device_caps & V4L2_CAP_VIDEO_CAPTURE)) {
            if (count > 0 && used + 2 < cap) out[used++] = ',';
            used += (size_t)snprintf(out + used, cap - used, "{\"id\":\"%s\",\"name\":\"%s\"}", dev, (const char *)vcap.card);
            count++;
        }
        close(fd);
    }
    used += (size_t)snprintf(out + used, cap - used, "]");
    return used;
}

void helm_clips_look(void) {
    int x = 0, y = 0, w = 1280, h = 720;
    HelmLinuxUiPrimaryMonitor(&x, &y, &w, &h);
    char mics[4096] = "[]", cams[2048] = "[]";
    HelmLinuxEnumerateMics(mics, sizeof(mics), true);
    enum_v4l2_cams(cams, sizeof(cams));

    const char *wl = getenv("WAYLAND_DISPLAY");
    const char *src_id = (wl && *wl) ? "portal" : "x11";
    const char *src_name = (wl && *wl) ? "Screen or Window (Desktop Portal)" : "Primary Display";

    char json[8192];
    snprintf(json, sizeof(json),
             "{\"screen\":true,\"sources\":[{\"id\":\"%s\",\"name\":\"%s\",\"screen\":true,\"w\":%d,\"h\":%d}],\"mics\":%s,\"cams\":%s}",
             src_id, src_name, w, h, mics, cams);
    HelmLinuxPost("clips", "seen", json);
}

// --- ScreenCast portal D-Bus flow ---------------------------------------------------------------------------------------

static void sc_dict_str(DBusMessageIter *dict, const char *k, const char *v) {
    DBusMessageIter e, var;
    dbus_message_iter_open_container(dict, DBUS_TYPE_DICT_ENTRY, NULL, &e);
    dbus_message_iter_append_basic(&e, DBUS_TYPE_STRING, &k);
    dbus_message_iter_open_container(&e, DBUS_TYPE_VARIANT, "s", &var);
    dbus_message_iter_append_basic(&var, DBUS_TYPE_STRING, &v);
    dbus_message_iter_close_container(&e, &var);
    dbus_message_iter_close_container(dict, &e);
}

static void sc_dict_u32(DBusMessageIter *dict, const char *k, dbus_uint32_t v) {
    DBusMessageIter e, var;
    dbus_message_iter_open_container(dict, DBUS_TYPE_DICT_ENTRY, NULL, &e);
    dbus_message_iter_append_basic(&e, DBUS_TYPE_STRING, &k);
    dbus_message_iter_open_container(&e, DBUS_TYPE_VARIANT, "u", &var);
    dbus_message_iter_append_basic(&var, DBUS_TYPE_UINT32, &v);
    dbus_message_iter_close_container(&e, &var);
    dbus_message_iter_close_container(dict, &e);
}

static void sc_dict_bool(DBusMessageIter *dict, const char *k, dbus_bool_t v) {
    DBusMessageIter e, var;
    dbus_message_iter_open_container(dict, DBUS_TYPE_DICT_ENTRY, NULL, &e);
    dbus_message_iter_append_basic(&e, DBUS_TYPE_STRING, &k);
    dbus_message_iter_open_container(&e, DBUS_TYPE_VARIANT, "b", &var);
    dbus_message_iter_append_basic(&var, DBUS_TYPE_BOOLEAN, &v);
    dbus_message_iter_close_container(&e, &var);
    dbus_message_iter_close_container(dict, &e);
}

typedef struct PortalResp {
    bool          ok;
    char          session[256];
    char          uri[512];
    uint32_t      pw_node;
    int           w;
    int           h;
} PortalResp;

static PortalResp wait_portal_req(DBusConnection *c, const char *req_path, int timeout_ms) {
    PortalResp out;
    memset(&out, 0, sizeof(out));

    int steps = timeout_ms / 50;
    for (int i = 0; i < steps; i++) {
        DBusMessage *m;
        while ((m = dbus_connection_pop_message(c)) != NULL) {
            bool matched = dbus_message_is_signal(m, "org.freedesktop.portal.Request", "Response") &&
                           dbus_message_get_path(m) && strcmp(dbus_message_get_path(m), req_path) == 0;
            if (matched) {
                DBusMessageIter it;
                if (dbus_message_iter_init(m, &it) && dbus_message_iter_get_arg_type(&it) == DBUS_TYPE_UINT32) {
                    dbus_uint32_t code = 1;
                    dbus_message_iter_get_basic(&it, &code);
                    out.ok = (code == 0);
                    if (out.ok && dbus_message_iter_next(&it) && dbus_message_iter_get_arg_type(&it) == DBUS_TYPE_ARRAY) {
                        DBusMessageIter arr;
                        dbus_message_iter_recurse(&it, &arr);
                        while (dbus_message_iter_get_arg_type(&arr) == DBUS_TYPE_DICT_ENTRY) {
                            DBusMessageIter ent, var;
                            const char *key = NULL;
                            dbus_message_iter_recurse(&arr, &ent);
                            dbus_message_iter_get_basic(&ent, &key);
                            if (key && dbus_message_iter_next(&ent)) {
                                dbus_message_iter_recurse(&ent, &var);
                                int vt = dbus_message_iter_get_arg_type(&var);
                                if (strcmp(key, "session_handle") == 0 && (vt == DBUS_TYPE_STRING || vt == DBUS_TYPE_OBJECT_PATH)) {
                                    const char *v = NULL; dbus_message_iter_get_basic(&var, &v);
                                    if (v) snprintf(out.session, sizeof(out.session), "%s", v);
                                } else if (strcmp(key, "uri") == 0 && vt == DBUS_TYPE_STRING) {
                                    const char *v = NULL; dbus_message_iter_get_basic(&var, &v);
                                    if (v) snprintf(out.uri, sizeof(out.uri), "%s", v);
                                } else if (strcmp(key, "streams") == 0 && vt == DBUS_TYPE_ARRAY) {
                                    // a(ua{sv})
                                    DBusMessageIter sarr;
                                    dbus_message_iter_recurse(&var, &sarr);
                                    if (dbus_message_iter_get_arg_type(&sarr) == DBUS_TYPE_STRUCT) {
                                        DBusMessageIter sst;
                                        dbus_message_iter_recurse(&sarr, &sst);
                                        if (dbus_message_iter_get_arg_type(&sst) == DBUS_TYPE_UINT32) {
                                            dbus_uint32_t nid = 0;
                                            dbus_message_iter_get_basic(&sst, &nid);
                                            out.pw_node = nid;
                                        }
                                        if (dbus_message_iter_next(&sst) && dbus_message_iter_get_arg_type(&sst) == DBUS_TYPE_ARRAY) {
                                            DBusMessageIter props;
                                            dbus_message_iter_recurse(&sst, &props);
                                            while (dbus_message_iter_get_arg_type(&props) == DBUS_TYPE_DICT_ENTRY) {
                                                DBusMessageIter pe, pv;
                                                const char *pk = NULL;
                                                dbus_message_iter_recurse(&props, &pe);
                                                dbus_message_iter_get_basic(&pe, &pk);
                                                if (pk && strcmp(pk, "size") == 0 && dbus_message_iter_next(&pe)) {
                                                    dbus_message_iter_recurse(&pe, &pv);
                                                    if (dbus_message_iter_get_arg_type(&pv) == DBUS_TYPE_STRUCT) {
                                                        DBusMessageIter sz;
                                                        dbus_message_iter_recurse(&pv, &sz);
                                                        dbus_int32_t sw = 0, sh = 0;
                                                        if (dbus_message_iter_get_arg_type(&sz) == DBUS_TYPE_INT32) dbus_message_iter_get_basic(&sz, &sw);
                                                        if (dbus_message_iter_next(&sz) && dbus_message_iter_get_arg_type(&sz) == DBUS_TYPE_INT32) dbus_message_iter_get_basic(&sz, &sh);
                                                        out.w = sw; out.h = sh;
                                                    }
                                                }
                                                dbus_message_iter_next(&props);
                                            }
                                        }
                                    }
                                }
                            }
                            dbus_message_iter_next(&arr);
                        }
                    }
                }
                dbus_message_unref(m);
                return out;
            }
            dbus_message_unref(m);
        }
        dbus_connection_read_write(c, 50);
    }
    return out;
}

static bool portal_call_request(DBusConnection *c, DBusMessage *m, int timeout_ms, PortalResp *out) {
    DBusError err;
    dbus_error_init(&err);
    DBusMessage *r = dbus_connection_send_with_reply_and_block(c, m, 3000, &err);
    dbus_message_unref(m);
    if (!r) {
        if (dbus_error_is_set(&err)) dbus_error_free(&err);
        return false;
    }
    const char *req_path = NULL;
    if (!dbus_message_get_args(r, NULL, DBUS_TYPE_OBJECT_PATH, &req_path, DBUS_TYPE_INVALID) || !req_path) {
        dbus_message_unref(r);
        return false;
    }
    char copy[256];
    snprintf(copy, sizeof(copy), "%s", req_path);
    dbus_message_unref(r);
    *out = wait_portal_req(c, copy, timeout_ms);
    return out->ok;
}

// --- Active recording state ---------------------------------------------------------------------------------------------

static pthread_mutex_t rec_mu = PTHREAD_MUTEX_INITIALIZER;
static char            rec_id[128] = "";
static char            rec_source[64] = "";
static bool            rec_mic = false;
static char            rec_mic_id[128] = "";
static int             rec_w = 1280, rec_h = 720;
static uint32_t        rec_pw_node = 0;
static int             rec_pw_fd = -1;
static char            rec_portal_session[256] = "";
static char            rec_video_path[PATH_MAX] = "";
static char            rec_thumb_path[PATH_MAX] = "";
static pid_t           rec_pid = -1;
static pthread_t       rec_thr;
static bool            rec_running = false;
static volatile bool   rec_stop_flag = false;
static volatile bool   rec_paused = false;
static unsigned int    sc_tok = 0;

static void close_portal_session(void) {
    if (rec_pw_fd >= 0) { close(rec_pw_fd); rec_pw_fd = -1; }
    if (!rec_portal_session[0]) return;
    const char *addr = getenv("DBUS_SESSION_BUS_ADDRESS");
    if (addr && *addr) {
        DBusError err;
        dbus_error_init(&err);
        DBusConnection *c = dbus_connection_open_private(addr, &err);
        if (c && dbus_bus_register(c, &err)) {
            DBusMessage *m = dbus_message_new_method_call("org.freedesktop.portal.Desktop", rec_portal_session,
                                                          "org.freedesktop.portal.Session", "Close");
            if (m) { dbus_connection_send(c, m, NULL); dbus_connection_flush(c); dbus_message_unref(m); }
        }
        if (dbus_error_is_set(&err)) dbus_error_free(&err);
        if (c) { dbus_connection_close(c); dbus_connection_unref(c); }
    }
    rec_portal_session[0] = '\0';
    rec_pw_node = 0;
}

static bool open_screencast_portal(int *w_out, int *h_out, char *err_out, size_t err_cap) {
    const char *addr = getenv("DBUS_SESSION_BUS_ADDRESS");
    if (!addr || !*addr) { snprintf(err_out, err_cap, "No session D-Bus for ScreenCast portal"); return false; }

    DBusError err;
    dbus_error_init(&err);
    DBusConnection *c = dbus_connection_open_private(addr, &err);
    if (!c || !dbus_bus_register(c, &err)) {
        snprintf(err_out, err_cap, "Could not connect to session D-Bus");
        if (dbus_error_is_set(&err)) dbus_error_free(&err);
        if (c) { dbus_connection_close(c); dbus_connection_unref(c); }
        return false;
    }

    // Subscribe BEFORE sending CreateSession/SelectSources/Start so fast Response signals are never missed.
    dbus_bus_add_match(c, "type='signal',interface='org.freedesktop.portal.Request',member='Response'", NULL);
    dbus_connection_flush(c);

    char tok[64], stok[64];
    PortalResp resp;

    // 1. CreateSession
    DBusMessage *m1 = dbus_message_new_method_call("org.freedesktop.portal.Desktop", "/org/freedesktop/portal/desktop",
                                                   "org.freedesktop.portal.ScreenCast", "CreateSession");
    DBusMessageIter it, dict;
    dbus_message_iter_init_append(m1, &it);
    dbus_message_iter_open_container(&it, DBUS_TYPE_ARRAY, "{sv}", &dict);
    snprintf(tok, sizeof(tok), "helm_sc1_%u_%d", ++sc_tok, (int)getpid());
    snprintf(stok, sizeof(stok), "helm_sc_sess_%u_%d", sc_tok, (int)getpid());
    sc_dict_str(&dict, "handle_token", tok);
    sc_dict_str(&dict, "session_handle_token", stok);
    dbus_message_iter_close_container(&it, &dict);
    if (!portal_call_request(c, m1, 5000, &resp) || !resp.session[0]) {
        snprintf(err_out, err_cap, "ScreenCast portal is unavailable (install xdg-desktop-portal-hyprland)");
        dbus_connection_close(c); dbus_connection_unref(c);
        return false;
    }
    snprintf(rec_portal_session, sizeof(rec_portal_session), "%s", resp.session);

    // 2. SelectSources (monitor + window, embedded cursor)
    DBusMessage *m2 = dbus_message_new_method_call("org.freedesktop.portal.Desktop", "/org/freedesktop/portal/desktop",
                                                   "org.freedesktop.portal.ScreenCast", "SelectSources");
    const char *sess = rec_portal_session;
    dbus_message_iter_init_append(m2, &it);
    dbus_message_iter_append_basic(&it, DBUS_TYPE_OBJECT_PATH, &sess);
    dbus_message_iter_open_container(&it, DBUS_TYPE_ARRAY, "{sv}", &dict);
    snprintf(tok, sizeof(tok), "helm_sc2_%u_%d", ++sc_tok, (int)getpid());
    sc_dict_str(&dict, "handle_token", tok);
    sc_dict_u32(&dict, "types", 1 | 2); // MONITOR | WINDOW
    sc_dict_bool(&dict, "multiple", FALSE);
    sc_dict_u32(&dict, "cursor_mode", 2); // EMBEDDED
    dbus_message_iter_close_container(&it, &dict);
    if (!portal_call_request(c, m2, 5000, &resp)) {
        snprintf(err_out, err_cap, "ScreenCast source selection failed");
        dbus_connection_close(c); dbus_connection_unref(c);
        close_portal_session();
        return false;
    }

    // 3. Start (user picks monitor/window in Hyprland/GNOME/KDE portal picker)
    DBusMessage *m3 = dbus_message_new_method_call("org.freedesktop.portal.Desktop", "/org/freedesktop/portal/desktop",
                                                   "org.freedesktop.portal.ScreenCast", "Start");
    const char *parent = "";
    dbus_message_iter_init_append(m3, &it);
    dbus_message_iter_append_basic(&it, DBUS_TYPE_OBJECT_PATH, &sess);
    dbus_message_iter_append_basic(&it, DBUS_TYPE_STRING, &parent);
    dbus_message_iter_open_container(&it, DBUS_TYPE_ARRAY, "{sv}", &dict);
    snprintf(tok, sizeof(tok), "helm_sc3_%u_%d", ++sc_tok, (int)getpid());
    sc_dict_str(&dict, "handle_token", tok);
    dbus_message_iter_close_container(&it, &dict);
    if (!portal_call_request(c, m3, 45000, &resp) || resp.pw_node == 0) {
        snprintf(err_out, err_cap, "Screen sharing was cancelled");
        dbus_connection_close(c); dbus_connection_unref(c);
        close_portal_session();
        return false;
    }
    rec_pw_node = resp.pw_node;
    if (resp.w > 0 && resp.h > 0) { *w_out = resp.w; *h_out = resp.h; }

    // 4. OpenPipeWireRemote -> unix fd
    DBusMessage *m4 = dbus_message_new_method_call("org.freedesktop.portal.Desktop", "/org/freedesktop/portal/desktop",
                                                   "org.freedesktop.portal.ScreenCast", "OpenPipeWireRemote");
    dbus_message_iter_init_append(m4, &it);
    dbus_message_iter_append_basic(&it, DBUS_TYPE_OBJECT_PATH, &sess);
    dbus_message_iter_open_container(&it, DBUS_TYPE_ARRAY, "{sv}", &dict);
    dbus_message_iter_close_container(&it, &dict);
    DBusMessage *r4 = dbus_connection_send_with_reply_and_block(c, m4, 3000, &err);
    dbus_message_unref(m4);
    if (r4) {
        int fd = -1;
        if (dbus_message_get_args(r4, NULL, DBUS_TYPE_UNIX_FD, &fd, DBUS_TYPE_INVALID) && fd >= 0) {
            rec_pw_fd = fd;
        }
        dbus_message_unref(r4);
    }
    if (dbus_error_is_set(&err)) dbus_error_free(&err);

    dbus_connection_close(c);
    dbus_connection_unref(c);
    return true;
}

typedef struct OpenArg {
    char *json;
    size_t len;
} OpenArg;

static void *open_thread(void *raw) {
    OpenArg *a = (OpenArg *)raw;
    char id[128] = "", source[64] = "", mic_id[128] = "";
    HelmJsonFieldStr(a->json, a->len, "id", id, sizeof(id));
    HelmJsonFieldStr(a->json, a->len, "source", source, sizeof(source));
    HelmJsonFieldStr(a->json, a->len, "micId", mic_id, sizeof(mic_id));
    bool mic = HelmJsonFieldBool(a->json, a->len, "mic", false);
    int x = 0, y = 0, w = 1280, h = 720;
    HelmLinuxUiPrimaryMonitor(&x, &y, &w, &h);
    free(a->json);
    free(a);

    pthread_mutex_lock(&rec_mu);
    close_portal_session();
    snprintf(rec_id, sizeof(rec_id), "%s", id);
    snprintf(rec_source, sizeof(rec_source), "%s", source);
    rec_mic = mic;
    snprintf(rec_mic_id, sizeof(rec_mic_id), "%s", mic_id);
    rec_w = w; rec_h = h;
    pthread_mutex_unlock(&rec_mu);

    const char *test_src = !HelmLinuxIsReleased() ? getenv("HELM_TEST_CLIP_SRC") : NULL;
    if (strcmp(source, "portal") == 0) {
        char why[256] = "";
        if (!open_screencast_portal(&w, &h, why, sizeof(why))) {
            // If running CI without a real portal AND HELM_TEST_CLIP_SRC is explicitly set, allow fallback only in tests.
            if (!test_src || !*test_src) {
                char msg[512];
                snprintf(msg, sizeof(msg), "{\"id\":\"%s\",\"why\":\"%s\"}", id, why);
                HelmLinuxPost("clips", "broken", msg);
                return NULL;
            }
        }
    }

    // Ensure even dimensions for H.264.
    w &= ~1; h &= ~1;
    if (w < 64) w = 1280;
    if (h < 64) h = 720;
    pthread_mutex_lock(&rec_mu);
    rec_w = w; rec_h = h;
    pthread_mutex_unlock(&rec_mu);

    char msg[512];
    snprintf(msg, sizeof(msg),
             "{\"id\":\"%s\",\"w\":%d,\"h\":%d,\"area\":{\"x\":%d,\"y\":%d,\"w\":%d,\"h\":%d},\"silent\":false}",
             id, w, h, x, y, w, h);
    HelmLinuxPost("clips", "opened", msg);
    return NULL;
}

void helm_clips_open(const uint8_t *json, size_t len) {
    OpenArg *a = malloc(sizeof(OpenArg));
    if (!a) return;
    a->json = malloc(len + 1);
    if (!a->json) { free(a); return; }
    if (len) memcpy(a->json, json, len);
    a->json[len] = '\0';
    a->len = len;
    pthread_t t;
    if (pthread_create(&t, NULL, open_thread, a) == 0) pthread_detach(t);
    else { free(a->json); free(a); }
}

// --- Roll / Pause / Stop / Remake ---------------------------------------------------------------------------------------

static uint64_t now_mono_ms(void) {
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return (uint64_t)ts.tv_sec * 1000ULL + (uint64_t)(ts.tv_nsec / 1000000L);
}

static uint64_t file_bytes(const char *path) {
    struct stat st;
    return (path && path[0] && stat(path, &st) == 0) ? (uint64_t)st.st_size : 0;
}

static void generate_thumb(const char *video, const char *thumb) {
    if (!video || !*video || !thumb || !*thumb) return;
    char ff[PATH_MAX] = "";
    if (!HelmLinuxFindExecutable("ffmpeg", ff, sizeof(ff))) return;
    pid_t p = fork();
    if (p == 0) {
        int devnull = open("/dev/null", O_RDWR);
        if (devnull >= 0) { dup2(devnull, STDIN_FILENO); dup2(devnull, STDOUT_FILENO); dup2(devnull, STDERR_FILENO); if (devnull > 2) close(devnull); }
        char *argv[] = { ff, "-y", "-v", "error", "-i", (char *)video, "-frames:v", "1", (char *)thumb, NULL };
        execv(ff, argv);
        _exit(127);
    }
    if (p > 0) { int st = 0; waitpid(p, &st, 0); }
}

static void *roll_thread(void *arg) {
    (void)arg;
    uint64_t started = now_mono_ms();
    uint64_t last_piece = started;

    char gst[PATH_MAX] = "", ff[PATH_MAX] = "";
    const char *test_src = !HelmLinuxIsReleased() ? getenv("HELM_TEST_CLIP_SRC") : NULL;
    bool use_gst = (!test_src || !*test_src) && rec_pw_node > 0 && rec_pw_fd >= 0 &&
                   HelmLinuxFindExecutable("gst-launch-1.0", gst, sizeof(gst));
    bool has_ff = HelmLinuxFindExecutable("ffmpeg", ff, sizeof(ff));

    pid_t pid = -1;
    if (use_gst || has_ff) {
        pid = fork();
        if (pid == 0) {
            int devnull = open("/dev/null", O_RDWR);
            if (devnull >= 0) { dup2(devnull, STDIN_FILENO); dup2(devnull, STDOUT_FILENO); dup2(devnull, STDERR_FILENO); if (devnull > 2) close(devnull); }
            if (use_gst) {
                // Keep rec_pw_fd open across exec for pipewiresrc fd=<n>.
                fcntl(rec_pw_fd, F_SETFD, 0);
                char fd_arg[32], path_arg[32], sink_arg[PATH_MAX + 16];
                snprintf(fd_arg, sizeof(fd_arg), "fd=%d", rec_pw_fd);
                snprintf(path_arg, sizeof(path_arg), "path=%u", rec_pw_node);
                snprintf(sink_arg, sizeof(sink_arg), "location=%s", rec_video_path);
                char *argv[] = {
                    gst, "-e",
                    "pipewiresrc", fd_arg, path_arg, "do-timestamp=true", "!",
                    "videoconvert", "!", "x264enc", "tune=zerolatency", "bitrate=2800", "!",
                    "h264parse", "!", "mp4mux", "faststart=true", "!",
                    "filesink", sink_arg, NULL
                };
                execv(gst, argv);
            } else if (test_src && strcmp(test_src, "lavfi") == 0) {
                char size_arg[64];
                snprintf(size_arg, sizeof(size_arg), "color=c=0x1e1e2e:s=%dx%d:r=15", rec_w, rec_h);
                char *argv[] = {
                    ff, "-y", "-v", "error",
                    "-f", "lavfi", "-i", size_arg,
                    "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p",
                    "-movflags", "+faststart", rec_video_path, NULL
                };
                execv(ff, argv);
            } else {
                // X11 x11grab fallback.
                const char *dpy = getenv("DISPLAY");
                char size_arg[64];
                snprintf(size_arg, sizeof(size_arg), "%dx%d", rec_w, rec_h);
                char *argv[] = {
                    ff, "-y", "-v", "error",
                    "-video_size", size_arg, "-framerate", "30",
                    "-f", "x11grab", "-i", (char *)(dpy && *dpy ? dpy : ":0.0"),
                    "-c:v", "libx264", "-preset", "veryfast", "-pix_fmt", "yuv420p",
                    "-movflags", "+faststart", rec_video_path, NULL
                };
                execv(ff, argv);
            }
            _exit(127);
        }
    }
    rec_pid = pid;

    while (!rec_stop_flag) {
        usleep(250000);
        if (rec_stop_flag) break;
        if (pid > 0) {
            int st = 0;
            if (waitpid(pid, &st, WNOHANG) == pid) {
                pid = -1;
                rec_pid = -1;
                break;
            }
        }
        uint64_t elapsed = now_mono_ms() - started;
        if (!rec_paused) {
            char tick[192];
            snprintf(tick, sizeof(tick), "{\"id\":\"%s\",\"ms\":%llu,\"level\":0}", rec_id, (unsigned long long)elapsed);
            HelmLinuxPost("clips", "tick", tick);
            if (now_mono_ms() - last_piece >= 2000) {
                last_piece = now_mono_ms();
                char piece[256];
                snprintf(piece, sizeof(piece), "{\"id\":\"%s\",\"ms\":%llu,\"bytes\":%llu}",
                         rec_id, (unsigned long long)elapsed, (unsigned long long)file_bytes(rec_video_path));
                HelmLinuxPost("clips", "piece", piece);
            }
        }
    }

    if (pid > 0) {
        kill(pid, SIGINT);
        for (int i = 0; i < 40; i++) {
            int st = 0;
            if (waitpid(pid, &st, WNOHANG) == pid) { pid = -1; break; }
            usleep(100000);
        }
        if (pid > 0) { kill(pid, SIGKILL); int st = 0; waitpid(pid, &st, 0); }
        rec_pid = -1;
    }

    uint64_t elapsed = now_mono_ms() - started;
    if (elapsed == 0) elapsed = 100;
    generate_thumb(rec_video_path, rec_thumb_path);
    uint64_t bytes = file_bytes(rec_video_path);
    close_portal_session();

    char stopped[256];
    snprintf(stopped, sizeof(stopped), "{\"id\":\"%s\",\"ms\":%llu,\"bytes\":%llu}",
             rec_id, (unsigned long long)elapsed, (unsigned long long)bytes);
    HelmLinuxPost("clips", "stopped", stopped);
    return NULL;
}

void helm_clips_roll(const uint8_t *json, size_t len) {
    if (!json || len == 0) return;
    pthread_mutex_lock(&rec_mu);
    HelmJsonFieldStr((const char *)json, len, "video", rec_video_path, sizeof(rec_video_path));
    HelmJsonFieldStr((const char *)json, len, "picture", rec_thumb_path, sizeof(rec_thumb_path));
    rec_stop_flag = false;
    rec_paused = false;
    if (pthread_create(&rec_thr, NULL, roll_thread, NULL) == 0) rec_running = true;
    pthread_mutex_unlock(&rec_mu);
}

void helm_clips_pause(int32_t on) {
    rec_paused = (on != 0);
    if (rec_pid > 0) kill(rec_pid, on ? SIGSTOP : SIGCONT);
}

void helm_clips_stop(int32_t save) {
    (void)save;
    if (rec_running) {
        if (rec_paused && rec_pid > 0) kill(rec_pid, SIGCONT);
        rec_stop_flag = true;
        pthread_join(rec_thr, NULL);
        rec_running = false;
    } else {
        close_portal_session();
    }
}

int32_t helm_clips_remake(const uint8_t *from, size_t from_len, const uint8_t *to, size_t to_len, uint64_t start_ms, uint64_t end_ms) {
    char src[PATH_MAX], dst[PATH_MAX], ff[PATH_MAX] = "";
    if (from_len == 0 || from_len >= sizeof(src) || to_len == 0 || to_len >= sizeof(dst)) return 0;
    memcpy(src, from, from_len); src[from_len] = '\0';
    memcpy(dst, to, to_len); dst[to_len] = '\0';
    if (!HelmLinuxFindExecutable("ffmpeg", ff, sizeof(ff))) return 0;

    char ss[32], to_s[32];
    snprintf(ss, sizeof(ss), "%.3f", (double)start_ms / 1000.0);
    snprintf(to_s, sizeof(to_s), "%.3f", (double)end_ms / 1000.0);
    pid_t p = fork();
    if (p == 0) {
        int devnull = open("/dev/null", O_RDWR);
        if (devnull >= 0) { dup2(devnull, STDIN_FILENO); dup2(devnull, STDOUT_FILENO); dup2(devnull, STDERR_FILENO); if (devnull > 2) close(devnull); }
        if (end_ms > start_ms) {
            char *argv[] = { ff, "-y", "-v", "error", "-ss", ss, "-to", to_s, "-i", src, "-c", "copy", "-movflags", "+faststart", dst, NULL };
            execv(ff, argv);
        } else {
            char *argv[] = { ff, "-y", "-v", "error", "-i", src, "-c", "copy", "-movflags", "+faststart", dst, NULL };
            execv(ff, argv);
        }
        _exit(127);
    }
    if (p < 0) return 0;
    int st = 0;
    return (waitpid(p, &st, 0) > 0 && WIFEXITED(st) && WEXITSTATUS(st) == 0) ? 1 : 0;
}

// --- Ask Helm screenshot helper (`org.freedesktop.portal.Screenshot` -> `grim` wlroots fallback) ------------------------

bool HelmLinuxTakeScreenshot(const char *dst_path, int x, int y, int w, int h) {
    // 1. On wlroots (Hyprland/Sway), `grim` captures silently and supports exact region `-g "x,y wxh"`.
    char grim[PATH_MAX] = "";
    if (getenv("WAYLAND_DISPLAY") && HelmLinuxFindExecutable("grim", grim, sizeof(grim))) {
        pid_t p = fork();
        if (p == 0) {
            int devnull = open("/dev/null", O_RDWR);
            if (devnull >= 0) { dup2(devnull, STDIN_FILENO); dup2(devnull, STDOUT_FILENO); dup2(devnull, STDERR_FILENO); if (devnull > 2) close(devnull); }
            if (w > 0 && h > 0) {
                char geom[64];
                snprintf(geom, sizeof(geom), "%d,%d %dx%d", x, y, w, h);
                char *argv[] = { grim, "-g", geom, (char *)dst_path, NULL };
                execv(grim, argv);
            } else {
                char *argv[] = { grim, (char *)dst_path, NULL };
                execv(grim, argv);
            }
            _exit(127);
        }
        if (p > 0) {
            int st = 0;
            if (waitpid(p, &st, 0) > 0 && WIFEXITED(st) && WEXITSTATUS(st) == 0 && file_bytes(dst_path) > 0) {
                return true;
            }
        }
    }

    // 2. XDG Desktop Portal `org.freedesktop.portal.Screenshot` over D-Bus.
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
    dbus_bus_add_match(c, "type='signal',interface='org.freedesktop.portal.Request',member='Response'", NULL);
    dbus_connection_flush(c);

    DBusMessage *m = dbus_message_new_method_call("org.freedesktop.portal.Desktop", "/org/freedesktop/portal/desktop",
                                                  "org.freedesktop.portal.Screenshot", "Screenshot");
    const char *parent = "";
    DBusMessageIter it, dict;
    dbus_message_iter_init_append(m, &it);
    dbus_message_iter_append_basic(&it, DBUS_TYPE_STRING, &parent);
    dbus_message_iter_open_container(&it, DBUS_TYPE_ARRAY, "{sv}", &dict);
    char tok[64];
    snprintf(tok, sizeof(tok), "helm_ss_%u_%d", ++sc_tok, (int)getpid());
    sc_dict_str(&dict, "handle_token", tok);
    sc_dict_bool(&dict, "interactive", FALSE);
    dbus_message_iter_close_container(&it, &dict);

    PortalResp resp;
    bool ok = portal_call_request(c, m, 15000, &resp) && strncmp(resp.uri, "file://", 7) == 0;
    dbus_connection_close(c);
    dbus_connection_unref(c);
    if (!ok) return false;

    const char *src_file = resp.uri + 7;
    FILE *in = fopen(src_file, "rb");
    if (!in) return false;
    FILE *out = fopen(dst_path, "wb");
    if (!out) { fclose(in); return false; }
    uint8_t buf[16384];
    size_t n;
    while ((n = fread(buf, 1, sizeof(buf), in)) > 0) fwrite(buf, 1, n, out);
    fclose(in);
    fclose(out);
    chmod(dst_path, 0600);
    return file_bytes(dst_path) > 0;
}

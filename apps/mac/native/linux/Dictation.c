// Linux dictation audio & text insertion (`helm_dictation_*` excluding pill/screens in Pills.c):
//   - PipeWire mic enumeration (`pw-dump` / `pactl` / `/proc/asound/cards`)
//   - PipeWire 16 kHz mono s16le capture (`pw-record`, with `parecord` fallback and `HELM_TEST_AUDIO_FILE` CI fixture)
//   - Typing into other apps: `wtype` on wlroots Wayland (Hyprland/Sway), `xdotool` on X11,
//     or plain clipboard copy (`GdkClipboard`/`wl-copy` -> `"copied"`, shown directly on the dictation pill)
//   - Active window query via Hyprland IPC (`j/activewindow`) / Sway / X11
//   - ScreenSaver inhibit (`org.freedesktop.ScreenSaver`) + `ffmpeg` WAV -> M4A pack
#define _GNU_SOURCE
#include "HelmLinux.h"

#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <pthread.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <sys/wait.h>
#include <unistd.h>

// --- Mic enumeration (shared with Clips.c) ------------------------------------------------------------------------------

static size_t append_json_str(char *dst, size_t cap, size_t used, const char *s) {
    if (used < cap) dst[used++] = '"';
    for (const unsigned char *p = (const unsigned char *)s; p && *p && used + 6 < cap; p++) {
        if (*p == '"' || *p == '\\') { dst[used++] = '\\'; dst[used++] = (char)*p; }
        else if (*p >= 0x20) dst[used++] = (char)*p;
    }
    if (used < cap) dst[used++] = '"';
    if (used < cap) dst[used] = '\0';
    return used;
}

int64_t HelmLinuxEnumerateMics(char *out, size_t cap, bool clips_format) {
    size_t used = 0;
    if (!clips_format) used += (size_t)snprintf(out, cap, "{\"all\":[");
    else used += (size_t)snprintf(out, cap, "[");
    int count = 0;

    // 1. Try `pactl list short sources` (works on PipeWire via pipewire-pulse AND PulseAudio).
    char pactl[PATH_MAX] = "";
    if (HelmLinuxFindExecutable("pactl", pactl, sizeof(pactl))) {
        FILE *fp = popen("pactl list short sources 2>/dev/null", "r");
        if (fp) {
            char line[512];
            while (fgets(line, sizeof(line), fp) && count < 16) {
                char *nl = strpbrk(line, "\r\n");
                if (nl) *nl = '\0';
                char *id = strtok(line, "\t");
                char *name = strtok(NULL, "\t");
                if (!id || !name || strstr(name, ".monitor")) continue;
                if (count > 0 && used + 2 < cap) out[used++] = ',';
                used += (size_t)snprintf(out + used, cap - used, clips_format ? "{\"id\":" : "{\"deviceId\":");
                used = append_json_str(out, cap, used, name);
                used += (size_t)snprintf(out + used, cap - used, clips_format ? ",\"name\":" : ",\"label\":");
                used = append_json_str(out, cap, used, name);
                if (used + 2 < cap) out[used++] = '}';
                count++;
            }
            pclose(fp);
        }
    }

    // 2. Fallback: parse `/proc/asound/cards` (pure /proc, zero external tools).
    if (count == 0) {
        FILE *f = fopen("/proc/asound/cards", "r");
        if (f) {
            char line[256];
            while (fgets(line, sizeof(line), f) && count < 16) {
                int card = -1;
                char short_name[64] = "";
                if (sscanf(line, " %d [%63[^]]]:", &card, short_name) == 2 && card >= 0) {
                    char *dash = strstr(line, " - ");
                    char *label = dash ? dash + 3 : short_name;
                    char *nl = strpbrk(label, "\r\n");
                    if (nl) *nl = '\0';
                    char id[64];
                    snprintf(id, sizeof(id), "alsa_card.%d", card);
                    if (count > 0 && used + 2 < cap) out[used++] = ',';
                    used += (size_t)snprintf(out + used, cap - used, clips_format ? "{\"id\":" : "{\"deviceId\":");
                    used = append_json_str(out, cap, used, id);
                    used += (size_t)snprintf(out + used, cap - used, clips_format ? ",\"name\":" : ",\"label\":");
                    used = append_json_str(out, cap, used, label);
                    if (used + 2 < cap) out[used++] = '}';
                    count++;
                }
            }
            fclose(f);
        }
    }

    // 3. Test-mode synthetic microphone when running headless CI with HELM_TEST_AUDIO_FILE.
    if (count == 0 && !HelmLinuxIsReleased() && getenv("HELM_TEST_AUDIO_FILE")) {
        used += (size_t)snprintf(out + used, cap - used,
            clips_format ? "{\"id\":\"test-mic\",\"name\":\"Test Microphone\"}"
                         : "{\"deviceId\":\"test-mic\",\"label\":\"Test Microphone\"}");
    }

    used += (size_t)snprintf(out + used, cap - used, clips_format ? "]" : "]}");
    return (int64_t)used;
}

int64_t helm_dictation_mics(uint8_t *out, size_t room) {
    char buf[8192];
    int64_t n = HelmLinuxEnumerateMics(buf, sizeof(buf), false);
    if (n <= 0) return 0;
    return HelmLinuxGive(buf, (size_t)n, out, room);
}

// Linux has no macOS TCC pre-prompt; PipeWire grants access immediately (3 = authorized).
int32_t helm_dictation_may(void) { return 3; }

// --- PipeWire 16 kHz mono s16le capture ring buffer ---------------------------------------------------------------------

#define PCM_CAP (512 * 1024)
static pthread_mutex_t pcm_mu = PTHREAD_MUTEX_INITIALIZER;
static uint8_t         pcm_buf[PCM_CAP];
static size_t          pcm_len = 0;

static pthread_t       cap_thr;
static bool            cap_active = false;
static volatile bool   cap_stop = false;
static pid_t           cap_pid = -1;
static uint64_t        cap_gen = 0;

typedef struct ListenArg {
    uint64_t n;
    char     id[256];
} ListenArg;

static void push_pcm(const uint8_t *data, size_t len) {
    if (!data || len == 0) return;
    pthread_mutex_lock(&pcm_mu);
    bool was_empty = (pcm_len == 0);
    if (len > PCM_CAP) {
        data += len - PCM_CAP;
        len = PCM_CAP;
        pcm_len = 0;
    } else if (pcm_len + len > PCM_CAP) {
        size_t drop = (pcm_len + len) - PCM_CAP;
        memmove(pcm_buf, pcm_buf + drop, pcm_len - drop);
        pcm_len -= drop;
    }
    memcpy(pcm_buf + pcm_len, data, len);
    pcm_len += len;
    pthread_mutex_unlock(&pcm_mu);
    if (was_empty) HelmLinuxPost("dictation", "sound", "");
}

static void *capture_thread(void *raw) {
    ListenArg *a = (ListenArg *)raw;
    uint64_t n = a->n;
    char id[256];
    snprintf(id, sizeof(id), "%s", a->id);
    free(a);

    // CI test fixture mode: stream raw 16kHz s16le PCM from HELM_TEST_AUDIO_FILE.
    const char *test_pcm = !HelmLinuxIsReleased() ? getenv("HELM_TEST_AUDIO_FILE") : NULL;
    if (test_pcm && *test_pcm) {
        int fd = open(test_pcm, O_RDONLY);
        if (fd < 0) {
            char msg[256];
            snprintf(msg, sizeof(msg), "{\"n\":%llu,\"ok\":false,\"id\":\"\",\"label\":\"\",\"why\":\"Test audio file unreadable\"}", (unsigned long long)n);
            HelmLinuxPost("dictation", "mic", msg);
            return NULL;
        }
        char msg[256];
        snprintf(msg, sizeof(msg), "{\"n\":%llu,\"ok\":true,\"id\":\"test-mic\",\"label\":\"Test Microphone\",\"why\":\"\"}", (unsigned long long)n);
        HelmLinuxPost("dictation", "mic", msg);
        uint8_t chunk[3200]; // 100ms at 16kHz mono s16le
        while (!cap_stop) {
            ssize_t r = read(fd, chunk, sizeof(chunk));
            if (r > 0) {
                push_pcm(chunk, (size_t)r);
                usleep(40000);
            } else {
                // Keep sending tiny silence frames until stopped so draining works cleanly.
                memset(chunk, 0, sizeof(chunk));
                push_pcm(chunk, sizeof(chunk));
                usleep(60000);
            }
        }
        close(fd);
        return NULL;
    }

    char prog[PATH_MAX] = "";
    bool use_pw = HelmLinuxFindExecutable("pw-record", prog, sizeof(prog));
    if (!use_pw && !HelmLinuxFindExecutable("parecord", prog, sizeof(prog))) {
        char msg[256];
        snprintf(msg, sizeof(msg), "{\"n\":%llu,\"ok\":false,\"id\":\"\",\"label\":\"\",\"why\":\"PipeWire (pw-record) is not installed\"}", (unsigned long long)n);
        HelmLinuxPost("dictation", "mic", msg);
        return NULL;
    }

    int pfd[2];
    if (pipe2(pfd, O_CLOEXEC) != 0) {
        char msg[256];
        snprintf(msg, sizeof(msg), "{\"n\":%llu,\"ok\":false,\"id\":\"\",\"label\":\"\",\"why\":\"Could not open audio pipe\"}", (unsigned long long)n);
        HelmLinuxPost("dictation", "mic", msg);
        return NULL;
    }

    pid_t pid = fork();
    if (pid == 0) {
        dup2(pfd[1], STDOUT_FILENO);
        int devnull = open("/dev/null", O_RDWR);
        if (devnull >= 0) { dup2(devnull, STDIN_FILENO); dup2(devnull, STDERR_FILENO); if (devnull > 2) close(devnull); }
        close(pfd[0]);
        close(pfd[1]);
        if (use_pw) {
            if (id[0]) {
                char *argv[] = { prog, "--format", "s16", "--rate", "16000", "--channels", "1", "--raw", "--target", id, "-", NULL };
                execv(prog, argv);
            } else {
                char *argv[] = { prog, "--format", "s16", "--rate", "16000", "--channels", "1", "--raw", "-", NULL };
                execv(prog, argv);
            }
        } else {
            if (id[0]) {
                char *argv[] = { prog, "--format=s16le", "--rate=16000", "--channels=1", "--raw", "-d", id, NULL };
                execv(prog, argv);
            } else {
                char *argv[] = { prog, "--format=s16le", "--rate=16000", "--channels=1", "--raw", NULL };
                execv(prog, argv);
            }
        }
        _exit(127);
    }
    close(pfd[1]);
    if (pid < 0) {
        close(pfd[0]);
        char msg[256];
        snprintf(msg, sizeof(msg), "{\"n\":%llu,\"ok\":false,\"id\":\"\",\"label\":\"\",\"why\":\"Failed to start audio capture\"}", (unsigned long long)n);
        HelmLinuxPost("dictation", "mic", msg);
        return NULL;
    }
    cap_pid = pid;

    char msg[512];
    snprintf(msg, sizeof(msg), "{\"n\":%llu,\"ok\":true,\"id\":\"%s\",\"label\":\"%s\",\"why\":\"\"}",
             (unsigned long long)n, id, id[0] ? id : "System Microphone");
    HelmLinuxPost("dictation", "mic", msg);

    uint8_t buf[4096];
    while (!cap_stop) {
        ssize_t r = read(pfd[0], buf, sizeof(buf));
        if (r > 0) push_pcm(buf, (size_t)r);
        else if (r == 0 || (r < 0 && errno != EINTR)) break;
    }
    close(pfd[0]);
    if (cap_pid > 0) {
        kill(cap_pid, SIGTERM);
        int st = 0;
        waitpid(cap_pid, &st, 0);
        cap_pid = -1;
    }
    if (!cap_stop) HelmLinuxPost("dictation", "gone", "");
    return NULL;
}

static void stop_capture_locked(void) {
    if (!cap_active) return;
    cap_stop = true;
    if (cap_pid > 0) kill(cap_pid, SIGTERM);
    pthread_join(cap_thr, NULL);
    cap_active = false;
    cap_stop = false;
}

void helm_dictation_listen(uint64_t n, const uint8_t *id, size_t len) {
    stop_capture_locked();
    pthread_mutex_lock(&pcm_mu);
    pcm_len = 0;
    pthread_mutex_unlock(&pcm_mu);

    ListenArg *a = calloc(1, sizeof(ListenArg));
    if (!a) return;
    a->n = n;
    if (id && len > 0 && len < sizeof(a->id)) {
        memcpy(a->id, id, len);
        a->id[len] = '\0';
    }
    cap_gen = n;
    cap_stop = false;
    if (pthread_create(&cap_thr, NULL, capture_thread, a) == 0) {
        cap_active = true;
    } else {
        free(a);
    }
}

void helm_dictation_quiet(uint64_t n) {
    stop_capture_locked();
    char buf[32];
    snprintf(buf, sizeof(buf), "%llu", (unsigned long long)n);
    HelmLinuxPost("dictation", "closed", buf);
}

int64_t helm_dictation_sound(uint8_t *out, size_t room) {
    pthread_mutex_lock(&pcm_mu);
    size_t take = pcm_len < room ? pcm_len : room;
    if (take > 0 && out) {
        memcpy(out, pcm_buf, take);
        if (take < pcm_len) memmove(pcm_buf, pcm_buf + take, pcm_len - take);
        pcm_len -= take;
    }
    pthread_mutex_unlock(&pcm_mu);
    return (int64_t)take;
}

// --- Active window name (Hyprland IPC -> Sway -> empty) -----------------------------------------------------------------

int64_t helm_dictation_front(uint8_t *out, size_t room) {
    char resp[4096] = "";
    if (HelmLinuxHyprIpc("j/activewindow", resp, sizeof(resp)) && resp[0] == '{') {
        char cls[128] = "", title[128] = "";
        HelmJsonFieldStr(resp, strlen(resp), "class", cls, sizeof(cls));
        HelmJsonFieldStr(resp, strlen(resp), "title", title, sizeof(title));
        const char *name = cls[0] ? cls : title;
        if (name[0]) return HelmLinuxGive(name, strlen(name), out, room);
    }
    return 0;
}

// --- Insert dictated text: wtype on wlroots Wayland, xdotool on X11, clipboard fallback everywhere else -----------------

static bool run_wait(const char *prog, char *const argv[]) {
    pid_t pid = fork();
    if (pid == 0) {
        int devnull = open("/dev/null", O_RDWR);
        if (devnull >= 0) { dup2(devnull, STDIN_FILENO); dup2(devnull, STDOUT_FILENO); dup2(devnull, STDERR_FILENO); if (devnull > 2) close(devnull); }
        execv(prog, argv);
        _exit(127);
    }
    if (pid < 0) return false;
    int st = 0;
    if (waitpid(pid, &st, 0) < 0) return false;
    return WIFEXITED(st) && WEXITSTATUS(st) == 0;
}

typedef struct InsertArg {
    char *text;
    bool  paste;
} InsertArg;

static void *insert_thread(void *raw) {
    InsertArg *a = (InsertArg *)raw;
    const char *how = "copied";

    if (a->paste) {
        const char *wl = getenv("WAYLAND_DISPLAY");
        const char *x11 = getenv("DISPLAY");
        char tool[PATH_MAX] = "";
        if (wl && *wl && HelmLinuxFindExecutable("wtype", tool, sizeof(tool))) {
            // wlroots virtual-keyboard (native on Hyprland & Sway, zero clipboard clobbering!).
            char *argv[] = { tool, "--", a->text, NULL };
            if (run_wait(tool, argv)) how = "pasted";
        } else if ((!wl || !*wl) && x11 && *x11 && HelmLinuxFindExecutable("xdotool", tool, sizeof(tool))) {
            char *argv[] = { tool, "type", "--clearmodifiers", "--", a->text, NULL };
            if (run_wait(tool, argv)) how = "pasted";
        }
    }

    // Plain fallback (or autoPaste off): put the transcript on the clipboard; dictation.blood shows "Copied to clipboard".
    if (strcmp(how, "copied") == 0) {
        HelmLinuxUiCopyText(a->text);
    }
    HelmLinuxPost("dictation", "inserted", how);
    free(a->text);
    free(a);
    return NULL;
}

void helm_dictation_insert(const uint8_t *json, size_t len) {
    if (!json || len == 0) { HelmLinuxPost("dictation", "inserted", "copied"); return; }
    size_t cap = len + 16;
    char *text = malloc(cap);
    if (!text) return;
    if (!HelmJsonFieldStr((const char *)json, len, "text", text, cap) || !text[0]) {
        free(text);
        HelmLinuxPost("dictation", "inserted", "copied");
        return;
    }
    bool paste = HelmJsonFieldBool((const char *)json, len, "paste", true);
    InsertArg *a = malloc(sizeof(InsertArg));
    if (!a) { free(text); return; }
    a->text = text;
    a->paste = paste;
    pthread_t t;
    if (pthread_create(&t, NULL, insert_thread, a) == 0) pthread_detach(t);
    else { free(a->text); free(a); }
}

// --- ScreenSaver Inhibit (`org.freedesktop.ScreenSaver`) ----------------------------------------------------------------

static dbus_uint32_t ss_cookie = 0;

void helm_dictation_awake(int32_t on) {
    DBusConnection *conn = HelmLinuxSessionBus();
    if (!conn) return;
    if (on && ss_cookie == 0) {
        DBusMessage *m = dbus_message_new_method_call("org.freedesktop.ScreenSaver", "/org/freedesktop/ScreenSaver",
                                                      "org.freedesktop.ScreenSaver", "Inhibit");
        if (!m) return;
        const char *app = "Helm", *reason = "Dictating";
        dbus_message_append_args(m, DBUS_TYPE_STRING, &app, DBUS_TYPE_STRING, &reason, DBUS_TYPE_INVALID);
        DBusError err;
        dbus_error_init(&err);
        DBusMessage *r = dbus_connection_send_with_reply_and_block(conn, m, 300, &err);
        dbus_message_unref(m);
        if (r) {
            dbus_message_get_args(r, NULL, DBUS_TYPE_UINT32, &ss_cookie, DBUS_TYPE_INVALID);
            dbus_message_unref(r);
        }
        if (dbus_error_is_set(&err)) dbus_error_free(&err);
    } else if (!on && ss_cookie != 0) {
        DBusMessage *m = dbus_message_new_method_call("org.freedesktop.ScreenSaver", "/org/freedesktop/ScreenSaver",
                                                      "org.freedesktop.ScreenSaver", "UnInhibit");
        if (m) {
            dbus_message_append_args(m, DBUS_TYPE_UINT32, &ss_cookie, DBUS_TYPE_INVALID);
            dbus_connection_send(conn, m, NULL);
            dbus_connection_flush(conn);
            dbus_message_unref(m);
        }
        ss_cookie = 0;
    }
}

// --- WAV -> M4A pack (`ffmpeg`) -----------------------------------------------------------------------------------------

int32_t helm_dictation_pack(const uint8_t *from, size_t from_len, const uint8_t *to, size_t to_len, uint64_t head) {
    (void)head;
    char src[PATH_MAX], dst[PATH_MAX], ff[PATH_MAX] = "";
    if (from_len == 0 || from_len >= sizeof(src) || to_len == 0 || to_len >= sizeof(dst)) return 0;
    memcpy(src, from, from_len); src[from_len] = '\0';
    memcpy(dst, to, to_len); dst[to_len] = '\0';
    if (!HelmLinuxFindExecutable("ffmpeg", ff, sizeof(ff))) return 0;
    char *argv[] = { ff, "-y", "-v", "error", "-i", src, "-c:a", "aac", "-b:a", "64k", "-movflags", "+faststart", dst, NULL };
    return run_wait(ff, argv) ? 1 : 0;
}

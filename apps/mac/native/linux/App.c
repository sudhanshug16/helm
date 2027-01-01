// Linux core glue: thread-safe message queue, single-instance lock, signalfd, bundle metadata, and main poll loop.
#define _GNU_SOURCE
#include "HelmLinux.h"

#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <poll.h>
#include <pthread.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/file.h>
#include <sys/signalfd.h>
#include <sys/stat.h>
#include <time.h>
#include <unistd.h>

// --- Message queue between native/workers and the Blood core ------------------------------------------------------------

typedef struct MsgNode {
    uint8_t *bytes;
    size_t len;
    struct MsgNode *next;
} MsgNode;

static pthread_mutex_t q_mu = PTHREAD_MUTEX_INITIALIZER;
static pthread_cond_t  q_cv;
static bool            q_init = false;
static MsgNode        *q_head = NULL;
static MsgNode        *q_tail = NULL;

static void ensure_queue(void) {
    if (q_init) return;
    pthread_condattr_t attr;
    pthread_condattr_init(&attr);
    pthread_condattr_setclock(&attr, CLOCK_MONOTONIC);
    pthread_cond_init(&q_cv, &attr);
    pthread_condattr_destroy(&attr);
    q_init = true;
}

static void queue_push(const uint8_t *bytes, size_t len) {
    uint8_t *copy = malloc(len ? len : 1);
    if (!copy) return;
    if (len) memcpy(copy, bytes, len);
    MsgNode *node = malloc(sizeof(MsgNode));
    if (!node) { free(copy); return; }
    node->bytes = copy;
    node->len = len;
    node->next = NULL;

    pthread_mutex_lock(&q_mu);
    ensure_queue();
    if (q_tail) q_tail->next = node; else q_head = node;
    q_tail = node;
    pthread_cond_signal(&q_cv);
    pthread_mutex_unlock(&q_mu);
}

void HelmLinuxPost(const char *to, const char *kind, const char *data) {
    size_t a = strlen(to);
    size_t b = strlen(kind);
    size_t c = data ? strlen(data) : 0;
    size_t total = a + 1 + b + 1 + c;
    uint8_t *buf = malloc(total);
    if (!buf) return;
    memcpy(buf, to, a);
    buf[a] = 0;
    memcpy(buf + a + 1, kind, b);
    buf[a + 1 + b] = 0;
    if (c) memcpy(buf + a + 1 + b + 1, data, c);
    queue_push(buf, total);
    free(buf);
}

int64_t HelmLinuxGive(const char *text, size_t len, uint8_t *out, size_t room) {
    if (len > 0 && len <= room && text && out) memcpy(out, text, len);
    return (int64_t)len;
}

void helm_post(const uint8_t *message, size_t length) {
    queue_push(message, length);
}

int64_t helm_next(int64_t timeout_ms, uint8_t *out, size_t room) {
    pthread_mutex_lock(&q_mu);
    ensure_queue();
    if (!q_head) {
        if (timeout_ms < 0) {
            while (!q_head) pthread_cond_wait(&q_cv, &q_mu);
        } else if (timeout_ms > 0) {
            struct timespec ts;
            clock_gettime(CLOCK_MONOTONIC, &ts);
            ts.tv_sec += timeout_ms / 1000;
            ts.tv_nsec += (timeout_ms % 1000) * 1000000L;
            if (ts.tv_nsec >= 1000000000L) { ts.tv_sec += 1; ts.tv_nsec -= 1000000000L; }
            while (!q_head) {
                if (pthread_cond_timedwait(&q_cv, &q_mu, &ts) == ETIMEDOUT) break;
            }
        }
    }
    if (!q_head) {
        pthread_mutex_unlock(&q_mu);
        return 0;
    }
    MsgNode *node = q_head;
    int64_t len = (int64_t)node->len;
    if (node->len <= room) {
        if (node->len) memcpy(out, node->bytes, node->len);
        q_head = node->next;
        if (!q_head) q_tail = NULL;
        free(node->bytes);
        free(node);
    } else {
        len = -len;
    }
    pthread_mutex_unlock(&q_mu);
    return len;
}

// --- Single instance & signals ------------------------------------------------------------------------------------------

static int lock_fd = -1;
static int sig_fd = -1;
static int wake_pipe[2] = {-1, -1};
static volatile sig_atomic_t stopping = 0;

void HelmLinuxWake(void) {
    if (wake_pipe[1] >= 0) {
        uint8_t b = 1;
        ssize_t _r = write(wake_pipe[1], &b, 1);
        (void)_r;
    }
}

static void mkdir_p(const char *dir, mode_t mode) {
    char tmp[PATH_MAX];
    size_t n = strlen(dir);
    if (n == 0 || n >= sizeof(tmp)) return;
    memcpy(tmp, dir, n + 1);
    for (size_t i = 1; i < n; i++) {
        if (tmp[i] == '/') {
            tmp[i] = '\0';
            mkdir(tmp, mode);
            tmp[i] = '/';
        }
    }
    mkdir(tmp, mode);
}

int32_t helm_only_one(const uint8_t *folder, size_t length) {
    char path[PATH_MAX];
    if (length == 0 || length + 16 >= sizeof(path)) return 1;
    memcpy(path, folder, length);
    path[length] = '\0';
    mkdir_p(path, 0700);
    snprintf(path + length, sizeof(path) - length, "/app.lock");
    lock_fd = open(path, O_CREAT | O_RDWR | O_CLOEXEC, 0600);
    if (lock_fd < 0) return 1;
    char ending = 0;
    for (int tries = 0; tries < 350; tries++) {
        if (flock(lock_fd, LOCK_EX | LOCK_NB) == 0) {
            int _r = ftruncate(lock_fd, 0);
            (void)_r;
            return 1;
        }
        if (pread(lock_fd, &ending, 1, 0) != 1) break;
        usleep(100000);
    }
    return 0;
}

void helm_ends(void) {
    if (lock_fd >= 0) {
        ssize_t _r = pwrite(lock_fd, "e", 1, 0);
        (void)_r;
    }
}

void helm_signals(void) {
    sigset_t mask;
    sigemptyset(&mask);
    sigaddset(&mask, SIGTERM);
    sigaddset(&mask, SIGINT);
    sigaddset(&mask, SIGHUP);
    pthread_sigmask(SIG_BLOCK, &mask, NULL);
    sig_fd = signalfd(-1, &mask, SFD_NONBLOCK | SFD_CLOEXEC);
}

// --- Main loop ----------------------------------------------------------------------------------------------------------

void helm_run(void) {
    if (pipe2(wake_pipe, O_NONBLOCK | O_CLOEXEC) != 0) {
        wake_pipe[0] = wake_pipe[1] = -1;
    }
    HelmLinuxTrayStart();
    HelmLinuxPost("app", "started", "");

    while (!stopping) {
        struct pollfd fds[3];
        int nfds = 0;
        int wake_ix = -1, sig_ix = -1, dbus_ix = -1;
        if (wake_pipe[0] >= 0) {
            wake_ix = nfds;
            fds[nfds].fd = wake_pipe[0];
            fds[nfds].events = POLLIN;
            nfds++;
        }
        if (sig_fd >= 0) {
            sig_ix = nfds;
            fds[nfds].fd = sig_fd;
            fds[nfds].events = POLLIN;
            nfds++;
        }
        int dfd = HelmLinuxTrayFd();
        if (dfd >= 0) {
            dbus_ix = nfds;
            fds[nfds].fd = dfd;
            fds[nfds].events = POLLIN;
            nfds++;
        }
        int rc = poll(fds, (nfds_t)nfds, 250);
        if (rc < 0 && errno == EINTR) continue;

        if (wake_ix >= 0 && (fds[wake_ix].revents & POLLIN)) {
            uint8_t drain[64];
            while (read(wake_pipe[0], drain, sizeof(drain)) > 0) {}
        }
        if (sig_ix >= 0 && (fds[sig_ix].revents & POLLIN)) {
            struct signalfd_siginfo info;
            while (read(sig_fd, &info, sizeof(info)) == (ssize_t)sizeof(info)) {
                helm_ends();
                HelmLinuxPost("app", "ending", "");
            }
        }
        if (dbus_ix >= 0 && (fds[dbus_ix].revents & (POLLIN | POLLERR | POLLHUP))) {
            HelmLinuxTrayPump();
        } else {
            HelmLinuxTrayPump();
        }
    }
    HelmLinuxTrayStop();
    _exit(0);
}

void helm_exit(void) {
    stopping = 1;
    HelmLinuxWake();
}

void helm_fail(const uint8_t *why, size_t length) {
    if (why && length) {
        size_t _r = fwrite(why, 1, length, stderr);
        (void)_r;
        fputc('\n', stderr);
    }
    _exit(1);
}

// --- Bundle / env metadata & helpers ------------------------------------------------------------------------------------

int64_t helm_bundle(const uint8_t *what, size_t length, uint8_t *out, size_t room) {
    char key[128];
    if (length >= sizeof(key)) return 0;
    memcpy(key, what, length);
    key[length] = '\0';

    if (strcmp(key, "version") == 0) {
        const char *v = getenv("HELM_VERSION");
        if (!v || !*v) v = "0.0.0-linux-trial";
        return HelmLinuxGive(v, strlen(v), out, room);
    }
    if (strcmp(key, "id") == 0) {
        const char *v = getenv("HELM_BUNDLE_ID");
        if (!v || !*v) v = "dev.helm.linux.test";
        return HelmLinuxGive(v, strlen(v), out, room);
    }
    if (strcmp(key, "resources") == 0) {
        const char *v = getenv("HELM_RESOURCES_DIR");
        if (v && *v) return HelmLinuxGive(v, strlen(v), out, room);
        char exe[PATH_MAX];
        ssize_t n = readlink("/proc/self/exe", exe, sizeof(exe) - 1);
        if (n > 0) {
            exe[n] = '\0';
            char *slash = strrchr(exe, '/');
            if (slash) {
                *slash = '\0';
                return HelmLinuxGive(exe, strlen(exe), out, room);
            }
        }
        return 0;
    }
    if (strcmp(key, "path") == 0) {
        const char *appimage = getenv("APPIMAGE");
        if (appimage && *appimage) return HelmLinuxGive(appimage, strlen(appimage), out, room);
        char exe[PATH_MAX];
        ssize_t n = readlink("/proc/self/exe", exe, sizeof(exe) - 1);
        if (n > 0) {
            exe[n] = '\0';
            return HelmLinuxGive(exe, (size_t)n, out, room);
        }
        return 0;
    }
    return 0;
}

void helm_private_file(const uint8_t *path, size_t length) {
    char file[PATH_MAX];
    if (length == 0 || length >= sizeof(file)) return;
    memcpy(file, path, length);
    file[length] = '\0';
    char *slash = strrchr(file, '/');
    if (slash && slash > file) {
        *slash = '\0';
        mkdir_p(file, 0700);
        *slash = '/';
    }
    int fd = open(file, O_CREAT | O_WRONLY | O_CLOEXEC, 0600);
    if (fd >= 0) close(fd);
}

static pthread_mutex_t tz_mu = PTHREAD_MUTEX_INITIALIZER;

int32_t helm_hour(const uint8_t *zone, size_t length) {
    if (length == 0 || length >= 128) return -1;
    char tz[128];
    memcpy(tz, zone, length);
    tz[length] = '\0';
    if (tz[0] == '/' || strstr(tz, "..") != NULL) return -1;
    // glibc silently treats unknown TZ names as UTC; verify the zoneinfo file exists (except UTC/GMT).
    if (strcmp(tz, "UTC") != 0 && strcmp(tz, "GMT") != 0) {
        char zpath[256];
        snprintf(zpath, sizeof(zpath), "/usr/share/zoneinfo/%s", tz);
        struct stat st;
        if (stat(zpath, &st) != 0 || !S_ISREG(st.st_mode)) return -1;
    }
    pthread_mutex_lock(&tz_mu);
    const char *old = getenv("TZ");
    char saved[128] = "";
    bool had = (old != NULL);
    if (had) snprintf(saved, sizeof(saved), "%s", old);
    setenv("TZ", tz, 1);
    tzset();
    time_t now = time(NULL);
    struct tm lt;
    int32_t hr = localtime_r(&now, &lt) ? lt.tm_hour : -1;
    if (had) setenv("TZ", saved, 1); else unsetenv("TZ");
    tzset();
    pthread_mutex_unlock(&tz_mu);
    return hr;
}

static bool autostart_path(char *buf, size_t cap) {
    const char *xdg = getenv("XDG_CONFIG_HOME");
    const char *home = getenv("HOME");
    if (xdg && xdg[0] == '/') return snprintf(buf, cap, "%s/autostart/helm.desktop", xdg) < (int)cap;
    if (home && home[0] == '/') return snprintf(buf, cap, "%s/.config/autostart/helm.desktop", home) < (int)cap;
    return false;
}

int32_t helm_login_get(void) {
    char p[PATH_MAX];
    if (!autostart_path(p, sizeof(p))) return 0;
    return access(p, F_OK) == 0 ? 1 : 0;
}

int32_t helm_login_set(int32_t on) {
    char p[PATH_MAX];
    if (!autostart_path(p, sizeof(p))) return 0;
    if (!on) {
        unlink(p);
        return 1;
    }
    char dir[PATH_MAX];
    snprintf(dir, sizeof(dir), "%s", p);
    char *slash = strrchr(dir, '/');
    if (slash) { *slash = '\0'; mkdir_p(dir, 0755); }
    char self[PATH_MAX];
    const char *exec_path = getenv("APPIMAGE");
    if (!exec_path || !*exec_path) {
        ssize_t n = readlink("/proc/self/exe", self, sizeof(self) - 1);
        if (n <= 0) return 0;
        self[n] = '\0';
        exec_path = self;
    }
    FILE *f = fopen(p, "w");
    if (!f) return 0;
    fprintf(f, "[Desktop Entry]\nType=Application\nName=Helm\nExec=%s --helm-quiet\nX-GNOME-Autostart-enabled=true\n", exec_path);
    fclose(f);
    return 1;
}

void helm_ask(const uint8_t *json, size_t length) {
    // Headless trial fallback: confirm quit without blocking on a GUI dialog.
    (void)json; (void)length;
    HelmLinuxPost("quit", "answer", "yes");
}

void helm_open_in(const uint8_t *app, size_t app_len, const uint8_t *url, size_t url_len,
                  const uint8_t *to, size_t to_len, const uint8_t *kind, size_t kind_len) {
    (void)app; (void)app_len; (void)url; (void)url_len;
    char t[64] = "", k[64] = "";
    if (to_len < sizeof(t)) { memcpy(t, to, to_len); t[to_len] = '\0'; }
    if (kind_len < sizeof(k)) { memcpy(k, kind, kind_len); k[kind_len] = '\0'; }
    HelmLinuxPost(t, k, "no");
}

void helm_reveal(const uint8_t *path, size_t length) {
    (void)path; (void)length;
}

void helm_tray_menu(const uint8_t *json, size_t length) {
    HelmLinuxTrayApplyMenu((const char *)json, length);
}

void helm_tray_title(const uint8_t *title, size_t title_len, const uint8_t *tip, size_t tip_len) {
    HelmLinuxTrayApplyTitle((const char *)title, title_len, (const char *)tip, tip_len);
}

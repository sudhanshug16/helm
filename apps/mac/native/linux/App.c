// Linux core glue: thread-safe message queue, single-instance lock + unix socket handover,
// signalfd, bundle metadata, autostart, Ardia launch, and the main poll() loop.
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
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/un.h>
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

// --- Filesystem & process helpers ---------------------------------------------------------------------------------------

void HelmLinuxMkdirP(const char *dir, unsigned int mode) {
    char tmp[PATH_MAX];
    size_t n = strlen(dir);
    if (n == 0 || n >= sizeof(tmp)) return;
    memcpy(tmp, dir, n + 1);
    for (size_t i = 1; i < n; i++) {
        if (tmp[i] == '/') {
            tmp[i] = '\0';
            mkdir(tmp, (mode_t)mode);
            tmp[i] = '/';
        }
    }
    mkdir(tmp, (mode_t)mode);
}

static bool read_small_file(const char *path, char *out, size_t cap) {
    FILE *f = fopen(path, "r");
    if (!f) return false;
    size_t n = fread(out, 1, cap - 1, f);
    fclose(f);
    out[n] = '\0';
    while (n > 0 && (out[n - 1] == '\n' || out[n - 1] == '\r' || out[n - 1] == ' ')) out[--n] = '\0';
    return n > 0;
}

void HelmLinuxSpawnDetached(const char *prog, char *const argv[]) {
    pid_t pid = fork();
    if (pid != 0) return;
    setsid();
    int nullfd = open("/dev/null", O_RDWR);
    if (nullfd >= 0) {
        dup2(nullfd, STDIN_FILENO);
        dup2(nullfd, STDOUT_FILENO);
        dup2(nullfd, STDERR_FILENO);
        if (nullfd > 2) close(nullfd);
    }
    execvp(prog, argv);
    _exit(127);
}

// --- Startup argv inspection (/proc/self/cmdline) -----------------------------------------------------------------------

static bool is_handover_url(const char *arg) {
    return strncmp(arg, "helm://", 7) == 0 ||
           strncmp(arg, "http://", 7) == 0 ||
           strncmp(arg, "https://", 8) == 0;
}

static bool read_startup_args(char *url_out, size_t url_cap, char *trig_out, size_t trig_cap, bool *quiet_out) {
    if (url_out && url_cap) url_out[0] = '\0';
    if (trig_out && trig_cap) trig_out[0] = '\0';
    if (quiet_out) *quiet_out = false;
    int fd = open("/proc/self/cmdline", O_RDONLY);
    if (fd < 0) return false;
    char buf[16384];
    ssize_t n = read(fd, buf, sizeof(buf) - 1);
    close(fd);
    if (n <= 0) return false;
    buf[n] = '\0';
    bool first = true, next_trig = false;
    size_t i = 0;
    while (i < (size_t)n) {
        const char *arg = buf + i;
        size_t len = strlen(arg);
        if (!first) {
            if (next_trig) {
                if (trig_out && trig_cap) snprintf(trig_out, trig_cap, "%s", arg);
                next_trig = false;
            } else if (strcmp(arg, "--trigger") == 0) {
                next_trig = true;
            } else if (strncmp(arg, "--trigger=", 10) == 0) {
                if (trig_out && trig_cap) snprintf(trig_out, trig_cap, "%s", arg + 10);
            } else if (strcmp(arg, "--helm-quiet") == 0 && quiet_out) {
                *quiet_out = true;
            } else if (url_out && url_out[0] == '\0' && is_handover_url(arg)) {
                snprintf(url_out, url_cap, "%s", arg);
            }
        }
        first = false;
        i += len + 1;
    }
    return url_out && url_out[0] != '\0';
}

// --- Single instance lock + unix domain socket handover -----------------------------------------------------------------

static int  lock_fd = -1;
static int  inst_sock = -1;
static char inst_sock_path[PATH_MAX] = "";
static char app_dir_path[PATH_MAX] = "";
static int  sig_fd = -1;
static int  wake_pipe[2] = {-1, -1};
static volatile sig_atomic_t stopping = 0;

bool HelmLinuxAppDir(char *out, size_t cap) {
    if (!app_dir_path[0] || !out || cap == 0) return false;
    snprintf(out, cap, "%s", app_dir_path);
    return true;
}

void HelmLinuxWake(void) {
    if (wake_pipe[1] >= 0) {
        uint8_t b = 1;
        ssize_t _r = write(wake_pipe[1], &b, 1);
        (void)_r;
    }
}

static void handover_to_existing(const char *sock_path) {
    char url[8192] = "", trig[128] = "";
    bool quiet = false;
    read_startup_args(url, sizeof(url), trig, sizeof(trig), &quiet);
    if (quiet && url[0] == '\0' && trig[0] == '\0') return;

    int fd = socket(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0);
    if (fd < 0) return;
    struct sockaddr_un addr;
    memset(&addr, 0, sizeof(addr));
    addr.sun_family = AF_UNIX;
    if (strlen(sock_path) >= sizeof(addr.sun_path)) { close(fd); return; }
    snprintf(addr.sun_path, sizeof(addr.sun_path), "%s", sock_path);

    // Retry briefly in case the first instance just took the lock and is binding its socket.
    bool connected = false;
    for (int i = 0; i < 20; i++) {
        if (connect(fd, (struct sockaddr *)&addr, sizeof(addr)) == 0) { connected = true; break; }
        usleep(50000);
    }
    if (!connected) { close(fd); return; }

    char msg[8256];
    int mlen = trig[0] ? snprintf(msg, sizeof(msg), "trigger\n%s\n", trig)
             : url[0]  ? snprintf(msg, sizeof(msg), "link\n%s\n", url)
                       : snprintf(msg, sizeof(msg), "reopened\n");
    if (mlen > 0) {
        ssize_t _w = write(fd, msg, (size_t)mlen);
        (void)_w;
        // Wait briefly for ACK byte so the message is queued before we exit.
        struct pollfd p = { .fd = fd, .events = POLLIN };
        if (poll(&p, 1, 500) > 0) {
            char ack;
            ssize_t _r = read(fd, &ack, 1);
            (void)_r;
        }
    }
    close(fd);
}

static void bind_instance_socket(const char *sock_path) {
    if (strlen(sock_path) >= sizeof(((struct sockaddr_un *)0)->sun_path)) return;
    unlink(sock_path);
    int fd = socket(AF_UNIX, SOCK_STREAM | SOCK_NONBLOCK | SOCK_CLOEXEC, 0);
    if (fd < 0) return;
    struct sockaddr_un addr;
    memset(&addr, 0, sizeof(addr));
    addr.sun_family = AF_UNIX;
    snprintf(addr.sun_path, sizeof(addr.sun_path), "%s", sock_path);
    mode_t old = umask(0077);
    int rc = bind(fd, (struct sockaddr *)&addr, sizeof(addr));
    umask(old);
    if (rc != 0 || listen(fd, 8) != 0) {
        close(fd);
        return;
    }
    inst_sock = fd;
    snprintf(inst_sock_path, sizeof(inst_sock_path), "%s", sock_path);
}

static void handle_instance_connections(void) {
    if (inst_sock < 0) return;
    for (;;) {
        int cfd = accept4(inst_sock, NULL, NULL, SOCK_CLOEXEC);
        if (cfd < 0) break;
        struct pollfd p = { .fd = cfd, .events = POLLIN };
        char buf[8256];
        size_t got = 0;
        while (got + 1 < sizeof(buf) && poll(&p, 1, 300) > 0) {
            ssize_t r = read(cfd, buf + got, sizeof(buf) - 1 - got);
            if (r <= 0) break;
            got += (size_t)r;
            if (memchr(buf, '\n', got)) {
                if (strncmp(buf, "reopened\n", 9) == 0) break;
                char *nl1 = memchr(buf, '\n', got);
                if (nl1 && memchr(nl1 + 1, '\n', got - (size_t)(nl1 + 1 - buf))) break;
            }
        }
        buf[got] = '\0';
        if (strncmp(buf, "trigger\n", 8) == 0) {
            char *t = buf + 8;
            char *nl = strchr(t, '\n');
            if (nl) *nl = '\0';
            if (t[0]) HelmLinuxHandleTrigger(t);
        } else if (strncmp(buf, "link\n", 5) == 0) {
            char *u = buf + 5;
            char *nl = strchr(u, '\n');
            if (nl) *nl = '\0';
            if (u[0]) HelmLinuxPost("app", "link", u);
        } else if (strncmp(buf, "reopened", 8) == 0) {
            HelmLinuxPost("app", "reopened", "");
        } else if (!HelmLinuxIsReleased() && strncmp(buf, "say\n", 4) == 0) {
            // Test-build IPC (mirrors apps/mac/native/App.m): say\n<to>\n<kind>\n<data>\n
            char *to = buf + 4;
            char *nl1 = strchr(to, '\n');
            if (nl1) {
                *nl1 = '\0';
                char *kind = nl1 + 1;
                char *nl2 = strchr(kind, '\n');
                if (nl2) {
                    *nl2 = '\0';
                    char *data = nl2 + 1;
                    size_t dlen = strlen(data);
                    if (dlen > 0 && data[dlen - 1] == '\n') data[dlen - 1] = '\0';
                    HelmLinuxPost(to, kind, data);
                }
            }
        }
        const char ack = 'k';
        ssize_t _w = write(cfd, &ack, 1);
        (void)_w;
        close(cfd);
    }
}

int32_t helm_only_one(const uint8_t *folder, size_t length) {
    char dir[PATH_MAX], lock_path[PATH_MAX], sock_path[PATH_MAX];
    if (length == 0 || length + 32 >= sizeof(dir)) return 1;
    memcpy(dir, folder, length);
    dir[length] = '\0';
    HelmLinuxMkdirP(dir, 0700);
    snprintf(app_dir_path, sizeof(app_dir_path), "%s", dir);
    snprintf(lock_path, sizeof(lock_path), "%s/app.lock", dir);
    snprintf(sock_path, sizeof(sock_path), "%s/instance.sock", dir);

    lock_fd = open(lock_path, O_CREAT | O_RDWR | O_CLOEXEC, 0600);
    if (lock_fd < 0) return 1;
    char ending = 0;
    for (int tries = 0; tries < 350; tries++) {
        if (flock(lock_fd, LOCK_EX | LOCK_NB) == 0) {
            int _r = ftruncate(lock_fd, 0);
            (void)_r;
            bind_instance_socket(sock_path);
            return 1;
        }
        if (pread(lock_fd, &ending, 1, 0) != 1) break;
        usleep(100000);
    }
    handover_to_existing(sock_path);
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

void HelmLinuxHandleWakeFd(void) {
    if (wake_pipe[0] < 0) return;
    uint8_t drain[64];
    while (read(wake_pipe[0], drain, sizeof(drain)) > 0) {}
}

void HelmLinuxHandleSignalFd(void) {
    if (sig_fd < 0) return;
    struct signalfd_siginfo info;
    while (read(sig_fd, &info, sizeof(info)) == (ssize_t)sizeof(info)) {
        helm_ends();
        HelmLinuxPost("app", "ending", "");
    }
}

void HelmLinuxHandleInstanceFd(void) {
    handle_instance_connections();
}

void helm_run(void) {
    if (pipe2(wake_pipe, O_NONBLOCK | O_CLOEXEC) != 0) {
        wake_pipe[0] = wake_pipe[1] = -1;
    }
    HelmLinuxUiInit();
    HelmLinuxTrayStart();
    HelmLinuxNoticesStart(HelmLinuxSessionBus());
    HelmLinuxHotkeysStart(HelmLinuxSessionBus());
    HelmLinuxPowerStart();

    char start_url[8192] = "", start_trig[128] = "";
    bool start_quiet = false;
    bool has_url = read_startup_args(start_url, sizeof(start_url), start_trig, sizeof(start_trig), &start_quiet);
    HelmLinuxPost("app", "started", has_url ? "link" : "");
    if (has_url) HelmLinuxPost("app", "link", start_url);
    if (start_trig[0]) HelmLinuxHandleTrigger(start_trig);

    if (HelmLinuxUiReady()) {
        HelmLinuxUiRunLoop(wake_pipe[0], sig_fd, inst_sock, HelmLinuxTrayFd(), HelmLinuxPowerFd());
    } else {
        while (!stopping) {
            struct pollfd fds[5];
            int nfds = 0;
            int wake_ix = -1, sig_ix = -1, inst_ix = -1, dbus_ix = -1, pwr_ix = -1;
            if (wake_pipe[0] >= 0) { wake_ix = nfds; fds[nfds++] = (struct pollfd){ .fd = wake_pipe[0], .events = POLLIN }; }
            if (sig_fd >= 0)       { sig_ix  = nfds; fds[nfds++] = (struct pollfd){ .fd = sig_fd,       .events = POLLIN }; }
            if (inst_sock >= 0)    { inst_ix = nfds; fds[nfds++] = (struct pollfd){ .fd = inst_sock,    .events = POLLIN }; }
            int dfd = HelmLinuxTrayFd();
            if (dfd >= 0)          { dbus_ix = nfds; fds[nfds++] = (struct pollfd){ .fd = dfd,          .events = POLLIN }; }
            int pfd = HelmLinuxPowerFd();
            if (pfd >= 0)          { pwr_ix  = nfds; fds[nfds++] = (struct pollfd){ .fd = pfd,          .events = POLLIN }; }

            int rc = poll(fds, (nfds_t)nfds, 100);
            if (rc < 0 && errno == EINTR) continue;

            if (wake_ix >= 0 && (fds[wake_ix].revents & POLLIN)) HelmLinuxHandleWakeFd();
            if (sig_ix >= 0 && (fds[sig_ix].revents & POLLIN))   HelmLinuxHandleSignalFd();
            if (inst_ix >= 0 && (fds[inst_ix].revents & POLLIN)) HelmLinuxHandleInstanceFd();
            (void)dbus_ix;
            (void)pwr_ix;
            HelmLinuxTrayPump();
            HelmLinuxNoticesPump(HelmLinuxSessionBus());
            HelmLinuxPowerPump();
        }
    }

    if (inst_sock >= 0) { close(inst_sock); inst_sock = -1; }
    if (inst_sock_path[0]) unlink(inst_sock_path);
    HelmLinuxPowerStop();
    HelmLinuxNoticesStop();
    HelmLinuxTrayStop();
    _exit(0);
}

void helm_exit(void) {
    stopping = 1;
    HelmLinuxWake();
    HelmLinuxUiStopLoop();
}

void helm_fail(const uint8_t *why, size_t length) {
    if (why && length) {
        size_t _r = fwrite(why, 1, length, stderr);
        (void)_r;
        fputc('\n', stderr);
    }
    _exit(1);
}

// --- Bundle / packaging metadata ----------------------------------------------------------------------------------------

static bool resolve_resources_dir(char *out, size_t cap) {
    const char *env_dir = getenv("HELM_RESOURCES_DIR");
    if (env_dir && *env_dir) {
        snprintf(out, cap, "%s", env_dir);
        return true;
    }
    char exe[PATH_MAX];
    ssize_t n = readlink("/proc/self/exe", exe, sizeof(exe) - 1);
    if (n <= 0) return false;
    exe[n] = '\0';
    char *slash = strrchr(exe, '/');
    if (!slash) return false;
    *slash = '\0';
    // Packaged AppImage / .deb layout puts `resources/` beside the executable (or in `../share/helm`).
    char cand[PATH_MAX];
    snprintf(cand, sizeof(cand), "%s/resources", exe);
    struct stat st;
    if (stat(cand, &st) == 0 && S_ISDIR(st.st_mode)) { snprintf(out, cap, "%s", cand); return true; }
    snprintf(out, cap, "%s", exe);
    return true;
}

bool HelmLinuxBundleValue(const char *key, char *out, size_t cap) {
    char res[PATH_MAX] = "";
    resolve_resources_dir(res, sizeof(res));

    if (strcmp(key, "arch") == 0) {
#if defined(__aarch64__)
        snprintf(out, cap, "arm64");
#else
        snprintf(out, cap, "x64");
#endif
        return true;
    }
    if (strcmp(key, "resources") == 0) {
        if (!res[0]) return false;
        snprintf(out, cap, "%s", res);
        return true;
    }
    if (strcmp(key, "path") == 0) {
        const char *appimage = getenv("APPIMAGE");
        if (appimage && *appimage) { snprintf(out, cap, "%s", appimage); return true; }
        ssize_t n = readlink("/proc/self/exe", out, cap - 1);
        if (n > 0) { out[n] = '\0'; return true; }
        return false;
    }
    if (strcmp(key, "version") == 0) {
        const char *v = getenv("HELM_VERSION");
        if (v && *v) { snprintf(out, cap, "%s", v); return true; }
        char f[PATH_MAX];
        if (res[0] && snprintf(f, sizeof(f), "%s/VERSION", res) < (int)sizeof(f) && read_small_file(f, out, cap)) return true;
        snprintf(out, cap, "0.0.0-linux-dev");
        return true;
    }
    if (strcmp(key, "id") == 0) {
        const char *v = getenv("HELM_BUNDLE_ID");
        if (v && *v) { snprintf(out, cap, "%s", v); return true; }
        char f[PATH_MAX];
        if (res[0] && snprintf(f, sizeof(f), "%s/BUNDLE_ID", res) < (int)sizeof(f) && read_small_file(f, out, cap)) return true;
        snprintf(out, cap, "dev.helm.linux.test");
        return true;
    }
    if (strcmp(key, "install") == 0) {
        const char *v = getenv("HELM_INSTALL_KIND");
        if (v && *v) { snprintf(out, cap, "%s", v); return true; }
        const char *appimage = getenv("APPIMAGE");
        if (appimage && *appimage) { snprintf(out, cap, "appimage"); return true; }
        char f[PATH_MAX];
        if (res[0] && snprintf(f, sizeof(f), "%s/INSTALL_KIND", res) < (int)sizeof(f) && read_small_file(f, out, cap)) return true;
        return false;
    }
    if (strcmp(key, "HelmSentryDSN") == 0) {
        char f[PATH_MAX];
        return res[0] && snprintf(f, sizeof(f), "%s/SENTRY_DSN", res) < (int)sizeof(f) && read_small_file(f, out, cap);
    }
    if (strcmp(key, "HelmBackendSentryDSN") == 0) {
        char f[PATH_MAX];
        return res[0] && snprintf(f, sizeof(f), "%s/BACKEND_SENTRY_DSN", res) < (int)sizeof(f) && read_small_file(f, out, cap);
    }
    return false;
}

bool HelmLinuxIsReleased(void) {
    char id[128] = "";
    return HelmLinuxBundleValue("id", id, sizeof(id)) && strcmp(id, "dev.helm.desktop") == 0;
}

int64_t helm_bundle(const uint8_t *what, size_t length, uint8_t *out, size_t room) {
    char key[128];
    if (length >= sizeof(key)) return 0;
    memcpy(key, what, length);
    key[length] = '\0';
    char val[PATH_MAX] = "";
    if (!HelmLinuxBundleValue(key, val, sizeof(val))) return 0;
    return HelmLinuxGive(val, strlen(val), out, room);
}

// --- Files, timezone, autostart, Ardia, reveal, dialogs -----------------------------------------------------------------

void helm_private_file(const uint8_t *path, size_t length) {
    char file[PATH_MAX];
    if (length == 0 || length >= sizeof(file)) return;
    memcpy(file, path, length);
    file[length] = '\0';
    char *slash = strrchr(file, '/');
    if (slash && slash > file) {
        *slash = '\0';
        HelmLinuxMkdirP(file, 0700);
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
    if (slash) { *slash = '\0'; HelmLinuxMkdirP(dir, 0755); }
    char exec_path[PATH_MAX] = "";
    if (!HelmLinuxBundleValue("path", exec_path, sizeof(exec_path)) || !exec_path[0]) return 0;
    FILE *f = fopen(p, "w");
    if (!f) return 0;
    fprintf(f, "[Desktop Entry]\nType=Application\nName=Helm\nExec=\"%s\" --helm-quiet\nIcon=helm\nX-GNOME-Autostart-enabled=true\n", exec_path);
    fclose(f);
    return 1;
}

void helm_open_in(const uint8_t *app, size_t app_len, const uint8_t *url, size_t url_len,
                  const uint8_t *to, size_t to_len, const uint8_t *kind, size_t kind_len) {
    char name[PATH_MAX] = "", address[8192] = "", who[64] = "", what[64] = "";
    if (app_len < sizeof(name)) { memcpy(name, app, app_len); name[app_len] = '\0'; }
    if (url_len < sizeof(address)) { memcpy(address, url, url_len); address[url_len] = '\0'; }
    if (to_len < sizeof(who)) { memcpy(who, to, to_len); who[to_len] = '\0'; }
    if (kind_len < sizeof(what)) { memcpy(what, kind, kind_len); what[kind_len] = '\0'; }

    char exe[PATH_MAX] = "";
    if (name[0] == '/' && access(name, X_OK) == 0) {
        snprintf(exe, sizeof(exe), "%s", name);
    } else if (strcmp(name, "dev.ardia.browser") == 0 || strcmp(name, "ardia") == 0) {
        HelmLinuxFindExecutable("ardia", exe, sizeof(exe));
    } else if (name[0]) {
        HelmLinuxFindExecutable(name, exe, sizeof(exe));
    }
    if (!exe[0]) {
        HelmLinuxPost(who, what, "no");
        return;
    }
    if (address[0]) {
        char *argv[] = { exe, address, NULL };
        HelmLinuxSpawnDetached(exe, argv);
    } else {
        char *argv[] = { exe, NULL };
        HelmLinuxSpawnDetached(exe, argv);
    }
    HelmLinuxPost(who, what, "yes");
}

void helm_reveal(const uint8_t *path, size_t length) {
    char p[PATH_MAX];
    if (length == 0 || length >= sizeof(p)) return;
    memcpy(p, path, length);
    p[length] = '\0';
    HelmLinuxOpenFolderDbus(p, true);
}

void helm_tray_menu(const uint8_t *json, size_t length) {
    HelmLinuxTrayApplyMenu((const char *)json, length);
}

void helm_tray_title(const uint8_t *title, size_t title_len, const uint8_t *tip, size_t tip_len) {
    HelmLinuxTrayApplyTitle((const char *)title, title_len, (const char *)tip, tip_len);
}

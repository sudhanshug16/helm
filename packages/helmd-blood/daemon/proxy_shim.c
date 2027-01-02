#define _POSIX_C_SOURCE 200809L
#include <arpa/inet.h>
#include <ctype.h>
#include <errno.h>
#include <fcntl.h>
#include <netinet/in.h>
#include <netinet/tcp.h>
#include <poll.h>
#include <pthread.h>
#include <signal.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/types.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>

#ifndef INADDR_LOOPBACK
#define INADDR_LOOPBACK ((uint32_t)0x7f000001U)
#endif

typedef struct {
    int listen_fd;
    uint16_t public_port;
    uint16_t upstream_port;
    uint16_t worker_port;
    int allow_fault_inject;
    volatile sig_atomic_t stop;

    /* Worker process supervision */
    pthread_mutex_t worker_mu;
    pid_t worker_pid;
    char *worker_argv[24];
    int worker_argc;
    uint64_t worker_restarts;
    uint64_t last_restart_us;
} ProxyState;

static ProxyState *g_state = NULL;

static void handle_stop_sig(int sig) {
    (void)sig;
    if (g_state) {
        g_state->stop = 1;
        if (g_state->listen_fd >= 0) {
            shutdown(g_state->listen_fd, SHUT_RDWR);
        }
    }
}

static uint64_t mono_us(void) {
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return (uint64_t)ts.tv_sec * 1000000ULL + (uint64_t)(ts.tv_nsec / 1000L);
}

static int connect_loopback(uint16_t port) {
    int fd = socket(AF_INET, SOCK_STREAM, 0);
    if (fd < 0) return -1;
    int one = 1;
    setsockopt(fd, IPPROTO_TCP, TCP_NODELAY, &one, sizeof(one));
    struct sockaddr_in addr;
    memset(&addr, 0, sizeof(addr));
    addr.sin_family = AF_INET;
    addr.sin_port = htons(port);
    addr.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
    if (connect(fd, (struct sockaddr *)&addr, sizeof(addr)) < 0) {
        close(fd);
        return -1;
    }
    return fd;
}

static int write_all_fd(int fd, const uint8_t *buf, size_t len) {
    size_t off = 0;
    while (off < len) {
        ssize_t n = send(fd, buf + off, len - off, 0);
        if (n < 0) {
            if (errno == EINTR) continue;
            return -1;
        }
        if (n == 0) return -1;
        off += (size_t)n;
    }
    return 0;
}

static int ping_port_ready(uint16_t port, const char *path) {
    int fd = connect_loopback(port);
    if (fd < 0) return 0;
    char req[256];
    int n = snprintf(req, sizeof(req), "GET %s HTTP/1.1\r\nHost: 127.0.0.1:%u\r\nConnection: close\r\n\r\n", path, (unsigned)port);
    if (write_all_fd(fd, (const uint8_t *)req, (size_t)n) < 0) {
        close(fd);
        return 0;
    }
    struct pollfd pfd = { .fd = fd, .events = POLLIN };
    char resp[128];
    int ok = 0;
    if (poll(&pfd, 1, 200) > 0) {
        ssize_t r = recv(fd, resp, sizeof(resp) - 1, 0);
        if (r > 0) {
            resp[r] = '\0';
            if (strstr(resp, "200") != NULL) ok = 1;
        }
    }
    close(fd);
    return ok;
}

static int spawn_worker_locked(ProxyState *st) {
    uint64_t t0 = mono_us();
    if (st->worker_pid > 0) {
        int status = 0;
        pid_t w = waitpid(st->worker_pid, &status, WNOHANG);
        if (w == 0) {
            /* Still alive? Check if responsive */
            if (ping_port_ready(st->worker_port, "/_worker_ping")) {
                return 0;
            }
            kill(st->worker_pid, SIGKILL);
            waitpid(st->worker_pid, &status, 0);
        }
        st->worker_pid = -1;
    }
    pid_t pid = fork();
    if (pid < 0) return -1;
    if (pid == 0) {
        /* Close inherited listen_fd in worker */
        if (st->listen_fd >= 0) close(st->listen_fd);
        execv(st->worker_argv[0], st->worker_argv);
        _exit(127);
    }
    st->worker_pid = pid;
    /* Wait up to 3 seconds for worker to bind & answer /_worker_ping */
    for (int i = 0; i < 600; i++) {
        int status = 0;
        if (waitpid(pid, &status, WNOHANG) == pid) {
            st->worker_pid = -1;
            return -1;
        }
        if (ping_port_ready(st->worker_port, "/_worker_ping")) {
            st->last_restart_us = mono_us() - t0;
            st->worker_restarts++;
            return 0;
        }
        struct timespec sl = { .tv_sec = 0, .tv_nsec = 2000000L }; /* 2ms */
        nanosleep(&sl, NULL);
    }
    return -1;
}

static int ensure_worker_ready(ProxyState *st) {
    pthread_mutex_lock(&st->worker_mu);
    int rc = 0;
    if (st->worker_pid <= 0 || waitpid(st->worker_pid, NULL, WNOHANG) == st->worker_pid) {
        st->worker_pid = -1;
        rc = spawn_worker_locked(st);
    }
    pthread_mutex_unlock(&st->worker_mu);
    return rc;
}

static int restart_worker(ProxyState *st) {
    pthread_mutex_lock(&st->worker_mu);
    int rc = spawn_worker_locked(st);
    pthread_mutex_unlock(&st->worker_mu);
    return rc;
}

static int ascii_strncasecmp(const char *a, const char *b, size_t n) {
    for (size_t i = 0; i < n; i++) {
        int ca = tolower((unsigned char)a[i]);
        int cb = tolower((unsigned char)b[i]);
        if (ca != cb) return ca - cb;
        if (ca == 0) return 0;
    }
    return 0;
}

static const char *find_header_value(const char *head, size_t head_len, const char *name, size_t *out_len) {
    size_t nlen = strlen(name);
    const char *p = head;
    const char *end = head + head_len;
    /* Skip request line */
    const char *nl = memchr(p, '\n', (size_t)(end - p));
    if (!nl) return NULL;
    p = nl + 1;
    while (p < end) {
        const char *line_end = memchr(p, '\n', (size_t)(end - p));
        if (!line_end) break;
        size_t line_len = (size_t)(line_end - p);
        if (line_len > 0 && p[line_len - 1] == '\r') line_len--;
        if (line_len == 0) break;
        if (line_len > nlen && p[nlen] == ':' && ascii_strncasecmp(p, name, nlen) == 0) {
            const char *v = p + nlen + 1;
            const char *ve = p + line_len;
            while (v < ve && (*v == ' ' || *v == '\t')) v++;
            while (ve > v && (ve[-1] == ' ' || ve[-1] == '\t')) ve--;
            *out_len = (size_t)(ve - v);
            return v;
        }
        p = line_end + 1;
    }
    return NULL;
}

/* Extract `"method":"..."` from a small JSON-RPC request body (pure scan, no alloc). */
static int extract_rpc_method(const char *body, size_t len, char *out, size_t out_cap) {
    for (size_t i = 0; i + 10 < len; i++) {
        if (body[i] == '"' && i + 8 < len && memcmp(body + i, "\"method\"", 8) == 0) {
            size_t j = i + 8;
            while (j < len && (body[j] == ' ' || body[j] == '\t' || body[j] == '\r' || body[j] == '\n')) j++;
            if (j >= len || body[j] != ':') continue;
            j++;
            while (j < len && (body[j] == ' ' || body[j] == '\t' || body[j] == '\r' || body[j] == '\n')) j++;
            if (j >= len || body[j] != '"') continue;
            j++;
            size_t k = 0;
            while (j < len && body[j] != '"' && k + 1 < out_cap) {
                if (body[j] == '\\') return 0;
                out[k++] = body[j++];
            }
            if (j < len && body[j] == '"') {
                out[k] = '\0';
                return 1;
            }
        }
    }
    return 0;
}

static int is_blood_rpc_method(const char *m, int allow_fault_inject) {
    if (strcmp(m, "system.health") == 0) return 1;
    if (strcmp(m, "quietTime.get") == 0) return 1;
    if (strcmp(m, "quietTime.set") == 0) return 1;
    if (strcmp(m, "runPlacement.get") == 0) return 1;
    if (strcmp(m, "runPlacement.set") == 0) return 1;
    if (allow_fault_inject && strcmp(m, "_test.trap") == 0) return 1;
    return 0;
}

/* Ensure an HTTP/1.1 non-Upgrade response head explicitly contains `Connection: close` so clients never reuse closed sockets. */
static size_t rewrite_response_head_close(const char *head, size_t head_len, char *out, size_t out_cap) {
    size_t out_len = 0;
    const char *p = head;
    const char *end = head + head_len;
    int first_line = 1;
    int saw_conn = 0;
    while (p < end) {
        const char *nl = memchr(p, '\n', (size_t)(end - p));
        if (!nl) break;
        size_t line_len = (size_t)(nl - p);
        size_t clean_len = (line_len > 0 && p[line_len - 1] == '\r') ? line_len - 1 : line_len;
        if (first_line) {
            first_line = 0;
            if (out_len + clean_len + 2 >= out_cap) return 0;
            memcpy(out + out_len, p, clean_len);
            out_len += clean_len;
            out[out_len++] = '\r';
            out[out_len++] = '\n';
            p = nl + 1;
            continue;
        }
        if (clean_len == 0) {
            if (!saw_conn) {
                const char *cc = "Connection: close\r\n";
                size_t ccl = strlen(cc);
                if (out_len + ccl + 2 >= out_cap) return 0;
                memcpy(out + out_len, cc, ccl);
                out_len += ccl;
            }
            if (out_len + 2 >= out_cap) return 0;
            out[out_len++] = '\r';
            out[out_len++] = '\n';
            break;
        }
        if (clean_len >= 11 && ascii_strncasecmp(p, "connection:", 11) == 0) {
            saw_conn = 1;
            const char *cc = "Connection: close\r\n";
            size_t ccl = strlen(cc);
            if (out_len + ccl >= out_cap) return 0;
            memcpy(out + out_len, cc, ccl);
            out_len += ccl;
            p = nl + 1;
            continue;
        }
        if (clean_len >= 11 && ascii_strncasecmp(p, "keep-alive:", 11) == 0) {
            p = nl + 1;
            continue;
        }
        if (out_len + clean_len + 2 >= out_cap) return 0;
        memcpy(out + out_len, p, clean_len);
        out_len += clean_len;
        out[out_len++] = '\r';
        out[out_len++] = '\n';
        p = nl + 1;
    }
    return out_len;
}

/* Splice client_fd <-> backend_fd bidirectionally. For non-Upgrade HTTP, inject Connection: close into response headers. */
static void splice_bidirectional(int cfd, int ufd, int force_resp_close) {
    uint8_t buf[16384];
    uint8_t rhead[32768];
    size_t rhead_len = 0;
    int resp_head_done = !force_resp_close;
    int c_open = 1, u_open = 1;
    while (c_open || u_open) {
        struct pollfd pfds[2];
        int nfds = 0;
        int c_idx = -1, u_idx = -1;
        if (c_open) {
            c_idx = nfds++;
            pfds[c_idx].fd = cfd;
            pfds[c_idx].events = POLLIN;
            pfds[c_idx].revents = 0;
        }
        if (u_open) {
            u_idx = nfds++;
            pfds[u_idx].fd = ufd;
            pfds[u_idx].events = POLLIN;
            pfds[u_idx].revents = 0;
        }
        int pr = poll(pfds, (nfds_t)nfds, 30000);
        if (pr < 0) {
            if (errno == EINTR) continue;
            break;
        }
        if (pr == 0) continue;

        if (c_idx >= 0 && (pfds[c_idx].revents & (POLLIN | POLLHUP | POLLERR))) {
            ssize_t n = recv(cfd, buf, sizeof(buf), 0);
            if (n > 0) {
                if (write_all_fd(ufd, buf, (size_t)n) < 0) break;
            } else {
                c_open = 0;
                shutdown(ufd, SHUT_WR);
                if (pfds[c_idx].revents & POLLERR) break;
            }
        }
        if (u_idx >= 0 && (pfds[u_idx].revents & (POLLIN | POLLHUP | POLLERR))) {
            ssize_t n = recv(ufd, buf, sizeof(buf), 0);
            if (n > 0) {
                if (!resp_head_done) {
                    if (rhead_len + (size_t)n <= sizeof(rhead)) {
                        memcpy(rhead + rhead_len, buf, (size_t)n);
                        rhead_len += (size_t)n;
                        size_t hend = 0;
                        for (size_t i = 0; i + 3 < rhead_len; i++) {
                            if (rhead[i] == '\r' && rhead[i+1] == '\n' && rhead[i+2] == '\r' && rhead[i+3] == '\n') {
                                hend = i + 4;
                                break;
                            }
                        }
                        if (hend > 0) {
                            resp_head_done = 1;
                            char out_h[33000];
                            size_t ohl = rewrite_response_head_close((const char *)rhead, hend, out_h, sizeof(out_h));
                            if (ohl > 0) {
                                if (write_all_fd(cfd, (const uint8_t *)out_h, ohl) < 0) break;
                            } else {
                                if (write_all_fd(cfd, rhead, hend) < 0) break;
                            }
                            if (rhead_len > hend) {
                                if (write_all_fd(cfd, rhead + hend, rhead_len - hend) < 0) break;
                            }
                        }
                    } else {
                        /* Header unexpectedly > 32KiB; flush verbatim */
                        resp_head_done = 1;
                        if (rhead_len > 0 && write_all_fd(cfd, rhead, rhead_len) < 0) break;
                        if (write_all_fd(cfd, buf, (size_t)n) < 0) break;
                    }
                } else {
                    if (write_all_fd(cfd, buf, (size_t)n) < 0) break;
                }
            } else {
                if (!resp_head_done && rhead_len > 0) {
                    write_all_fd(cfd, rhead, rhead_len);
                }
                u_open = 0;
                shutdown(cfd, SHUT_WR);
                break;
            }
        }
    }
}

/* Rewrite ONLY exact own-port loopback Host/Origin (:public_port -> :upstream_port) and force Connection: close on non-Upgrade HTTP. */
static size_t rewrite_head_for_upstream(
    const char *head,
    size_t head_len,
    uint16_t public_port,
    uint16_t upstream_port,
    int is_upgrade,
    char *out,
    size_t out_cap
) {
    char pub_127[32], up_127[32], pub_loc[32], up_loc[32];
    snprintf(pub_127, sizeof(pub_127), "127.0.0.1:%u", (unsigned)public_port);
    snprintf(up_127, sizeof(up_127), "127.0.0.1:%u", (unsigned)upstream_port);
    snprintf(pub_loc, sizeof(pub_loc), "localhost:%u", (unsigned)public_port);
    snprintf(up_loc, sizeof(up_loc), "localhost:%u", (unsigned)upstream_port);

    size_t out_len = 0;
    const char *p = head;
    const char *end = head + head_len;
    int first_line = 1;
    int saw_conn = 0;

    while (p < end) {
        const char *nl = memchr(p, '\n', (size_t)(end - p));
        if (!nl) break;
        size_t line_len = (size_t)(nl - p);
        size_t clean_len = (line_len > 0 && p[line_len - 1] == '\r') ? line_len - 1 : line_len;

        if (first_line) {
            first_line = 0;
            if (out_len + clean_len + 2 >= out_cap) return 0;
            memcpy(out + out_len, p, clean_len);
            out_len += clean_len;
            out[out_len++] = '\r';
            out[out_len++] = '\n';
            p = nl + 1;
            continue;
        }
        if (clean_len == 0) {
            /* End of headers */
            if (!is_upgrade && !saw_conn) {
                const char *cc = "Connection: close\r\n";
                size_t ccl = strlen(cc);
                if (out_len + ccl + 2 >= out_cap) return 0;
                memcpy(out + out_len, cc, ccl);
                out_len += ccl;
            }
            if (out_len + 2 >= out_cap) return 0;
            out[out_len++] = '\r';
            out[out_len++] = '\n';
            break;
        }
        if (!is_upgrade && clean_len >= 11 && ascii_strncasecmp(p, "connection:", 11) == 0) {
            saw_conn = 1;
            const char *cc = "Connection: close\r\n";
            size_t ccl = strlen(cc);
            if (out_len + ccl >= out_cap) return 0;
            memcpy(out + out_len, cc, ccl);
            out_len += ccl;
            p = nl + 1;
            continue;
        }

        /* Only rewrite exact own-port loopback inside Host: or Origin: when upstream_port != public_port */
        int is_host = (upstream_port != public_port) && (clean_len >= 5 && ascii_strncasecmp(p, "host:", 5) == 0);
        int is_orig = (upstream_port != public_port) && (clean_len >= 7 && ascii_strncasecmp(p, "origin:", 7) == 0);
        if (is_host || is_orig) {
            char line_buf[1024];
            if (clean_len < sizeof(line_buf)) {
                memcpy(line_buf, p, clean_len);
                line_buf[clean_len] = '\0';
                char *hit = strstr(line_buf, pub_127);
                const char *rep = up_127;
                size_t pub_l = strlen(pub_127);
                if (!hit) {
                    hit = strstr(line_buf, pub_loc);
                    rep = up_loc;
                    pub_l = strlen(pub_loc);
                }
                if (hit) {
                    size_t prefix = (size_t)(hit - line_buf);
                    size_t rep_l = strlen(rep);
                    size_t suffix = clean_len - prefix - pub_l;
                    if (out_len + prefix + rep_l + suffix + 2 < out_cap) {
                        memcpy(out + out_len, line_buf, prefix); out_len += prefix;
                        memcpy(out + out_len, rep, rep_l); out_len += rep_l;
                        memcpy(out + out_len, hit + pub_l, suffix); out_len += suffix;
                        out[out_len++] = '\r'; out[out_len++] = '\n';
                        p = nl + 1;
                        continue;
                    }
                }
            }
        }

        if (out_len + clean_len + 2 >= out_cap) return 0;
        memcpy(out + out_len, p, clean_len);
        out_len += clean_len;
        out[out_len++] = '\r';
        out[out_len++] = '\n';
        p = nl + 1;
    }
    return out_len;
}

typedef struct {
    ProxyState *st;
    int cfd;
} ConnArgs;

static void forward_to_worker(ProxyState *st, int cfd, const uint8_t *raw_req, size_t raw_len) {
    if (ensure_worker_ready(st) != 0) {
        const char *err = "HTTP/1.1 503 Service Unavailable\r\nContent-Type: application/json\r\nConnection: close\r\nContent-Length: 42\r\n\r\n{\"ok\":false,\"error\":\"worker unavailable\"}";
        write_all_fd(cfd, (const uint8_t *)err, strlen(err));
        return;
    }
    int wfd = connect_loopback(st->worker_port);
    if (wfd < 0) {
        /* Try one immediate respawn in case worker just died */
        if (restart_worker(st) == 0) {
            wfd = connect_loopback(st->worker_port);
        }
    }
    if (wfd < 0) {
        const char *err = "HTTP/1.1 503 Service Unavailable\r\nContent-Type: application/json\r\nConnection: close\r\nContent-Length: 42\r\n\r\n{\"ok\":false,\"error\":\"worker unavailable\"}";
        write_all_fd(cfd, (const uint8_t *)err, strlen(err));
        return;
    }
    if (write_all_fd(wfd, raw_req, raw_len) < 0) {
        close(wfd);
        restart_worker(st);
        const char *err = "HTTP/1.1 500 Internal Server Error\r\nContent-Type: application/json\r\nConnection: close\r\nContent-Length: 79\r\n\r\n{\"id\":\"\",\"ok\":false,\"error\":{\"code\":\"internal\",\"message\":\"worker write error\"}}";
        write_all_fd(cfd, (const uint8_t *)err, strlen(err));
        return;
    }

    uint8_t buf[16384];
    uint8_t rhead[32768];
    size_t rhead_len = 0;
    int resp_head_done = 0;
    size_t total_sent = 0;
    while (1) {
        ssize_t n = recv(wfd, buf, sizeof(buf), 0);
        if (n > 0) {
            total_sent += (size_t)n;
            if (!resp_head_done) {
                if (rhead_len + (size_t)n <= sizeof(rhead)) {
                    memcpy(rhead + rhead_len, buf, (size_t)n);
                    rhead_len += (size_t)n;
                    size_t hend = 0;
                    for (size_t i = 0; i + 3 < rhead_len; i++) {
                        if (rhead[i] == '\r' && rhead[i+1] == '\n' && rhead[i+2] == '\r' && rhead[i+3] == '\n') {
                            hend = i + 4;
                            break;
                        }
                    }
                    if (hend > 0) {
                        resp_head_done = 1;
                        char out_h[33000];
                        size_t ohl = rewrite_response_head_close((const char *)rhead, hend, out_h, sizeof(out_h));
                        if (ohl > 0) {
                            if (write_all_fd(cfd, (const uint8_t *)out_h, ohl) < 0) break;
                        } else {
                            if (write_all_fd(cfd, rhead, hend) < 0) break;
                        }
                        if (rhead_len > hend) {
                            if (write_all_fd(cfd, rhead + hend, rhead_len - hend) < 0) break;
                        }
                    }
                } else {
                    resp_head_done = 1;
                    if (rhead_len > 0 && write_all_fd(cfd, rhead, rhead_len) < 0) break;
                    if (write_all_fd(cfd, buf, (size_t)n) < 0) break;
                }
            } else {
                if (write_all_fd(cfd, buf, (size_t)n) < 0) break;
            }
        } else {
            if (!resp_head_done && rhead_len > 0) {
                write_all_fd(cfd, rhead, rhead_len);
            }
            break;
        }
    }
    close(wfd);

    if (total_sent == 0) {
        /* Worker trapped (exit 101) mid-request! Send clean 500 JSON to this client and respawn worker immediately. */
        restart_worker(st);
        char body[256];
        int bl = snprintf(
            body, sizeof(body),
            "{\"id\":\"\",\"ok\":false,\"error\":{\"code\":\"internal\",\"message\":\"worker trapped and recovered\",\"restartUs\":%llu,\"restarts\":%llu}}",
            (unsigned long long)st->last_restart_us,
            (unsigned long long)st->worker_restarts
        );
        char resp[512];
        int rl = snprintf(
            resp, sizeof(resp),
            "HTTP/1.1 500 Internal Server Error\r\nContent-Type: application/json\r\nConnection: close\r\nContent-Length: %d\r\n\r\n%s",
            bl, body
        );
        write_all_fd(cfd, (const uint8_t *)resp, (size_t)rl);
    }
}

static void *conn_thread(void *arg) {
    ConnArgs *ca = (ConnArgs *)arg;
    ProxyState *st = ca->st;
    int cfd = ca->cfd;
    free(ca);

    int one = 1;
    setsockopt(cfd, IPPROTO_TCP, TCP_NODELAY, &one, sizeof(one));

    /* Read HTTP/1.1 request head up to 32 KiB */
    size_t cap = 32768;
    uint8_t *buf = (uint8_t *)malloc(cap);
    if (!buf) { close(cfd); return NULL; }
    size_t got = 0;
    size_t head_end = 0;
    while (got < cap) {
        struct pollfd pfd = { .fd = cfd, .events = POLLIN };
        int pr = poll(&pfd, 1, 15000);
        if (pr <= 0) break;
        ssize_t n = recv(cfd, buf + got, cap - got, 0);
        if (n <= 0) break;
        got += (size_t)n;
        /* Look for \r\n\r\n */
        for (size_t i = (got > 4 ? (got - (size_t)n > 3 ? got - (size_t)n - 3 : 0) : 0); i + 3 < got; i++) {
            if (buf[i] == '\r' && buf[i+1] == '\n' && buf[i+2] == '\r' && buf[i+3] == '\n') {
                head_end = i + 4;
                break;
            }
        }
        if (head_end > 0) break;
    }

    if (head_end == 0) {
        free(buf);
        close(cfd);
        return NULL;
    }

    /* Parse method and target path from request line */
    char method[16] = {0};
    char target[1024] = {0};
    const char *line_end = memchr(buf, '\r', head_end);
    if (line_end) {
        size_t l = (size_t)(line_end - (const char *)buf);
        const char *sp1 = memchr(buf, ' ', l);
        if (sp1) {
            size_t ml = (size_t)(sp1 - (const char *)buf);
            if (ml < sizeof(method)) memcpy(method, buf, ml);
            const char *p2 = sp1 + 1;
            const char *sp2 = memchr(p2, ' ', (size_t)(line_end - p2));
            if (sp2) {
                size_t tl = (size_t)(sp2 - p2);
                if (tl < sizeof(target)) memcpy(target, p2, tl);
            }
        }
    }

    size_t upg_len = 0;
    const char *upg = find_header_value((const char *)buf, head_end, "upgrade", &upg_len);
    int is_upgrade = (upg != NULL && upg_len > 0);

    size_t auth_len = 0;
    const char *auth_hdr = find_header_value((const char *)buf, head_end, "authorization", &auth_len);
    size_t orig_len = 0;
    const char *orig_hdr = find_header_value((const char *)buf, head_end, "origin", &orig_len);
    size_t sfs_len = 0;
    const char *sfs_hdr = find_header_value((const char *)buf, head_end, "sec-fetch-site", &sfs_len);

    /* Route 1: Unauthenticated GET /health or GET /api/health -> Blood worker! */
    if (!is_upgrade && strcmp(method, "GET") == 0 &&
        (strcmp(target, "/health") == 0 || strcmp(target, "/api/health") == 0) &&
        auth_hdr == NULL && orig_hdr == NULL && sfs_hdr == NULL) {
        char req_copy[32768];
        size_t wl = rewrite_head_for_upstream((const char *)buf, head_end, st->public_port, st->public_port, 0, req_copy, sizeof(req_copy));
        if (wl > 0) {
            forward_to_worker(st, cfd, (const uint8_t *)req_copy, wl);
        }
        free(buf);
        close(cfd);
        return NULL;
    }

    /* Route 2: POST /api/rpc with small Content-Length <= 65536 -> inspect method! */
    if (!is_upgrade && strcmp(method, "POST") == 0 && strcmp(target, "/api/rpc") == 0) {
        size_t cl_len = 0;
        const char *cl_hdr = find_header_value((const char *)buf, head_end, "content-length", &cl_len);
        size_t te_len = 0;
        const char *te_hdr = find_header_value((const char *)buf, head_end, "transfer-encoding", &te_len);
        if (cl_hdr != NULL && te_hdr == NULL && cl_len > 0 && cl_len < 16) {
            char cl_str[20];
            memcpy(cl_str, cl_hdr, cl_len);
            cl_str[cl_len] = '\0';
            long content_len = strtol(cl_str, NULL, 10);
            if (content_len >= 0 && content_len <= 65536) {
                size_t total_need = head_end + (size_t)content_len;
                if (total_need > cap) {
                    uint8_t *nb = (uint8_t *)realloc(buf, total_need);
                    if (nb) { buf = nb; cap = total_need; }
                }
                while (got < total_need && got < cap) {
                    struct pollfd pfd = { .fd = cfd, .events = POLLIN };
                    if (poll(&pfd, 1, 15000) <= 0) break;
                    ssize_t n = recv(cfd, buf + got, total_need - got, 0);
                    if (n <= 0) break;
                    got += (size_t)n;
                }
                if (got >= total_need) {
                    char rpc_method[96] = {0};
                    if (extract_rpc_method((const char *)(buf + head_end), (size_t)content_len, rpc_method, sizeof(rpc_method)) &&
                        is_blood_rpc_method(rpc_method, st->allow_fault_inject)) {
                        /* Forward to isolated Blood worker (keep public_port Host/Origin intact for own-page loopback auth)! */
                        char head_rewritten[32768];
                        size_t hl = rewrite_head_for_upstream((const char *)buf, head_end, st->public_port, st->public_port, 0, head_rewritten, sizeof(head_rewritten));
                        if (hl > 0) {
                            uint8_t *full = (uint8_t *)malloc(hl + (size_t)content_len);
                            if (full) {
                                memcpy(full, head_rewritten, hl);
                                memcpy(full + hl, buf + head_end, (size_t)content_len);
                                forward_to_worker(st, cfd, full, hl + (size_t)content_len);
                                free(full);
                            }
                        }
                        free(buf);
                        close(cfd);
                        return NULL;
                    }
                }
            }
        }
    }

    /* Route 3: Pass-through EVERYTHING ELSE (HTTP streaming, WS upgrades, large uploads, Range, auth intact!) to TS upstream */
    int ufd = connect_loopback(st->upstream_port);
    if (ufd < 0) {
        const char *err = "HTTP/1.1 502 Bad Gateway\r\nContent-Type: application/json\r\nConnection: close\r\nContent-Length: 35\r\n\r\n{\"error\":\"upstream helmd down\"}";
        write_all_fd(cfd, (const uint8_t *)err, strlen(err));
        free(buf);
        close(cfd);
        return NULL;
    }

    char head_rewritten[32768];
    size_t hl = rewrite_head_for_upstream((const char *)buf, head_end, st->public_port, st->upstream_port, is_upgrade, head_rewritten, sizeof(head_rewritten));
    int ok = 0;
    if (hl > 0) {
        ok = (write_all_fd(ufd, (const uint8_t *)head_rewritten, hl) == 0);
        if (ok && got > head_end) {
            ok = (write_all_fd(ufd, buf + head_end, got - head_end) == 0);
        }
    }
    free(buf);

    if (ok) {
        splice_bidirectional(cfd, ufd, !is_upgrade);
    }
    close(ufd);
    close(cfd);
    return NULL;
}

uint16_t hproxy_pick_free_port(void) {
    int fd = socket(AF_INET, SOCK_STREAM, 0);
    if (fd < 0) return 0;
    struct sockaddr_in addr;
    memset(&addr, 0, sizeof(addr));
    addr.sin_family = AF_INET;
    addr.sin_port = 0;
    addr.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
    if (bind(fd, (struct sockaddr *)&addr, sizeof(addr)) < 0) {
        close(fd);
        return 0;
    }
    socklen_t alen = sizeof(addr);
    uint16_t port = 0;
    if (getsockname(fd, (struct sockaddr *)&addr, &alen) == 0) {
        port = ntohs(addr.sin_port);
    }
    close(fd);
    return port;
}

int32_t hproxy_run_supervisor(
    const char *bind_host,
    uint16_t public_port,
    uint16_t upstream_port,
    uint16_t worker_port,
    const char *self_exe,
    const char *data_dir,
    const char *db_path,
    int32_t allow_fault_inject
) {
    signal(SIGPIPE, SIG_IGN);
    ProxyState st;
    memset(&st, 0, sizeof(st));
    st.listen_fd = -1;
    st.public_port = public_port;
    st.upstream_port = upstream_port;
    st.worker_port = worker_port;
    st.allow_fault_inject = allow_fault_inject;
    st.worker_pid = -1;
    pthread_mutex_init(&st.worker_mu, NULL);

    char wport_str[16], pport_str[16];
    snprintf(wport_str, sizeof(wport_str), "%u", (unsigned)worker_port);
    snprintf(pport_str, sizeof(pport_str), "%u", (unsigned)public_port);

    int ac = 0;
    st.worker_argv[ac++] = (char *)self_exe;
    st.worker_argv[ac++] = "--worker";
    st.worker_argv[ac++] = "--port";
    st.worker_argv[ac++] = wport_str;
    st.worker_argv[ac++] = "--public-port";
    st.worker_argv[ac++] = pport_str;
    st.worker_argv[ac++] = "--data-dir";
    st.worker_argv[ac++] = (char *)data_dir;
    st.worker_argv[ac++] = "--db";
    st.worker_argv[ac++] = (char *)db_path;
    st.worker_argv[ac] = NULL;
    st.worker_argc = ac;

    /* Start initial isolated Blood worker */
    if (ensure_worker_ready(&st) != 0) {
        fprintf(stderr, "helmd-blood: failed to start initial worker\n");
        return 2;
    }

    int lfd = socket(AF_INET, SOCK_STREAM, 0);
    if (lfd < 0) return 3;
    int one = 1;
    setsockopt(lfd, SOL_SOCKET, SO_REUSEADDR, &one, sizeof(one));
    struct sockaddr_in addr;
    memset(&addr, 0, sizeof(addr));
    addr.sin_family = AF_INET;
    addr.sin_port = htons(public_port);
    if (bind_host && strcmp(bind_host, "0.0.0.0") == 0) {
        addr.sin_addr.s_addr = htonl(INADDR_ANY);
    } else {
        addr.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
    }
    if (bind(lfd, (struct sockaddr *)&addr, sizeof(addr)) < 0) {
        close(lfd);
        return 4;
    }
    if (listen(lfd, 256) < 0) {
        close(lfd);
        return 5;
    }
    st.listen_fd = lfd;
    g_state = &st;

    struct sigaction sa;
    memset(&sa, 0, sizeof(sa));
    sa.sa_handler = handle_stop_sig;
    sigaction(SIGTERM, &sa, NULL);
    sigaction(SIGINT, &sa, NULL);

    pthread_attr_t attr;
    pthread_attr_init(&attr);
    pthread_attr_setdetachstate(&attr, PTHREAD_CREATE_DETACHED);
    pthread_attr_setstacksize(&attr, 256 * 1024);

    while (!st.stop) {
        int cfd = accept(lfd, NULL, NULL);
        if (cfd < 0) {
            if (errno == EINTR) continue;
            if (st.stop) break;
            continue;
        }
        ConnArgs *ca = (ConnArgs *)malloc(sizeof(ConnArgs));
        if (!ca) { close(cfd); continue; }
        ca->st = &st;
        ca->cfd = cfd;
        pthread_t tid;
        if (pthread_create(&tid, &attr, conn_thread, ca) != 0) {
            free(ca);
            close(cfd);
        }
    }

    pthread_attr_destroy(&attr);
    close(lfd);
    g_state = NULL;

    pthread_mutex_lock(&st.worker_mu);
    if (st.worker_pid > 0) {
        kill(st.worker_pid, SIGTERM);
        int status = 0;
        for (int i = 0; i < 40; i++) {
            if (waitpid(st.worker_pid, &status, WNOHANG) == st.worker_pid) break;
            struct timespec sl = { .tv_sec = 0, .tv_nsec = 25000000L };
            nanosleep(&sl, NULL);
        }
        kill(st.worker_pid, SIGKILL);
        waitpid(st.worker_pid, &status, 0);
        st.worker_pid = -1;
    }
    pthread_mutex_unlock(&st.worker_mu);
    pthread_mutex_destroy(&st.worker_mu);
    return 0;
}

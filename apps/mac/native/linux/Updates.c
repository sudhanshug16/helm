// Linux updates & crash reporting:
// - helm_updates_fetch: TLS-verified resumable HTTP/HTTPS download via libcurl (no unaudited TLS).
// - helm_updates_sha256: streaming FIPS 180-4 SHA-256 (zero extra library dependency).
// - helm_report_watch / helm_report_facts / helm_report_send: stderr redirection, /proc/self/statm RSS, Sentry envelope POST.
#define _GNU_SOURCE
#include "HelmLinux.h"

#include <curl/curl.h>
#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/utsname.h>
#include <unistd.h>

// --- Streaming pure-C SHA-256 (FIPS 180-4) ------------------------------------------------------------------------------

typedef struct {
    uint32_t h[8];
    uint64_t bits;
    uint8_t  buf[64];
    size_t   used;
} Sha256Ctx;

static inline uint32_t rotr32(uint32_t x, unsigned int n) { return (x >> n) | (x << (32 - n)); }

static void sha256_init(Sha256Ctx *c) {
    c->h[0] = 0x6a09e667u; c->h[1] = 0xbb67ae85u; c->h[2] = 0x3c6ef372u; c->h[3] = 0xa54ff53au;
    c->h[4] = 0x510e527fu; c->h[5] = 0x9b05688cu; c->h[6] = 0x1f83d9abu; c->h[7] = 0x5be0cd19u;
    c->bits = 0; c->used = 0;
}

static void sha256_block(Sha256Ctx *c, const uint8_t b[64]) {
    static const uint32_t k[64] = {
        0x428a2f98u,0x71374491u,0xb5c0fbcfu,0xe9b5dba5u,0x3956c25bu,0x59f111f1u,0x923f82a4u,0xab1c5ed5u,
        0xd807aa98u,0x12835b01u,0x243185beu,0x550c7dc3u,0x72be5d74u,0x80deb1feu,0x9bdc06a7u,0xc19bf174u,
        0xe49b69c1u,0xefbe4786u,0x0fc19dc6u,0x240ca1ccu,0x2de92c6fu,0x4a7484aau,0x5cb0a9dcu,0x76f988dau,
        0x983e5152u,0xa831c66du,0xb00327c8u,0xbf597fc7u,0xc6e00bf3u,0xd5a79147u,0x06ca6351u,0x14292967u,
        0x27b70a85u,0x2e1b2138u,0x4d2c6dfcu,0x53380d13u,0x650a7354u,0x766a0abbu,0x81c2c92eu,0x92722c85u,
        0xa2bfe8a1u,0xa81a664bu,0xc24b8b70u,0xc76c51a3u,0xd192e819u,0xd6990624u,0xf40e3585u,0x106aa070u,
        0x19a4c116u,0x1e376c08u,0x2748774cu,0x34b0bcb5u,0x391c0cb3u,0x4ed8aa4au,0x5b9cca4fu,0x682e6ff3u,
        0x748f82eeu,0x78a5636fu,0x84c87814u,0x8cc70208u,0x90befffau,0xa4506cebu,0xbef9a3f7u,0xc67178f2u
    };
    uint32_t w[64];
    for (int i = 0; i < 16; i++) {
        w[i] = ((uint32_t)b[i * 4] << 24) | ((uint32_t)b[i * 4 + 1] << 16) |
               ((uint32_t)b[i * 4 + 2] << 8) | (uint32_t)b[i * 4 + 3];
    }
    for (int i = 16; i < 64; i++) {
        uint32_t s0 = rotr32(w[i - 15], 7) ^ rotr32(w[i - 15], 18) ^ (w[i - 15] >> 3);
        uint32_t s1 = rotr32(w[i - 2], 17) ^ rotr32(w[i - 2], 19) ^ (w[i - 2] >> 10);
        w[i] = w[i - 16] + s0 + w[i - 7] + s1;
    }
    uint32_t a = c->h[0], bb = c->h[1], cc = c->h[2], d = c->h[3];
    uint32_t e = c->h[4], f = c->h[5], g = c->h[6], h = c->h[7];
    for (int i = 0; i < 64; i++) {
        uint32_t S1 = rotr32(e, 6) ^ rotr32(e, 11) ^ rotr32(e, 25);
        uint32_t ch = (e & f) ^ ((~e) & g);
        uint32_t t1 = h + S1 + ch + k[i] + w[i];
        uint32_t S0 = rotr32(a, 2) ^ rotr32(a, 13) ^ rotr32(a, 22);
        uint32_t maj = (a & bb) ^ (a & cc) ^ (bb & cc);
        uint32_t t2 = S0 + maj;
        h = g; g = f; f = e; e = d + t1;
        d = cc; cc = bb; bb = a; a = t1 + t2;
    }
    c->h[0] += a; c->h[1] += bb; c->h[2] += cc; c->h[3] += d;
    c->h[4] += e; c->h[5] += f; c->h[6] += g; c->h[7] += h;
}

static void sha256_update(Sha256Ctx *c, const uint8_t *data, size_t len) {
    c->bits += (uint64_t)len * 8ULL;
    while (len > 0) {
        size_t take = 64 - c->used;
        if (take > len) take = len;
        memcpy(c->buf + c->used, data, take);
        c->used += take; data += take; len -= take;
        if (c->used == 64) { sha256_block(c, c->buf); c->used = 0; }
    }
}

static void sha256_final(Sha256Ctx *c, uint8_t out[32]) {
    c->buf[c->used++] = 0x80;
    if (c->used > 56) {
        memset(c->buf + c->used, 0, 64 - c->used);
        sha256_block(c, c->buf);
        c->used = 0;
    }
    memset(c->buf + c->used, 0, 56 - c->used);
    for (int i = 0; i < 8; i++) c->buf[56 + i] = (uint8_t)(c->bits >> (56 - i * 8));
    sha256_block(c, c->buf);
    for (int i = 0; i < 8; i++) {
        out[i * 4 + 0] = (uint8_t)(c->h[i] >> 24);
        out[i * 4 + 1] = (uint8_t)(c->h[i] >> 16);
        out[i * 4 + 2] = (uint8_t)(c->h[i] >> 8);
        out[i * 4 + 3] = (uint8_t)(c->h[i]);
    }
}

int64_t helm_updates_sha256(const uint8_t *path, size_t length, uint8_t *out, size_t room) {
    char p[PATH_MAX];
    if (length == 0 || length >= sizeof(p)) return 0;
    memcpy(p, path, length);
    p[length] = '\0';
    int fd = open(p, O_RDONLY | O_CLOEXEC);
    if (fd < 0) return 0;
    Sha256Ctx ctx;
    sha256_init(&ctx);
    uint8_t buf[65536];
    ssize_t n;
    while ((n = read(fd, buf, sizeof(buf))) > 0) sha256_update(&ctx, buf, (size_t)n);
    close(fd);
    if (n < 0) return 0;
    uint8_t digest[32];
    sha256_final(&ctx, digest);
    char hex[65];
    for (int i = 0; i < 32; i++) snprintf(hex + i * 2, 3, "%02x", digest[i]);
    return HelmLinuxGive(hex, 64, out, room);
}

// --- JSON string escaper ------------------------------------------------------------------------------------------------

static size_t json_escape(const char *s, char *out, size_t cap) {
    size_t n = 0;
    for (size_t i = 0; s && s[i] && n + 6 < cap; i++) {
        unsigned char c = (unsigned char)s[i];
        if (c == '"' || c == '\\') { out[n++] = '\\'; out[n++] = (char)c; }
        else if (c == '\n') { out[n++] = '\\'; out[n++] = 'n'; }
        else if (c == '\r') { out[n++] = '\\'; out[n++] = 'r'; }
        else if (c == '\t') { out[n++] = '\\'; out[n++] = 't'; }
        else if (c < 0x20) { continue; }
        else { out[n++] = (char)c; }
    }
    if (cap) out[n] = '\0';
    return n;
}

// --- libcurl resumable download (helm_updates_fetch) --------------------------------------------------------------------

typedef struct {
    int      fd;
    long     wanted;
    long     status;
    uint64_t got;
    uint64_t content_length;
    bool     has_encoding;
    char     etag[256];
    char     range[256];
    char     error[256];
    bool     aborted_status;
} DlState;

static void trim_crlf(char *s) {
    size_t n = strlen(s);
    while (n > 0 && (s[n - 1] == '\r' || s[n - 1] == '\n' || s[n - 1] == ' ' || s[n - 1] == '\t')) s[--n] = '\0';
}

static size_t dl_header_cb(char *buffer, size_t size, size_t nitems, void *userdata) {
    size_t total = size * nitems;
    DlState *st = (DlState *)userdata;
    char line[512];
    size_t copy = total < sizeof(line) - 1 ? total : sizeof(line) - 1;
    memcpy(line, buffer, copy);
    line[copy] = '\0';
    trim_crlf(line);

    if (strncmp(line, "HTTP/", 5) == 0) {
        // Reset per-response headers across redirects.
        long code = 0;
        const char *sp = strchr(line, ' ');
        if (sp) code = strtol(sp + 1, NULL, 10);
        st->status = code;
        st->etag[0] = '\0';
        st->range[0] = '\0';
        st->content_length = 0;
        st->has_encoding = false;
        return total;
    }
    if (strncasecmp(line, "ETag:", 5) == 0) {
        const char *v = line + 5;
        while (*v == ' ' || *v == '\t') v++;
        snprintf(st->etag, sizeof(st->etag), "%s", v);
    } else if (strncasecmp(line, "Content-Range:", 14) == 0) {
        const char *v = line + 14;
        while (*v == ' ' || *v == '\t') v++;
        snprintf(st->range, sizeof(st->range), "%s", v);
    } else if (strncasecmp(line, "Content-Encoding:", 17) == 0) {
        const char *v = line + 17;
        while (*v == ' ' || *v == '\t') v++;
        if (*v && strcasecmp(v, "identity") != 0) st->has_encoding = true;
    } else if (strncasecmp(line, "Content-Length:", 15) == 0) {
        const char *v = line + 15;
        while (*v == ' ' || *v == '\t') v++;
        long long cl = strtoll(v, NULL, 10);
        if (cl > 0) st->content_length = (uint64_t)cl;
    }
    return total;
}

static size_t dl_write_cb(char *ptr, size_t size, size_t nmemb, void *userdata) {
    size_t total = size * nmemb;
    DlState *st = (DlState *)userdata;
    if (st->status != st->wanted) {
        st->aborted_status = true;
        return 0;
    }
    size_t at = 0;
    while (at < total) {
        ssize_t n = write(st->fd, ptr + at, total - at);
        if (n < 0 && errno == EINTR) continue;
        if (n <= 0) {
            snprintf(st->error, sizeof(st->error), "%s", strerror(errno));
            return 0;
        }
        at += (size_t)n;
        st->got += (uint64_t)n;
    }
    return total;
}

static uint64_t parse_u64_json(const char *p, const char *end, const char **next) {
    uint64_t v = 0;
    while (p < end && *p >= '0' && *p <= '9') { v = v * 10 + (uint64_t)(*p - '0'); p++; }
    if (next) *next = p;
    return v;
}

int64_t helm_updates_fetch(const uint8_t *json, size_t length, uint8_t *out, size_t room) {
    char url[2048] = "", path[PATH_MAX] = "";
    uint64_t from = 0, silence_ms = 60000, most_ms = 600000;

    const char *p = (const char *)json, *end = p + length;
    p = HelmJsonSkipWs(p, end);
    if (p < end && *p == '{') {
        p++;
        while (p < end) {
            p = HelmJsonSkipWs(p, end);
            if (p >= end || *p == '}') break;
            if (*p == ',') { p++; continue; }
            char k[64] = "";
            p = HelmJsonParseStr(p, end, k, sizeof(k));
            if (!p) break;
            p = HelmJsonSkipWs(p, end);
            if (p >= end || *p != ':') break;
            p = HelmJsonSkipWs(p + 1, end);
            if (strcmp(k, "url") == 0 && p < end && *p == '"') p = HelmJsonParseStr(p, end, url, sizeof(url)) ?: end;
            else if (strcmp(k, "path") == 0 && p < end && *p == '"') p = HelmJsonParseStr(p, end, path, sizeof(path)) ?: end;
            else if (strcmp(k, "from") == 0) from = parse_u64_json(p, end, &p);
            else if (strcmp(k, "silence_ms") == 0) silence_ms = parse_u64_json(p, end, &p);
            else if (strcmp(k, "most_ms") == 0) most_ms = parse_u64_json(p, end, &p);
            else p = HelmJsonSkipVal(p, end);
        }
    }

    DlState st;
    memset(&st, 0, sizeof(st));
    st.fd = -1;
    st.wanted = from ? 206 : 200;

    bool released = HelmLinuxIsReleased();
    bool is_https = strncmp(url, "https://", 8) == 0;
    bool is_local_test = !released && (strncmp(url, "http://127.0.0.1:", 17) == 0 || strncmp(url, "http://127.0.0.1/", 17) == 0);
    if (!url[0] || (!is_https && !is_local_test)) {
        snprintf(st.error, sizeof(st.error), "That isn't an allowed download address.");
    } else {
        st.fd = open(path, O_CREAT | O_WRONLY | O_CLOEXEC, 0600);
        if (st.fd < 0) {
            snprintf(st.error, sizeof(st.error), "%s", strerror(errno));
        } else if (ftruncate(st.fd, (off_t)from) != 0 || lseek(st.fd, (off_t)from, SEEK_SET) < 0) {
            snprintf(st.error, sizeof(st.error), "%s", strerror(errno));
        } else {
            CURL *curl = curl_easy_init();
            if (!curl) {
                snprintf(st.error, sizeof(st.error), "Could not start HTTP client.");
            } else {
                struct curl_slist *hdrs = curl_slist_append(NULL, "Accept-Encoding: identity");
                char range_hdr[64];
                if (from > 0) {
                    snprintf(range_hdr, sizeof(range_hdr), "Range: bytes=%llu-", (unsigned long long)from);
                    hdrs = curl_slist_append(hdrs, range_hdr);
                }
                curl_easy_setopt(curl, CURLOPT_URL, url);
                curl_easy_setopt(curl, CURLOPT_HTTPHEADER, hdrs);
                curl_easy_setopt(curl, CURLOPT_FOLLOWLOCATION, 1L);
                curl_easy_setopt(curl, CURLOPT_MAXREDIRS, 5L);
                curl_easy_setopt(curl, CURLOPT_SSL_VERIFYPEER, 1L);
                curl_easy_setopt(curl, CURLOPT_SSL_VERIFYHOST, 2L);
#ifdef CURLOPT_PROTOCOLS_STR
                curl_easy_setopt(curl, CURLOPT_PROTOCOLS_STR, is_local_test ? "http,https" : "https");
                curl_easy_setopt(curl, CURLOPT_REDIR_PROTOCOLS_STR, is_local_test ? "http,https" : "https");
#endif
                curl_easy_setopt(curl, CURLOPT_NOSIGNAL, 1L);
                curl_easy_setopt(curl, CURLOPT_CONNECTTIMEOUT_MS, (long)(silence_ms > 0 ? silence_ms : 30000));
                curl_easy_setopt(curl, CURLOPT_LOW_SPEED_LIMIT, 1L);
                curl_easy_setopt(curl, CURLOPT_LOW_SPEED_TIME, (long)((silence_ms + 999) / 1000));
                curl_easy_setopt(curl, CURLOPT_TIMEOUT_MS, (long)(most_ms > 0 ? most_ms : 600000));
                curl_easy_setopt(curl, CURLOPT_HEADERFUNCTION, dl_header_cb);
                curl_easy_setopt(curl, CURLOPT_HEADERDATA, &st);
                curl_easy_setopt(curl, CURLOPT_WRITEFUNCTION, dl_write_cb);
                curl_easy_setopt(curl, CURLOPT_WRITEDATA, &st);

                CURLcode res = curl_easy_perform(curl);
                long http_code = 0;
                curl_easy_getinfo(curl, CURLINFO_RESPONSE_CODE, &http_code);
                if (http_code > 0) st.status = http_code;
                char *eff_url = NULL;
                curl_easy_getinfo(curl, CURLINFO_EFFECTIVE_URL, &eff_url);
                char final_url[2048] = "";
                if (eff_url) snprintf(final_url, sizeof(final_url), "%s", eff_url);

                if (res != CURLE_OK && !st.error[0] && !st.aborted_status) {
                    snprintf(st.error, sizeof(st.error), "%s", curl_easy_strerror(res));
                }
                curl_slist_free_all(hdrs);
                curl_easy_cleanup(curl);

                if (st.fd >= 0) { close(st.fd); st.fd = -1; }
                char e_url[2400], e_etag[320], e_range[320], e_err[320], resp[4096];
                json_escape(final_url, e_url, sizeof(e_url));
                json_escape(st.etag, e_etag, sizeof(e_etag));
                json_escape(st.range, e_range, sizeof(e_range));
                json_escape(st.error, e_err, sizeof(e_err));
                uint64_t reported_size = (!st.has_encoding && st.content_length > 0) ? st.content_length : 0;
                int n = snprintf(resp, sizeof(resp),
                                 "{\"status\":%ld,\"url\":\"%s\",\"etag\":\"%s\",\"range\":\"%s\",\"size\":%llu,\"got\":%llu,\"error\":\"%s\"}",
                                 st.status, e_url, e_etag, e_range,
                                 (unsigned long long)reported_size,
                                 (unsigned long long)st.got, e_err);
                return HelmLinuxGive(resp, n > 0 ? (size_t)n : 0, out, room);
            }
        }
    }

    if (st.fd >= 0) close(st.fd);
    char e_err[320], resp[512];
    json_escape(st.error, e_err, sizeof(e_err));
    int n = snprintf(resp, sizeof(resp),
                     "{\"status\":0,\"url\":\"\",\"etag\":\"\",\"range\":\"\",\"size\":0,\"got\":0,\"error\":\"%s\"}",
                     e_err);
    return HelmLinuxGive(resp, n > 0 ? (size_t)n : 0, out, room);
}

// --- Crash & diagnostics reporting (report.blood) -----------------------------------------------------------------------

void helm_report_watch(const uint8_t *path, size_t length) {
    char p[PATH_MAX];
    if (length == 0 || length >= sizeof(p)) return;
    memcpy(p, path, length);
    p[length] = '\0';
    char *slash = strrchr(p, '/');
    if (slash && slash > p) {
        *slash = '\0';
        HelmLinuxMkdirP(p, 0700);
        *slash = '/';
    }
    int fd = open(p, O_CREAT | O_TRUNC | O_WRONLY | O_APPEND | O_CLOEXEC, 0600);
    if (fd < 0) return;
    dup2(fd, STDERR_FILENO);
    close(fd);
}

static void read_os_release(char *out, size_t cap) {
    out[0] = '\0';
    FILE *f = fopen("/etc/os-release", "r");
    if (!f) return;
    char line[256];
    while (fgets(line, sizeof(line), f)) {
        if (strncmp(line, "PRETTY_NAME=", 12) == 0 || (!out[0] && strncmp(line, "VERSION_ID=", 11) == 0)) {
            char *eq = strchr(line, '=');
            if (!eq) continue;
            char *v = eq + 1;
            trim_crlf(v);
            if (*v == '"') v++;
            size_t len = strlen(v);
            if (len > 0 && v[len - 1] == '"') v[--len] = '\0';
            snprintf(out, cap, "%s", v);
            if (strncmp(line, "PRETTY_NAME=", 12) == 0) break;
        }
    }
    fclose(f);
}

int64_t helm_report_facts(uint8_t *out, size_t room) {
    unsigned long long rss_bytes = 0;
    FILE *f = fopen("/proc/self/statm", "r");
    if (f) {
        unsigned long long size_p = 0, rss_p = 0;
        if (fscanf(f, "%llu %llu", &size_p, &rss_p) == 2) {
            long page = sysconf(_SC_PAGESIZE);
            if (page > 0) rss_bytes = rss_p * (unsigned long long)page;
        }
        fclose(f);
    }
    struct utsname u;
    memset(&u, 0, sizeof(u));
    uname(&u);
    char sys[128] = "";
    read_os_release(sys, sizeof(sys));
    if (!sys[0]) snprintf(sys, sizeof(sys), "%s", u.release);
    char e_kernel[160], e_sys[160], buf[512];
    json_escape(u.release, e_kernel, sizeof(e_kernel));
    json_escape(sys, e_sys, sizeof(e_sys));
    int n = snprintf(buf, sizeof(buf),
                     "{\"pid\":%d,\"bytes\":%llu,\"kernel\":\"%s\",\"system\":\"%s\"}",
                     (int)getpid(), rss_bytes, e_kernel, e_sys);
    return HelmLinuxGive(buf, n > 0 ? (size_t)n : 0, out, room);
}

static size_t discard_cb(char *ptr, size_t size, size_t nmemb, void *userdata) {
    (void)ptr; (void)userdata;
    return size * nmemb;
}

int32_t helm_report_send(const uint8_t *url, size_t url_len,
                         const uint8_t *auth, size_t auth_len,
                         const uint8_t *body, size_t body_len) {
    char u[1024] = "", a[512] = "";
    if (url_len == 0 || url_len >= sizeof(u) || auth_len >= sizeof(a)) return 0;
    memcpy(u, url, url_len); u[url_len] = '\0';
    memcpy(a, auth, auth_len); a[auth_len] = '\0';

    bool released = HelmLinuxIsReleased();
    bool is_https = strncmp(u, "https://", 8) == 0;
    bool is_local_test = !released && strncmp(u, "http://127.0.0.1", 16) == 0;
    if (!is_https && !is_local_test) return 0;

    CURL *curl = curl_easy_init();
    if (!curl) return 0;
    struct curl_slist *hdrs = curl_slist_append(NULL, "Content-Type: application/x-sentry-envelope");
    char auth_hdr[600];
    snprintf(auth_hdr, sizeof(auth_hdr), "X-Sentry-Auth: %s", a);
    hdrs = curl_slist_append(hdrs, auth_hdr);

    curl_easy_setopt(curl, CURLOPT_URL, u);
    curl_easy_setopt(curl, CURLOPT_POST, 1L);
    curl_easy_setopt(curl, CURLOPT_HTTPHEADER, hdrs);
    curl_easy_setopt(curl, CURLOPT_POSTFIELDS, (const char *)body);
    curl_easy_setopt(curl, CURLOPT_POSTFIELDSIZE, (long)body_len);
    curl_easy_setopt(curl, CURLOPT_SSL_VERIFYPEER, 1L);
    curl_easy_setopt(curl, CURLOPT_SSL_VERIFYHOST, 2L);
#ifdef CURLOPT_PROTOCOLS_STR
    curl_easy_setopt(curl, CURLOPT_PROTOCOLS_STR, is_local_test ? "http,https" : "https");
#endif
    curl_easy_setopt(curl, CURLOPT_NOSIGNAL, 1L);
    curl_easy_setopt(curl, CURLOPT_TIMEOUT, 10L);
    curl_easy_setopt(curl, CURLOPT_WRITEFUNCTION, discard_cb);

    long status = 0;
    if (curl_easy_perform(curl) == CURLE_OK) {
        curl_easy_getinfo(curl, CURLINFO_RESPONSE_CODE, &status);
    }
    curl_slist_free_all(hdrs);
    curl_easy_cleanup(curl);
    return (int32_t)status;
}

int32_t helm_updates_unpack(const uint8_t *zip, size_t zip_len,
                            const uint8_t *sha256, size_t sha256_len,
                            const uint8_t *dst, size_t dst_len) {
    (void)zip; (void)zip_len; (void)sha256; (void)sha256_len; (void)dst; (void)dst_len;
    return 0;
}

int64_t helm_updates_check_sig(const uint8_t *cur, size_t cur_len,
                               const uint8_t *next, size_t next_len,
                               uint8_t *out, size_t room) {
    (void)cur; (void)cur_len; (void)next; (void)next_len; (void)out; (void)room;
    return 0;
}

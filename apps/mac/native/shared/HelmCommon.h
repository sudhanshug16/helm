// Tiny OS-neutral C99 helpers shared by the Linux and Windows native layers.
// Only genuinely identical wire-format and buffer-copy logic lives here; OS primitives stay in native/linux and native/windows.
#ifndef HELM_COMMON_H
#define HELM_COMMON_H

#include <stddef.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>

// Copies `text[0..len]` into Blood's caller buffer when it fits, and always returns the required byte length.
static inline int64_t HelmGiveBytes(const char *text, size_t len, uint8_t *out, size_t room) {
    if (len > 0 && len <= room && text && out) {
        memcpy(out, text, len);
    }
    return (int64_t)len;
}

// Packs a NUL-delimited message ("to\0kind\0data") for the Blood core queue. Caller frees the returned pointer.
static inline uint8_t *HelmPackMessage(const char *to, const char *kind, const char *data, size_t *out_len) {
    size_t a = to ? strlen(to) : 0;
    size_t b = kind ? strlen(kind) : 0;
    size_t c = data ? strlen(data) : 0;
    if (a > (size_t)-1 / 4 || b > (size_t)-1 / 4 || c > (size_t)-1 / 4) {
        if (out_len) *out_len = 0;
        return NULL;
    }
    size_t total = a + 1 + b + 1 + c;
    uint8_t *buf = (uint8_t *)malloc(total);
    if (!buf) {
        if (out_len) *out_len = 0;
        return NULL;
    }
    if (a) memcpy(buf, to, a);
    buf[a] = 0;
    if (b) memcpy(buf + a + 1, kind, b);
    buf[a + 1 + b] = 0;
    if (c) memcpy(buf + a + 1 + b + 1, data, c);
    if (out_len) *out_len = total;
    return buf;
}

#endif

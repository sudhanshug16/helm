// Pure C99 JSON extractor for `helm.Item[]` and flat JSON objects from Blood.
// Compiles cleanly under both Linux clang and Windows clang/MSVC with -Wall -Wextra -Werror.
#include "MenuJson.h"

#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#define HELM_JSON_MAX_INPUT (16u * 1024u * 1024u)
#define HELM_JSON_MAX_DEPTH 1024

static const char *skip_ws(const char *p, const char *end) {
    while (p < end && (*p == ' ' || *p == '\t' || *p == '\n' || *p == '\r')) p++;
    return p;
}

static bool parse_hex4(const char *p, unsigned int *out) {
    unsigned int v = 0;
    for (int i = 0; i < 4; i++) {
        char c = p[i];
        v <<= 4;
        if (c >= '0' && c <= '9') v |= (unsigned int)(c - '0');
        else if (c >= 'a' && c <= 'f') v |= (unsigned int)(c - 'a' + 10);
        else if (c >= 'A' && c <= 'F') v |= (unsigned int)(c - 'A' + 10);
        else return false;
    }
    *out = v;
    return true;
}

static void push_utf8(char *out, size_t cap, size_t *n, unsigned int cp) {
    if (!out || cap == 0) return;
    if (cp < 0x80) {
        if (*n + 1 < cap) out[(*n)++] = (char)cp;
    } else if (cp < 0x800) {
        if (*n + 2 < cap) {
            out[(*n)++] = (char)(0xC0 | (cp >> 6));
            out[(*n)++] = (char)(0x80 | (cp & 0x3F));
        }
    } else if (cp < 0x10000) {
        if (*n + 3 < cap) {
            out[(*n)++] = (char)(0xE0 | (cp >> 12));
            out[(*n)++] = (char)(0x80 | ((cp >> 6) & 0x3F));
            out[(*n)++] = (char)(0x80 | (cp & 0x3F));
        }
    } else if (cp <= 0x10FFFF) {
        if (*n + 4 < cap) {
            out[(*n)++] = (char)(0xF0 | (cp >> 18));
            out[(*n)++] = (char)(0x80 | ((cp >> 12) & 0x3F));
            out[(*n)++] = (char)(0x80 | ((cp >> 6) & 0x3F));
            out[(*n)++] = (char)(0x80 | (cp & 0x3F));
        }
    }
}

static const char *parse_json_str(const char *p, const char *end, char *out, size_t cap) {
    if (p >= end || *p != '"') return NULL;
    p++;
    size_t n = 0;
    while (p < end && *p != '"') {
        char c = *p++;
        if (c == '\\' && p < end) {
            char e = *p++;
            switch (e) {
                case 'n': c = '\n'; break;
                case 'r': c = '\r'; break;
                case 't': c = '\t'; break;
                case '"': c = '"'; break;
                case '\\': c = '\\'; break;
                case '/': c = '/'; break;
                case 'b': c = '\b'; break;
                case 'f': c = '\f'; break;
                case 'u': {
                    unsigned int cp = 0;
                    if (p + 4 <= end && parse_hex4(p, &cp)) {
                        p += 4;
                        // Decode UTF-16 surrogate pair if present.
                        if (cp >= 0xD800 && cp <= 0xDBFF && p + 6 <= end && p[0] == '\\' && p[1] == 'u') {
                            unsigned int lo = 0;
                            if (parse_hex4(p + 2, &lo) && lo >= 0xDC00 && lo <= 0xDFFF) {
                                p += 6;
                                cp = 0x10000 + (((cp - 0xD800) << 10) | (lo - 0xDC00));
                            }
                        }
                        if (cp != 0) push_utf8(out, cap, &n, cp);
                    }
                    continue;
                }
                default: c = e; break;
            }
        }
        if (out && n + 1 < cap) out[n++] = c;
    }
    if (out && cap > 0) out[n] = '\0';
    return (p < end && *p == '"') ? p + 1 : NULL;
}

static const char *skip_json_val(const char *p, const char *end) {
    p = skip_ws(p, end);
    if (p >= end) return end;
    if (*p == '"') {
        const char *next = parse_json_str(p, end, NULL, 0);
        return next ? next : end;
    }
    if (*p == '{' || *p == '[') {
        int depth = 1;
        p++;
        while (p < end && depth > 0) {
            if (*p == '"') {
                const char *next = parse_json_str(p, end, NULL, 0);
                p = next ? next : end;
                continue;
            }
            if (*p == '{' || *p == '[') {
                if (depth >= HELM_JSON_MAX_DEPTH) return end;
                depth++;
            } else if (*p == '}' || *p == ']') {
                depth--;
            }
            p++;
        }
        return p;
    }
    while (p < end && *p != ',' && *p != '}' && *p != ']') p++;
    return p;
}

int HelmParseMenuJson(const char *json, size_t len, HelmMenuItem *out, int max_items) {
    if (!json || !out || max_items <= 0 || len == 0 || len > HELM_JSON_MAX_INPUT) return 0;
    const char *p = json;
    const char *end = json + len;
    int count = 0;
    p = skip_ws(p, end);
    if (p >= end || *p != '[') return 0;
    p++;
    while (p < end && count < max_items) {
        p = skip_ws(p, end);
        if (p >= end || *p == ']') break;
        if (*p == ',') { p++; continue; }
        if (*p != '{') break;
        p++;
        HelmMenuItem it;
        memset(&it, 0, sizeof(it));
        it.item_id = count + 1;
        while (p < end) {
            p = skip_ws(p, end);
            if (p >= end || *p == '}') { if (p < end) p++; break; }
            if (*p == ',') { p++; continue; }
            char k[64] = "";
            p = parse_json_str(p, end, k, sizeof(k));
            if (!p) break;
            p = skip_ws(p, end);
            if (p >= end || *p != ':') break;
            p = skip_ws(p + 1, end);
            if (strcmp(k, "to") == 0 && p < end && *p == '"') {
                const char *next = parse_json_str(p, end, it.to, sizeof(it.to));
                p = next ? next : end;
            } else if (strcmp(k, "id") == 0 && p < end && *p == '"') {
                const char *next = parse_json_str(p, end, it.id, sizeof(it.id));
                p = next ? next : end;
            } else if (strcmp(k, "label") == 0 && p < end && *p == '"') {
                const char *next = parse_json_str(p, end, it.label, sizeof(it.label));
                p = next ? next : end;
            } else if (strcmp(k, "on") == 0) {
                it.on = (p + 4 <= end && strncmp(p, "true", 4) == 0);
                p = skip_json_val(p, end);
            } else {
                p = skip_json_val(p, end);
            }
        }
        out[count++] = it;
    }
    return count;
}

bool HelmParseJsonString(const char *json, size_t len, const char *key, char *out, size_t cap) {
    if (!json || !key || !out || cap == 0 || len == 0 || len > HELM_JSON_MAX_INPUT) return false;
    const char *p = json;
    const char *end = json + len;
    p = skip_ws(p, end);
    if (p >= end || *p != '{') return false;
    p++;
    while (p < end) {
        p = skip_ws(p, end);
        if (p >= end || *p == '}') break;
        if (*p == ',') { p++; continue; }
        char k[64] = "";
        p = parse_json_str(p, end, k, sizeof(k));
        if (!p) break;
        p = skip_ws(p, end);
        if (p >= end || *p != ':') break;
        p = skip_ws(p + 1, end);
        if (strcmp(k, key) == 0 && p < end && *p == '"') {
            return parse_json_str(p, end, out, cap) != NULL;
        }
        p = skip_json_val(p, end);
    }
    return false;
}

bool HelmParseJsonRaw(const char *json, size_t len, const char *key, char *out, size_t cap) {
    if (!json || !key || !out || cap == 0 || len == 0 || len > HELM_JSON_MAX_INPUT) return false;
    const char *p = json;
    const char *end = json + len;
    p = skip_ws(p, end);
    if (p >= end || *p != '{') return false;
    p++;
    while (p < end) {
        p = skip_ws(p, end);
        if (p >= end || *p == '}') break;
        if (*p == ',') { p++; continue; }
        char k[64] = "";
        p = parse_json_str(p, end, k, sizeof(k));
        if (!p) break;
        p = skip_ws(p, end);
        if (p >= end || *p != ':') break;
        p = skip_ws(p + 1, end);
        const char *val_start = p;
        const char *val_end = skip_json_val(p, end);
        if (strcmp(k, key) == 0 && val_end > val_start) {
            size_t vlen = (size_t)(val_end - val_start);
            if (vlen >= cap) vlen = cap - 1;
            memcpy(out, val_start, vlen);
            out[vlen] = '\0';
            return true;
        }
        p = val_end;
    }
    return false;
}

bool HelmParseJsonU64(const char *json, size_t len, const char *key, uint64_t *out) {
    if (!out) return false;
    char raw[64] = "";
    if (!HelmParseJsonRaw(json, len, key, raw, sizeof(raw))) return false;
    if (raw[0] < '0' || raw[0] > '9') return false;
    uint64_t v = 0;
    for (size_t i = 0; raw[i] >= '0' && raw[i] <= '9'; i++) {
        uint64_t d = (uint64_t)(raw[i] - '0');
        if (v > (UINT64_MAX - d) / 10u) return false;
        v = v * 10u + d;
    }
    *out = v;
    return true;
}

bool HelmParseJsonBool(const char *json, size_t len, const char *key, bool *out) {
    if (!out) return false;
    char raw[16] = "";
    if (!HelmParseJsonRaw(json, len, key, raw, sizeof(raw))) return false;
    if (strcmp(raw, "true") == 0) { *out = true; return true; }
    if (strcmp(raw, "false") == 0) { *out = false; return true; }
    return false;
}

bool HelmParseJsonSlice(const char *json, size_t len, const char *key, const char **val_out, size_t *val_len_out) {
    if (!json || !key || !val_out || !val_len_out || len == 0 || len > HELM_JSON_MAX_INPUT) return false;
    const char *p = json;
    const char *end = json + len;
    p = skip_ws(p, end);
    if (p >= end || *p != '{') return false;
    p++;
    while (p < end) {
        p = skip_ws(p, end);
        if (p >= end || *p == '}') break;
        if (*p == ',') { p++; continue; }
        char k[64] = "";
        p = parse_json_str(p, end, k, sizeof(k));
        if (!p) break;
        p = skip_ws(p, end);
        if (p >= end || *p != ':') break;
        p = skip_ws(p + 1, end);
        const char *val_start = p;
        const char *val_end = skip_json_val(p, end);
        if (strcmp(k, key) == 0 && val_end > val_start) {
            *val_out = val_start;
            *val_len_out = (size_t)(val_end - val_start);
            return true;
        }
        p = val_end;
    }
    return false;
}

bool HelmJsonNextArrayElem(const char **cursor, const char *end, const char **elem_out, size_t *elem_len_out) {
    if (!cursor || !*cursor || !elem_out || !elem_len_out) return false;
    const char *p = skip_ws(*cursor, end);
    while (p < end && *p == ',') p = skip_ws(p + 1, end);
    if (p >= end || *p == ']') {
        *cursor = p;
        return false;
    }
    const char *val_end = skip_json_val(p, end);
    if (val_end <= p) {
        *cursor = end;
        return false;
    }
    *elem_out = p;
    *elem_len_out = (size_t)(val_end - p);
    *cursor = val_end;
    return true;
}

double HelmParseJsonNumber(const char *json, size_t len, const char *key, double fallback) {
    char raw[64] = "";
    if (!HelmParseJsonRaw(json, len, key, raw, sizeof(raw))) return fallback;
    char *ep = NULL;
    double v = strtod(raw, &ep);
    return (ep && ep != raw) ? v : fallback;
}

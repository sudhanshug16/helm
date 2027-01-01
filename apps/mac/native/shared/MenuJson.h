// Pure C99 parser for the JSON payloads Blood sends to native tray/notice/dialog hooks.
// Shared between Linux (D-Bus dbusmenu) and Windows (Win32 Shell_NotifyIcon + HMENU).
#ifndef HELM_MENU_JSON_H
#define HELM_MENU_JSON_H

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#define HELM_MAX_MENU_ITEMS 128

typedef struct {
    int32_t item_id;
    char to[64];
    char id[128];
    char label[256];
    bool on;
} HelmMenuItem;

// Parses `helm.Item[]` JSON from `src/tray.blood` into `out[0..max_items]`. Returns the number of items parsed.
int HelmParseMenuJson(const char *json, size_t len, HelmMenuItem *out, int max_items);

// Extracts a top-level string field `key` from a JSON object into `out[0..cap]`. Returns true if found.
bool HelmParseJsonString(const char *json, size_t len, const char *key, char *out, size_t cap);

// Extracts the raw JSON slice (object/array/primitive) of a top-level field `key` into `out[0..cap]`.
bool HelmParseJsonRaw(const char *json, size_t len, const char *key, char *out, size_t cap);

// Extracts a top-level unsigned integer field `key` from a JSON object. Returns true if found.
bool HelmParseJsonU64(const char *json, size_t len, const char *key, uint64_t *out);

// Extracts a top-level boolean field `key` from a JSON object. Returns true if found.
bool HelmParseJsonBool(const char *json, size_t len, const char *key, bool *out);

// Extracts a zero-copy raw JSON slice of a top-level field `key` from a JSON object. Returns true if found.
bool HelmParseJsonSlice(const char *json, size_t len, const char *key, const char **val_out, size_t *val_len_out);

// Advances `*cursor` over the next element inside a JSON array (initially pointing after '['). Returns true on element.
bool HelmJsonNextArrayElem(const char **cursor, const char *end, const char **elem_out, size_t *elem_len_out);

// Extracts a top-level numeric field `key` (signed int or float) from a JSON object, or returns `fallback`.
double HelmParseJsonNumber(const char *json, size_t len, const char *key, double fallback);

#endif

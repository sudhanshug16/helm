// Stubs ONLY for features belonging to Steps 4 & 5 (Linux GTK4 windows, GlobalShortcuts portal,
// PipeWire dictation/clip capture). Every user-facing path in Blood tells the person plainly that
// these are not on Linux yet rather than failing silently.
#define _GNU_SOURCE
#include "HelmLinux.h"

#include <fcntl.h>
#include <string.h>
#include <sys/random.h>
#include <unistd.h>

// --- setup (Step 4: GTK4 setup window; find/web are real in Links.c) ----------------------------------------------------
void helm_setup_show(const uint8_t *view, size_t len) { (void)view; (void)len; }
void helm_setup_front(void) {}
void helm_setup_close(void) {}
void helm_setup_random(uint8_t *out, size_t len) {
    if (!out || len == 0) return;
    ssize_t got = getrandom(out, len, 0);
    if (got != (ssize_t)len) {
        int fd = open("/dev/urandom", O_RDONLY);
        if (fd >= 0) { ssize_t _r = read(fd, out, len); (void)_r; close(fd); }
    }
}

// --- permissions (Linux has no pre-use TCC prompts; portals ask at use time) --------------------------------------------
int32_t helm_permissions_media(const uint8_t *kind, size_t len) { (void)kind; (void)len; return 4; }
int32_t helm_permissions_screen(void) { return 0; }
int32_t helm_permissions_accessibility(void) { return 0; }
int32_t helm_permissions_notifications(void) { return 3; }
void helm_permissions_ask(const uint8_t *kind, size_t len) {
    char k[64] = "";
    if (len < sizeof(k)) { memcpy(k, kind, len); k[len] = '\0'; }
    HelmLinuxPost("permissions", "asked", k);
}
int32_t helm_permissions_open(const uint8_t *url, size_t len) { (void)url; (void)len; return 0; }

// --- hotkeys (Step 5: GlobalShortcuts portal / XGrabKey; -2 & 3 signal unsupported on Linux) ----------------------------
int32_t helm_hotkeys_on(uint32_t id, uint32_t code, uint32_t mods) { (void)id; (void)code; (void)mods; return -2; }
void helm_hotkeys_off(uint32_t id) { (void)id; }
int32_t helm_hotkeys_listen(uint32_t code) { (void)code; return 3; }
void helm_hotkeys_deaf(void) {}

// --- dictation (Step 4 & 5: PipeWire mic + GTK4 pill + Wayland/X11 paste) -----------------------------------------------
int64_t helm_dictation_mics(uint8_t *out, size_t room) { const char *s = "{\"all\":[]}"; return HelmLinuxGive(s, strlen(s), out, room); }
int32_t helm_dictation_may(void) { return 4; }
void helm_dictation_listen(uint64_t n, const uint8_t *id, size_t len) { (void)n; (void)id; (void)len; }
void helm_dictation_quiet(uint64_t n) { (void)n; }
int64_t helm_dictation_sound(uint8_t *out, size_t room) { (void)out; (void)room; return 0; }
int64_t helm_dictation_front(uint8_t *out, size_t room) { (void)out; (void)room; return 0; }
int64_t helm_dictation_screens(uint8_t *out, size_t room) { const char *s = "[]"; return HelmLinuxGive(s, 2, out, room); }
void helm_dictation_pill(const uint8_t *view, size_t len) { (void)view; (void)len; }
void helm_dictation_insert(const uint8_t *json, size_t len) { (void)json; (void)len; HelmLinuxPost("dictation", "inserted", "denied"); }
void helm_dictation_awake(int32_t on) { (void)on; }
int32_t helm_dictation_pack(const uint8_t *from, size_t from_len, const uint8_t *to, size_t to_len, uint64_t head) {
    (void)from; (void)from_len; (void)to; (void)to_len; (void)head; return 0;
}

// --- point / Ask Helm (Step 4 & 5) --------------------------------------------------------------------------------------
void helm_point_do(const uint8_t *what, size_t what_len, const uint8_t *data, size_t data_len) {
    (void)what; (void)what_len; (void)data; (void)data_len;
}

// --- clips / Screen recording (Step 4 & 5: ScreenCast portal + PipeWire) ------------------------------------------------
void helm_clips_panel(const uint8_t *json, size_t len) { (void)json; (void)len; }
void helm_clips_front(void) {}
void helm_clips_look(void) {}
int32_t helm_clips_right(const uint8_t *kind, size_t len) { (void)kind; (void)len; return 4; }
void helm_clips_allow(const uint8_t *kind, size_t len) { (void)kind; (void)len; }
void helm_clips_open(const uint8_t *json, size_t len) { (void)json; (void)len; }
void helm_clips_roll(const uint8_t *json, size_t len) { (void)json; (void)len; }
void helm_clips_pause(int32_t on) { (void)on; }
void helm_clips_stop(int32_t save) { (void)save; }
void helm_clips_pill(const uint8_t *json, size_t len) { (void)json; (void)len; }
void helm_clips_bubble(const uint8_t *json, size_t len) { (void)json; (void)len; }
int32_t helm_clips_key(void) { return 0; }
void helm_clips_place(const uint8_t *json, size_t len) { (void)json; (void)len; }
void helm_clips_copy(const uint8_t *text, size_t len) { (void)text; (void)len; }
int32_t helm_clips_remake(const uint8_t *from, size_t from_len, const uint8_t *to, size_t to_len, uint64_t start_ms, uint64_t end_ms) {
    (void)from; (void)from_len; (void)to; (void)to_len; (void)start_ms; (void)end_ms; return 0;
}

// --- search (Step 4: GTK4 layer-shell search panel) ---------------------------------------------------------------------
void helm_search_show(const uint8_t *json, size_t len) { (void)json; (void)len; }
int64_t helm_search_area(const uint8_t *frame, size_t len, uint8_t *out, size_t room) { (void)frame; (void)len; (void)out; (void)room; return 0; }

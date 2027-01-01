// Minimal Linux stubs for GUI/capture/platform modules not yet ported in this trial.
// Allows all 10,500 lines of apps/mac/src/*.blood to compile and run unmodified on Linux.
#define _GNU_SOURCE
#include "HelmLinux.h"

#include <fcntl.h>
#include <stdio.h>
#include <string.h>
#include <sys/random.h>
#include <sys/utsname.h>
#include <unistd.h>

// --- setup --------------------------------------------------------------------------------------------------------------
void helm_setup_show(const uint8_t *view, size_t len) { (void)view; (void)len; }
void helm_setup_front(void) {}
void helm_setup_close(void) {}
int32_t helm_setup_find(const uint8_t *app, size_t len) { (void)app; (void)len; return 0; }
void helm_setup_random(uint8_t *out, size_t len) {
    if (!out || len == 0) return;
    ssize_t got = getrandom(out, len, 0);
    if (got != (ssize_t)len) {
        int fd = open("/dev/urandom", O_RDONLY);
        if (fd >= 0) { ssize_t _r = read(fd, out, len); (void)_r; close(fd); }
    }
}
void helm_setup_web(const uint8_t *url, size_t len) { (void)url; (void)len; }

// --- permissions --------------------------------------------------------------------------------------------------------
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

// --- links --------------------------------------------------------------------------------------------------------------
void helm_links_register(void) {}
int32_t helm_links_folder(const uint8_t *path, size_t len) { (void)path; (void)len; return 0; }

// --- power --------------------------------------------------------------------------------------------------------------
void helm_power_told(void) {}

// --- hotkeys ------------------------------------------------------------------------------------------------------------
int32_t helm_hotkeys_on(uint32_t id, uint32_t code, uint32_t mods) { (void)id; (void)code; (void)mods; return -1; }
void helm_hotkeys_off(uint32_t id) { (void)id; }
int32_t helm_hotkeys_listen(uint32_t code) { (void)code; return 1; }
void helm_hotkeys_deaf(void) {}

// --- dictation ----------------------------------------------------------------------------------------------------------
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

// --- point --------------------------------------------------------------------------------------------------------------
void helm_point_do(const uint8_t *what, size_t what_len, const uint8_t *data, size_t data_len) {
    (void)what; (void)what_len; (void)data; (void)data_len;
}

// --- clips --------------------------------------------------------------------------------------------------------------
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

// --- search -------------------------------------------------------------------------------------------------------------
void helm_search_show(const uint8_t *json, size_t len) { (void)json; (void)len; }
int64_t helm_search_area(const uint8_t *frame, size_t len, uint8_t *out, size_t room) { (void)frame; (void)len; (void)out; (void)room; return 0; }

// --- updates / install --------------------------------------------------------------------------------------------------
int64_t helm_updates_fetch(const uint8_t *ask, size_t len, uint8_t *out, size_t room) { (void)ask; (void)len; (void)out; (void)room; return 0; }
int64_t helm_updates_sha256(const uint8_t *path, size_t len, uint8_t *out, size_t room) { (void)path; (void)len; (void)out; (void)room; return 0; }

// --- report -------------------------------------------------------------------------------------------------------------
void helm_report_watch(const uint8_t *path, size_t len) { (void)path; (void)len; }
int64_t helm_report_facts(uint8_t *out, size_t room) {
    struct utsname u;
    char buf[256];
    if (uname(&u) == 0) {
        int n = snprintf(buf, sizeof(buf), "{\"kernel\":\"%s\",\"system\":\"%s\"}", u.release, u.sysname);
        return HelmLinuxGive(buf, n > 0 ? (size_t)n : 0, out, room);
    }
    const char *s = "{}";
    return HelmLinuxGive(s, 2, out, room);
}
int32_t helm_report_send(const uint8_t *url, size_t url_len, const uint8_t *auth, size_t auth_len, const uint8_t *body, size_t body_len) {
    (void)url; (void)url_len; (void)auth; (void)auth_len; (void)body; (void)body_len; return 0;
}

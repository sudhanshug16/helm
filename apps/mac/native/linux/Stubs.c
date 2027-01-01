// Stubs ONLY for features belonging to Step 5 (GlobalShortcuts portal / XGrabKey, PipeWire
// dictation audio capture & Wayland/X11 typing, ScreenCast portal & PipeWire clip capture).
// All Step 4 GTK4 + gtk4-layer-shell windows are implemented in Ui.c, Setup.c, Search.c, Point.c, and Pills.c.
#define _GNU_SOURCE
#include "HelmLinux.h"

#include <string.h>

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

// --- hotkeys (Step 5: GlobalShortcuts portal / XGrabKey) ----------------------------------------------------------------
int32_t helm_hotkeys_on(uint32_t id, uint32_t code, uint32_t mods) { (void)id; (void)code; (void)mods; return -2; }
void helm_hotkeys_off(uint32_t id) { (void)id; }
int32_t helm_hotkeys_listen(uint32_t code) { (void)code; return 3; }
void helm_hotkeys_deaf(void) {}

// --- dictation capture & insert (Step 5: PipeWire + wtype/xdotool; pill & screens are live in Pills.c) ------------------
int64_t helm_dictation_mics(uint8_t *out, size_t room) { const char *s = "{\"all\":[]}"; return HelmLinuxGive(s, strlen(s), out, room); }
int32_t helm_dictation_may(void) { return 4; }
void helm_dictation_listen(uint64_t n, const uint8_t *id, size_t len) { (void)n; (void)id; (void)len; }
void helm_dictation_quiet(uint64_t n) { (void)n; }
int64_t helm_dictation_sound(uint8_t *out, size_t room) { (void)out; (void)room; return 0; }
int64_t helm_dictation_front(uint8_t *out, size_t room) { (void)out; (void)room; return 0; }
void helm_dictation_insert(const uint8_t *json, size_t len) { (void)json; (void)len; HelmLinuxPost("dictation", "inserted", "denied"); }
void helm_dictation_awake(int32_t on) { (void)on; }
int32_t helm_dictation_pack(const uint8_t *from, size_t from_len, const uint8_t *to, size_t to_len, uint64_t head) {
    (void)from; (void)from_len; (void)to; (void)to_len; (void)head; return 0;
}

// --- clips capture (Step 5: ScreenCast portal + PipeWire + ffmpeg; panel/pill/bubble/place/copy are live in Pills.c) ----
void helm_clips_look(void) { HelmLinuxPost("clips", "seen", "{\"screen\":false,\"sources\":[],\"mics\":[],\"cams\":[]}"); }
int32_t helm_clips_right(const uint8_t *kind, size_t len) { (void)kind; (void)len; return 4; }
void helm_clips_allow(const uint8_t *kind, size_t len) { (void)kind; (void)len; }
void helm_clips_open(const uint8_t *json, size_t len) { (void)json; (void)len; }
void helm_clips_roll(const uint8_t *json, size_t len) { (void)json; (void)len; }
void helm_clips_pause(int32_t on) { (void)on; }
void helm_clips_stop(int32_t save) { (void)save; }
int32_t helm_clips_key(void) { return 0; }
int32_t helm_clips_remake(const uint8_t *from, size_t from_len, const uint8_t *to, size_t to_len, uint64_t start_ms, uint64_t end_ms) {
    (void)from; (void)from_len; (void)to; (void)to_len; (void)start_ms; (void)end_ms; return 0;
}

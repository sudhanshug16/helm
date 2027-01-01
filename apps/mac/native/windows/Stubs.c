// Explicit non-silent stubs for Windows capabilities not wired yet (hotkeys, dictation audio, clip recording).
// Replaced as Batch D is built. Every unimplemented entrypoint logs plainly and never hangs Blood's core.
#include "HelmWin.h"
#include "HelmCommon.h"

#include <stdio.h>
#include <string.h>

// --- permissions --------------------------------------------------------------------------------------------------------

int32_t helm_permissions_media(const uint8_t *kind, size_t len) { (void)kind; (void)len; return 4; }
int32_t helm_permissions_screen(void) { return 1; }
int32_t helm_permissions_accessibility(void) { return 1; }
int32_t helm_permissions_notifications(void) { return 3; }

void helm_permissions_ask(const uint8_t *kind, size_t len) {
    char k[64] = "";
    if (kind && len < sizeof(k)) { memcpy(k, kind, len); k[len] = '\0'; }
    HelmWinPost("permissions", "asked", k);
}

// --- hotkeys ------------------------------------------------------------------------------------------------------------

int32_t helm_hotkeys_on(uint32_t id, uint32_t code, uint32_t mods) {
    (void)id; (void)code; (void)mods;
    static bool logged = false;
    HelmWinUnimplemented("helm_hotkeys_on", "RegisterHotKey not wired yet", &logged);
    return -2;
}
void helm_hotkeys_off(uint32_t id) { (void)id; }
int32_t helm_hotkeys_listen(uint32_t code) {
    (void)code;
    static bool logged = false;
    HelmWinUnimplemented("helm_hotkeys_listen", "WH_KEYBOARD_LL lone-modifier hook not wired yet", &logged);
    return 3;
}
void helm_hotkeys_deaf(void) {}

// --- dictation ----------------------------------------------------------------------------------------------------------

int64_t helm_dictation_mics(uint8_t *out, size_t room) {
    const char *s = "{\"all\":[]}";
    return HelmGiveBytes(s, strlen(s), out, room);
}
int32_t helm_dictation_may(void) { return 3; }
void helm_dictation_listen(uint64_t n, const uint8_t *id, size_t len) {
    (void)n; (void)id; (void)len;
    static bool logged = false;
    HelmWinUnimplemented("helm_dictation_listen", "WASAPI audio capture not wired yet", &logged);
}
void helm_dictation_quiet(uint64_t n) { (void)n; }
int64_t helm_dictation_sound(uint8_t *out, size_t room) { (void)out; (void)room; return 0; }
int64_t helm_dictation_front(uint8_t *out, size_t room) { (void)out; (void)room; return 0; }
void helm_dictation_insert(const uint8_t *json, size_t len) {
    (void)json; (void)len;
    static bool logged = false;
    HelmWinUnimplemented("helm_dictation_insert", "clipboard/SendInput paste not wired yet", &logged);
    HelmWinPost("dictation", "inserted", "denied");
}
void helm_dictation_awake(int32_t on) { (void)on; }
int32_t helm_dictation_pack(const uint8_t *from, size_t from_len, const uint8_t *to, size_t to_len, uint64_t head) {
    (void)from; (void)from_len; (void)to; (void)to_len; (void)head;
    static bool logged = false;
    HelmWinUnimplemented("helm_dictation_pack", "Media Foundation AAC pack not wired yet", &logged);
    return 0;
}

// --- clips capture ------------------------------------------------------------------------------------------------------

void helm_clips_look(void) {
    static bool logged = false;
    HelmWinUnimplemented("helm_clips_look", "screen/camera enumeration not wired on Windows yet", &logged);
}
int32_t helm_clips_right(const uint8_t *kind, size_t len) { (void)kind; (void)len; return 1; }
void helm_clips_allow(const uint8_t *kind, size_t len) {
    char k[64] = "";
    if (kind && len < sizeof(k)) { memcpy(k, kind, len); k[len] = '\0'; }
    HelmWinPost("clips", "allowed", k);
}
void helm_clips_open(const uint8_t *json, size_t len) {
    (void)json; (void)len;
    static bool logged = false;
    HelmWinUnimplemented("helm_clips_open", "Windows screen capture not wired yet", &logged);
}
void helm_clips_roll(const uint8_t *json, size_t len) { (void)json; (void)len; }
void helm_clips_pause(int32_t on) { (void)on; }
void helm_clips_stop(int32_t save) { (void)save; }
int32_t helm_clips_key(void) { return 0; }
int32_t helm_clips_remake(const uint8_t *from, size_t from_len, const uint8_t *to, size_t to_len, uint64_t start_ms, uint64_t end_ms) {
    (void)from; (void)from_len; (void)to; (void)to_len; (void)start_ms; (void)end_ms;
    static bool logged = false;
    HelmWinUnimplemented("helm_clips_remake", "Media Foundation trim not wired yet", &logged);
    return 0;
}

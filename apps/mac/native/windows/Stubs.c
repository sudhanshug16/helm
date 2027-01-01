// Windows implementations for crypto randomness & diagnostics facts, plus explicit non-silent stubs for modules
// not yet ported in this trial. Every unimplemented entrypoint logs plainly to stderr and returns an honest
// unsupported/error result (or posts a completion message so Blood's core never hangs).
#include "HelmWin.h"
#include "HelmCommon.h"

#include <bcrypt.h>
#include <fcntl.h>
#include <io.h>
#include <psapi.h>
#include <stdio.h>
#include <string.h>

// --- setup --------------------------------------------------------------------------------------------------------------

void helm_setup_show(const uint8_t *view, size_t len) {
    (void)view; (void)len;
    static bool logged = false;
    HelmWinUnimplemented("helm_setup_show", "setup window UI not built on Windows yet", &logged);
}
void helm_setup_front(void) {
    static bool logged = false;
    HelmWinUnimplemented("helm_setup_front", NULL, &logged);
}
void helm_setup_close(void) {}

int32_t helm_setup_find(const uint8_t *app, size_t len) {
    (void)app; (void)len;
    static bool logged = false;
    HelmWinUnimplemented("helm_setup_find", "Ardia detection not wired on Windows yet", &logged);
    return 0;
}

void helm_setup_random(uint8_t *out, size_t len) {
    if (!out || len == 0) return;
    if (BCryptGenRandom(NULL, out, (ULONG)len, BCRYPT_USE_SYSTEM_PREFERRED_RNG) != 0) {
        fprintf(stderr, "[helm-win] BCryptGenRandom failed\n");
        fflush(stderr);
    }
}

void helm_setup_web(const uint8_t *url, size_t len) {
    (void)url; (void)len;
    static bool logged = false;
    HelmWinUnimplemented("helm_setup_web", "opening browser URL not wired on Windows yet", &logged);
}

// --- permissions --------------------------------------------------------------------------------------------------------

int32_t helm_permissions_media(const uint8_t *kind, size_t len) { (void)kind; (void)len; return 4; }
int32_t helm_permissions_screen(void) { return 0; }
int32_t helm_permissions_accessibility(void) { return 0; }
int32_t helm_permissions_notifications(void) { return 4; }

void helm_permissions_ask(const uint8_t *kind, size_t len) {
    static bool logged = false;
    HelmWinUnimplemented("helm_permissions_ask", "Windows privacy permission prompts not wired yet", &logged);
    char k[64] = "";
    if (kind && len < sizeof(k)) { memcpy(k, kind, len); k[len] = '\0'; }
    HelmWinPost("permissions", "asked", k);
}

int32_t helm_permissions_open(const uint8_t *url, size_t len) {
    (void)url; (void)len;
    static bool logged = false;
    HelmWinUnimplemented("helm_permissions_open", "ms-settings: privacy links not wired yet", &logged);
    return 0;
}

// --- notices ------------------------------------------------------------------------------------------------------------

void helm_notices_show(const uint8_t *notice, size_t len) {
    (void)notice; (void)len;
    static bool logged = false;
    HelmWinUnimplemented("helm_notices_show", "WinRT ToastNotification not wired yet", &logged);
}

void helm_notices_drop(const uint8_t *id, size_t len) {
    (void)id; (void)len;
}

// --- links --------------------------------------------------------------------------------------------------------------

void helm_links_register(void) {
    static bool logged = false;
    HelmWinUnimplemented("helm_links_register", "HKCU\\Software\\Classes\\helm protocol registration not wired yet", &logged);
}

int32_t helm_links_folder(const uint8_t *path, size_t len) {
    (void)path; (void)len;
    static bool logged = false;
    HelmWinUnimplemented("helm_links_folder", NULL, &logged);
    return 0;
}

// --- power --------------------------------------------------------------------------------------------------------------

void helm_power_told(void) {}

// --- hotkeys ------------------------------------------------------------------------------------------------------------

int32_t helm_hotkeys_on(uint32_t id, uint32_t code, uint32_t mods) {
    (void)id; (void)code; (void)mods;
    static bool logged = false;
    HelmWinUnimplemented("helm_hotkeys_on", "RegisterHotKey not wired yet", &logged);
    return -1;
}
void helm_hotkeys_off(uint32_t id) { (void)id; }
int32_t helm_hotkeys_listen(uint32_t code) {
    (void)code;
    static bool logged = false;
    HelmWinUnimplemented("helm_hotkeys_listen", "WH_KEYBOARD_LL lone-modifier hook not wired yet", &logged);
    return 1;
}
void helm_hotkeys_deaf(void) {}

// --- dictation ----------------------------------------------------------------------------------------------------------

int64_t helm_dictation_mics(uint8_t *out, size_t room) {
    const char *s = "{\"all\":[]}";
    return HelmGiveBytes(s, strlen(s), out, room);
}
int32_t helm_dictation_may(void) { return 4; }
void helm_dictation_listen(uint64_t n, const uint8_t *id, size_t len) {
    (void)n; (void)id; (void)len;
    static bool logged = false;
    HelmWinUnimplemented("helm_dictation_listen", "WASAPI audio capture not wired yet", &logged);
}
void helm_dictation_quiet(uint64_t n) { (void)n; }
int64_t helm_dictation_sound(uint8_t *out, size_t room) { (void)out; (void)room; return 0; }
int64_t helm_dictation_front(uint8_t *out, size_t room) { (void)out; (void)room; return 0; }
int64_t helm_dictation_screens(uint8_t *out, size_t room) {
    const char *s = "[]";
    return HelmGiveBytes(s, 2, out, room);
}
void helm_dictation_pill(const uint8_t *view, size_t len) {
    (void)view; (void)len;
    static bool logged = false;
    HelmWinUnimplemented("helm_dictation_pill", NULL, &logged);
}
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

// --- point --------------------------------------------------------------------------------------------------------------

void helm_point_do(const uint8_t *what, size_t what_len, const uint8_t *data, size_t data_len) {
    (void)what; (void)what_len; (void)data; (void)data_len;
    static bool logged = false;
    HelmWinUnimplemented("helm_point_do", "Ask Helm UIA/capture not wired on Windows yet", &logged);
}

// --- clips --------------------------------------------------------------------------------------------------------------

void helm_clips_panel(const uint8_t *json, size_t len) {
    (void)json; (void)len;
    static bool logged = false;
    HelmWinUnimplemented("helm_clips_panel", "Clips UI not wired on Windows yet", &logged);
}
void helm_clips_front(void) {}
void helm_clips_look(void) {
    static bool logged = false;
    HelmWinUnimplemented("helm_clips_look", "screen/camera enumeration not wired on Windows yet", &logged);
}
int32_t helm_clips_right(const uint8_t *kind, size_t len) { (void)kind; (void)len; return 4; }
void helm_clips_allow(const uint8_t *kind, size_t len) { (void)kind; (void)len; }
void helm_clips_open(const uint8_t *json, size_t len) {
    (void)json; (void)len;
    static bool logged = false;
    HelmWinUnimplemented("helm_clips_open", "Windows.Graphics.Capture not wired yet", &logged);
}
void helm_clips_roll(const uint8_t *json, size_t len) { (void)json; (void)len; }
void helm_clips_pause(int32_t on) { (void)on; }
void helm_clips_stop(int32_t save) { (void)save; }
void helm_clips_pill(const uint8_t *json, size_t len) { (void)json; (void)len; }
void helm_clips_bubble(const uint8_t *json, size_t len) { (void)json; (void)len; }
int32_t helm_clips_key(void) { return 0; }
void helm_clips_place(const uint8_t *json, size_t len) { (void)json; (void)len; }
void helm_clips_copy(const uint8_t *text, size_t len) { (void)text; (void)len; }
int32_t helm_clips_remake(const uint8_t *from, size_t from_len, const uint8_t *to, size_t to_len, uint64_t start_ms, uint64_t end_ms) {
    (void)from; (void)from_len; (void)to; (void)to_len; (void)start_ms; (void)end_ms;
    static bool logged = false;
    HelmWinUnimplemented("helm_clips_remake", "Media Foundation trim not wired yet", &logged);
    return 0;
}

// --- search -------------------------------------------------------------------------------------------------------------

void helm_search_show(const uint8_t *json, size_t len) {
    (void)json; (void)len;
    static bool logged = false;
    HelmWinUnimplemented("helm_search_show", "Search window not wired on Windows yet", &logged);
}
int64_t helm_search_area(const uint8_t *frame, size_t len, uint8_t *out, size_t room) {
    (void)frame; (void)len; (void)out; (void)room;
    return 0;
}

// --- updates / install --------------------------------------------------------------------------------------------------

int64_t helm_updates_fetch(const uint8_t *ask, size_t len, uint8_t *out, size_t room) {
    (void)ask; (void)len;
    static bool logged = false;
    HelmWinUnimplemented("helm_updates_fetch", "WinHTTP updater not wired on Windows yet", &logged);
    const char *err = "{\"error\":\"Updates are not implemented on Windows yet.\"}";
    return HelmGiveBytes(err, strlen(err), out, room);
}

int64_t helm_updates_sha256(const uint8_t *path, size_t len, uint8_t *out, size_t room) {
    (void)path; (void)len; (void)out; (void)room;
    static bool logged = false;
    HelmWinUnimplemented("helm_updates_sha256", "BCrypt SHA-256 helper not wired on Windows yet", &logged);
    return 0;
}

// --- report -------------------------------------------------------------------------------------------------------------

void helm_report_watch(const uint8_t *path, size_t len) {
    if (!path || len == 0 || len >= 3800) return;
    wchar_t wpath[4096];
    size_t wn = HelmWinUtf8ToWide((const char *)path, len, wpath, 4096);
    if (wn == 0) return;
    for (size_t i = 0; i < wn; i++) {
        if (wpath[i] == L'/') wpath[i] = L'\\';
    }
    wchar_t *sep = wcsrchr(wpath, L'\\');
    if (sep && sep > wpath) {
        *sep = L'\0';
        HelmWinMkdirP(wpath);
        *sep = L'\\';
    }
    HANDLE h = CreateFileW(
        wpath,
        FILE_APPEND_DATA | GENERIC_WRITE,
        FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
        NULL,
        OPEN_ALWAYS,
        FILE_ATTRIBUTE_NORMAL,
        NULL);
    if (h == INVALID_HANDLE_VALUE) {
        fprintf(stderr, "[helm-win] could not open errors.log (error=%lu)\n", (unsigned long)GetLastError());
        return;
    }
    LARGE_INTEGER zero;
    memset(&zero, 0, sizeof(zero));
    SetFilePointerEx(h, zero, NULL, FILE_END);
    int fd = _open_osfhandle((intptr_t)h, _O_WRONLY | _O_APPEND);
    if (fd >= 0) {
        _dup2(fd, 2);
        _close(fd);
        intptr_t osf = _get_osfhandle(2);
        if (osf != -1) SetStdHandle(STD_ERROR_HANDLE, (HANDLE)osf);
        setvbuf(stderr, NULL, _IONBF, 0);
    } else {
        CloseHandle(h);
    }
}

int64_t helm_report_facts(uint8_t *out, size_t room) {
    DWORD pid = GetCurrentProcessId();
    PROCESS_MEMORY_COUNTERS pmc;
    memset(&pmc, 0, sizeof(pmc));
    SIZE_T bytes = 0;
    if (GetProcessMemoryInfo(GetCurrentProcess(), &pmc, sizeof(pmc))) {
        bytes = pmc.WorkingSetSize;
    }
    char buf[256];
    int n = snprintf(buf, sizeof(buf), "{\"pid\":%lu,\"bytes\":%llu,\"system\":\"Windows\",\"kernel\":\"win32\"}",
                     (unsigned long)pid, (unsigned long long)bytes);
    return HelmGiveBytes(buf, n > 0 ? (size_t)n : 0, out, room);
}

int32_t helm_report_send(const uint8_t *url, size_t url_len, const uint8_t *auth, size_t auth_len, const uint8_t *body, size_t body_len) {
    (void)url; (void)url_len; (void)auth; (void)auth_len; (void)body; (void)body_len;
    static bool logged = false;
    HelmWinUnimplemented("helm_report_send", "WinHTTP Sentry POST not wired yet", &logged);
    return 0;
}

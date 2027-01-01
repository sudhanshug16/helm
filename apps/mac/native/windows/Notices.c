// Windows notifications with click routing.
// Uses Shell_NotifyIconW(NIM_MODIFY, NIF_INFO) (rendered as native Action Center Toast on Windows 10/11
// with zero MSIX/COM packaging needed), tracks per-key slots for replacement/drop, checks foreground app
// for `unless_front`, and routes NIN_BALLOONUSERCLICK back to ("notices", "clicked", at_json).
#include "HelmWin.h"
#include "MenuJson.h"

#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#define MAX_NOTICES 64

typedef struct {
    bool used;
    char id[256];
    char at[512];
    char body[512];
} ActiveNotice;

static SRWLOCK      n_mu = SRWLOCK_INIT;
static ActiveNotice active[MAX_NOTICES];
static int          last_shown_idx = -1;
static bool         pending_balloon = false;
static char         pending_body[512] = "";

static int find_slot_by_id(const char *id) {
    if (!id || !id[0]) return -1;
    for (int i = 0; i < MAX_NOTICES; i++) {
        if (active[i].used && strcmp(active[i].id, id) == 0) return i;
    }
    return -1;
}

static int alloc_slot(const char *id) {
    int ix = find_slot_by_id(id);
    if (ix >= 0) return ix;
    for (int i = 0; i < MAX_NOTICES; i++) {
        if (!active[i].used) {
            memset(&active[i], 0, sizeof(active[i]));
            active[i].used = true;
            snprintf(active[i].id, sizeof(active[i].id), "%s", id);
            return i;
        }
    }
    memset(&active[0], 0, sizeof(active[0]));
    active[0].used = true;
    snprintf(active[0].id, sizeof(active[0].id), "%s", id);
    return 0;
}

static bool ascii_ieq(const char *a, const char *b) {
    while (*a && *b) {
        char ca = *a++, cb = *b++;
        if (ca >= 'A' && ca <= 'Z') ca = (char)(ca - 'A' + 'a');
        if (cb >= 'A' && cb <= 'Z') cb = (char)(cb - 'A' + 'a');
        if (ca != cb) return false;
    }
    return *a == '\0' && *b == '\0';
}

static const char *base_name(const char *path) {
    const char *s = path;
    for (const char *p = path; *p; p++) {
        if (*p == '/' || *p == '\\') s = p + 1;
    }
    return s;
}

static bool is_front_app(const char *unless_front) {
    if (!unless_front || !unless_front[0]) return false;
    HWND fg = GetForegroundWindow();
    if (!fg) return false;
    DWORD pid = 0;
    GetWindowThreadProcessId(fg, &pid);
    if (pid == 0) return false;
    HANDLE proc = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, pid);
    if (!proc) return false;
    wchar_t wpath[4096];
    DWORD wlen = 4096;
    BOOL ok = QueryFullProcessImageNameW(proc, 0, wpath, &wlen);
    CloseHandle(proc);
    if (!ok || wlen == 0) return false;

    char path[4096];
    if (HelmWinWideToUtf8(wpath, path, sizeof(path)) == 0) return false;
    const char *fg_base = base_name(path);
    if (ascii_ieq(unless_front, "dev.ardia.browser")) {
        return ascii_ieq(fg_base, "ardia.exe") || ascii_ieq(fg_base, "ardia");
    }
    const char *want_base = base_name(unless_front);
    return ascii_ieq(fg_base, want_base);
}

void helm_notices_show(const uint8_t *json, size_t length) {
    if (!json || length == 0 || length > 512u * 1024u) return;
    char id[256] = "";
    char body[512] = "";
    char at[512] = "{}";
    char unless_front[512] = "";

    HelmParseJsonString((const char *)json, length, "id", id, sizeof(id));
    HelmParseJsonString((const char *)json, length, "body", body, sizeof(body));
    HelmParseJsonRaw((const char *)json, length, "at", at, sizeof(at));
    HelmParseJsonString((const char *)json, length, "unless_front", unless_front, sizeof(unless_front));

    if (!body[0]) return;
    if (unless_front[0] && is_front_app(unless_front)) return;
    if (!id[0]) snprintf(id, sizeof(id), "notice");

    AcquireSRWLockExclusive(&n_mu);
    int ix = alloc_slot(id);
    snprintf(active[ix].at, sizeof(active[ix].at), "%s", at);
    snprintf(active[ix].body, sizeof(active[ix].body), "%s", body);
    last_shown_idx = ix;
    snprintf(pending_body, sizeof(pending_body), "%s", body);
    pending_balloon = true;
    ReleaseSRWLockExclusive(&n_mu);

    HWND hwnd = HelmWinTrayHwnd();
    if (hwnd) {
        PostMessageW(hwnd, WM_APP_NOTICE_SHOW, 0, 0);
    }
}

void helm_notices_drop(const uint8_t *id_bytes, size_t length) {
    if (!id_bytes || length == 0) return;
    char id[256];
    size_t n = length < sizeof(id) - 1 ? length : sizeof(id) - 1;
    memcpy(id, id_bytes, n);
    id[n] = '\0';

    AcquireSRWLockExclusive(&n_mu);
    int ix = find_slot_by_id(id);
    if (ix >= 0) {
        active[ix].used = false;
        if (last_shown_idx == ix) last_shown_idx = -1;
    }
    ReleaseSRWLockExclusive(&n_mu);
}

void HelmWinNoticesPumpUi(void) {
    char body[512] = "";
    bool show = false;
    AcquireSRWLockExclusive(&n_mu);
    if (pending_balloon) {
        show = true;
        pending_balloon = false;
        snprintf(body, sizeof(body), "%s", pending_body);
    }
    ReleaseSRWLockExclusive(&n_mu);
    if (!show || !body[0]) return;

    wchar_t wbody[256];
    HelmWinUtf8ToWide(body, strlen(body), wbody, 256);
    HelmWinTrayShowBalloon(L"Helm", wbody);
}

bool HelmWinNoticesOnClickById(const char *id_or_empty) {
    char at[512] = "";
    AcquireSRWLockExclusive(&n_mu);
    int ix = -1;
    if (id_or_empty && id_or_empty[0]) {
        ix = find_slot_by_id(id_or_empty);
    } else if (last_shown_idx >= 0 && last_shown_idx < MAX_NOTICES && active[last_shown_idx].used) {
        ix = last_shown_idx;
    } else {
        for (int i = MAX_NOTICES - 1; i >= 0; i--) {
            if (active[i].used) { ix = i; break; }
        }
    }
    if (ix >= 0) {
        snprintf(at, sizeof(at), "%s", active[ix].at);
        active[ix].used = false;
        if (last_shown_idx == ix) last_shown_idx = -1;
    }
    ReleaseSRWLockExclusive(&n_mu);

    if (at[0]) {
        HelmWinPost("notices", "clicked", at);
        return true;
    }
    fprintf(stderr, "[helm-win] notice click did not match any active notice (id=%s)\n",
            (id_or_empty && id_or_empty[0]) ? id_or_empty : "<latest>");
    fflush(stderr);
    return false;
}

void HelmWinNoticesOnBalloonClick(void) {
    (void)HelmWinNoticesOnClickById("");
}

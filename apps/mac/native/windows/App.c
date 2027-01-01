// Windows core glue: SRWLOCK/CONDITION_VARIABLE message queue, single-instance lock, console/session shutdown,
// Win32 GetMessageW main loop, bundle metadata, private files, IANA timezone hour (icu.dll), and login item.
#include "HelmWin.h"
#include "HelmCommon.h"
#include "MenuJson.h"

#include <stdio.h>
#include <stdlib.h>
#include <string.h>

// --- UTF-8 <-> UTF-16 & path helpers ------------------------------------------------------------------------------------

size_t HelmWinUtf8ToWide(const char *utf8, size_t len, wchar_t *out, size_t wcap) {
    if (!out || wcap == 0) return 0;
    if (!utf8 || len == 0) {
        out[0] = L'\0';
        return 0;
    }
    int n = MultiByteToWideChar(CP_UTF8, 0, utf8, (int)len, out, (int)(wcap - 1));
    if (n < 0) n = 0;
    out[n] = L'\0';
    return (size_t)n;
}

size_t HelmWinWideToUtf8(const wchar_t *wide, char *out, size_t cap) {
    if (!out || cap == 0) return 0;
    if (!wide || !wide[0]) {
        out[0] = '\0';
        return 0;
    }
    int n = WideCharToMultiByte(CP_UTF8, 0, wide, -1, out, (int)cap, NULL, NULL);
    if (n <= 0) {
        out[0] = '\0';
        return 0;
    }
    return (size_t)(n - 1);
}

void HelmWinMkdirP(const wchar_t *dir) {
    if (!dir || !dir[0]) return;
    wchar_t tmp[4096];
    size_t n = wcslen(dir);
    if (n == 0 || n >= 4096) return;
    for (size_t i = 0; i <= n; i++) {
        tmp[i] = (dir[i] == L'/') ? L'\\' : dir[i];
    }
    size_t start = 0;
    // Skip drive prefix "C:\" or UNC prefix "\\server\share\"
    if (n >= 3 && tmp[1] == L':' && tmp[2] == L'\\') {
        start = 3;
    } else if (n >= 2 && tmp[0] == L'\\' && tmp[1] == L'\\') {
        start = 2;
        while (start < n && tmp[start] != L'\\') start++;
        if (start < n) start++;
        while (start < n && tmp[start] != L'\\') start++;
        if (start < n) start++;
    } else if (tmp[0] == L'\\') {
        start = 1;
    }
    for (size_t i = start; i < n; i++) {
        if (tmp[i] == L'\\') {
            tmp[i] = L'\0';
            if (tmp[0] != L'\0') CreateDirectoryW(tmp, NULL);
            tmp[i] = L'\\';
        }
    }
    CreateDirectoryW(tmp, NULL);
}

static SRWLOCK log_mu = SRWLOCK_INIT;

void HelmWinUnimplemented(const char *fn_name, const char *detail, bool *logged_flag) {
    AcquireSRWLockExclusive(&log_mu);
    bool should_log = true;
    if (logged_flag) {
        if (*logged_flag) should_log = false;
        else *logged_flag = true;
    }
    if (should_log) {
        if (detail && detail[0]) {
            fprintf(stderr, "[helm-win] not implemented on Windows yet: %s (%s)\n", fn_name, detail);
        } else {
            fprintf(stderr, "[helm-win] not implemented on Windows yet: %s\n", fn_name);
        }
        fflush(stderr);
    }
    ReleaseSRWLockExclusive(&log_mu);
}

// --- Message queue between native/workers and the Blood core ------------------------------------------------------------

typedef struct MsgNode {
    uint8_t *bytes;
    size_t len;
    struct MsgNode *next;
} MsgNode;

static SRWLOCK            q_mu = SRWLOCK_INIT;
static CONDITION_VARIABLE q_cv = CONDITION_VARIABLE_INIT;
static MsgNode           *q_head = NULL;
static MsgNode           *q_tail = NULL;

static void queue_push(const uint8_t *bytes, size_t len) {
    uint8_t *copy = (uint8_t *)malloc(len ? len : 1);
    if (!copy) return;
    if (len) memcpy(copy, bytes, len);
    MsgNode *node = (MsgNode *)malloc(sizeof(MsgNode));
    if (!node) { free(copy); return; }
    node->bytes = copy;
    node->len = len;
    node->next = NULL;

    AcquireSRWLockExclusive(&q_mu);
    if (q_tail) q_tail->next = node; else q_head = node;
    q_tail = node;
    WakeConditionVariable(&q_cv);
    ReleaseSRWLockExclusive(&q_mu);
}

void HelmWinPost(const char *to, const char *kind, const char *data) {
    size_t total = 0;
    uint8_t *buf = HelmPackMessage(to, kind, data, &total);
    if (!buf) return;
    queue_push(buf, total);
    free(buf);
}

void helm_post(const uint8_t *message, size_t length) {
    queue_push(message, length);
}

int64_t helm_next(int64_t timeout_ms, uint8_t *out, size_t room) {
    AcquireSRWLockExclusive(&q_mu);
    if (!q_head) {
        if (timeout_ms < 0) {
            while (!q_head) {
                SleepConditionVariableSRW(&q_cv, &q_mu, INFINITE, 0);
            }
        } else if (timeout_ms > 0) {
            ULONGLONG deadline = GetTickCount64() + (ULONGLONG)timeout_ms;
            while (!q_head) {
                ULONGLONG now = GetTickCount64();
                if (now >= deadline) break;
                ULONGLONG rem = deadline - now;
                DWORD wait_ms = rem > 0x7FFFFFFFULL ? 0x7FFFFFFF : (DWORD)rem;
                if (!SleepConditionVariableSRW(&q_cv, &q_mu, wait_ms, 0)) {
                    if (GetLastError() == ERROR_TIMEOUT) break;
                }
            }
        }
    }
    if (!q_head) {
        ReleaseSRWLockExclusive(&q_mu);
        return 0;
    }
    MsgNode *node = q_head;
    int64_t len = (int64_t)node->len;
    if (node->len <= room) {
        if (node->len && out) memcpy(out, node->bytes, node->len);
        q_head = node->next;
        if (!q_head) q_tail = NULL;
        free(node->bytes);
        free(node);
    } else {
        len = -len;
    }
    ReleaseSRWLockExclusive(&q_mu);
    return len;
}

// --- Single instance & shutdown signals ---------------------------------------------------------------------------------

// Windows LockFileEx is mandatory: lock byte offset 1 exclusively so another instance can still read the 'e'
// ("ending") marker at byte offset 0 without hitting ERROR_LOCK_VIOLATION.
static HANDLE lock_handle = INVALID_HANDLE_VALUE;
static DWORD  main_thread_id = 0;
static volatile LONG stopping = 0;

static void write_lock_marker(HANDLE h, char ch) {
    if (h == INVALID_HANDLE_VALUE) return;
    OVERLAPPED ov;
    memset(&ov, 0, sizeof(ov));
    ov.Offset = 0;
    DWORD written = 0;
    WriteFile(h, &ch, 1, &written, &ov);
    FlushFileBuffers(h);
}

static char read_lock_marker(HANDLE h) {
    if (h == INVALID_HANDLE_VALUE) return 0;
    OVERLAPPED ov;
    memset(&ov, 0, sizeof(ov));
    ov.Offset = 0;
    char ch = 0;
    DWORD got = 0;
    if (ReadFile(h, &ch, 1, &got, &ov) && got == 1) return ch;
    return 0;
}

int32_t helm_only_one(const uint8_t *folder, size_t length) {
    if (!folder || length == 0 || length >= 3800) return 1;
    wchar_t wdir[4096];
    size_t wn = HelmWinUtf8ToWide((const char *)folder, length, wdir, 4000);
    if (wn == 0) return 1;
    for (size_t i = 0; i < wn; i++) {
        if (wdir[i] == L'/') wdir[i] = L'\\';
    }
    HelmWinMkdirP(wdir);

    wchar_t wpath[4096];
    _snwprintf(wpath, 4096, L"%s\\app.lock", wdir);
    wpath[4095] = L'\0';

    HANDLE h = CreateFileW(
        wpath,
        GENERIC_READ | GENERIC_WRITE,
        FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
        NULL,
        OPEN_ALWAYS,
        FILE_ATTRIBUTE_NORMAL,
        NULL);
    if (h == INVALID_HANDLE_VALUE) return 1;

    for (int tries = 0; tries < 350; tries++) {
        OVERLAPPED ov;
        memset(&ov, 0, sizeof(ov));
        ov.Offset = 1;
        if (LockFileEx(h, LOCKFILE_EXCLUSIVE_LOCK | LOCKFILE_FAIL_IMMEDIATELY, 0, 1, 0, &ov)) {
            lock_handle = h;
            write_lock_marker(lock_handle, 0);
            return 1;
        }
        if (read_lock_marker(h) != 'e') break;
        Sleep(100);
    }
    CloseHandle(h);
    return 0;
}

void helm_ends(void) {
    write_lock_marker(lock_handle, 'e');
}

static BOOL WINAPI ctrl_handler(DWORD ctrl_type) {
    switch (ctrl_type) {
        case CTRL_C_EVENT:
        case CTRL_BREAK_EVENT:
        case CTRL_CLOSE_EVENT:
        case CTRL_LOGOFF_EVENT:
        case CTRL_SHUTDOWN_EVENT:
            helm_ends();
            HelmWinPost("app", "ending", "");
            return TRUE;
        default:
            return FALSE;
    }
}

void helm_signals(void) {
    SetConsoleCtrlHandler(ctrl_handler, TRUE);
}

// --- Main Win32 message loop --------------------------------------------------------------------------------------------

void helm_run(void) {
    main_thread_id = GetCurrentThreadId();
    HelmWinTrayStart();
    HelmWinPost("app", "started", "");

    MSG msg;
    while (!InterlockedCompareExchange(&stopping, 0, 0)) {
        BOOL r = GetMessageW(&msg, NULL, 0, 0);
        if (r <= 0) break;
        TranslateMessage(&msg);
        DispatchMessageW(&msg);
    }

    HelmWinTrayStop();
    if (lock_handle != INVALID_HANDLE_VALUE) {
        CloseHandle(lock_handle);
        lock_handle = INVALID_HANDLE_VALUE;
    }
    ExitProcess(0);
}

void helm_exit(void) {
    InterlockedExchange(&stopping, 1);
    HelmWinTrayWakeExit();
    if (main_thread_id != 0) {
        PostThreadMessageW(main_thread_id, WM_QUIT, 0, 0);
    }
}

void helm_fail(const uint8_t *why, size_t length) {
    if (why && length) {
        fwrite(why, 1, length, stderr);
        fputc('\n', stderr);
        fflush(stderr);
    }
    ExitProcess(1);
}

// --- Bundle / env metadata & helpers ------------------------------------------------------------------------------------

static bool get_env_utf8(const wchar_t *name, char *out, size_t cap) {
    wchar_t wval[4096];
    DWORD n = GetEnvironmentVariableW(name, wval, 4096);
    if (n == 0 || n >= 4096) return false;
    HelmWinWideToUtf8(wval, out, cap);
    return out[0] != '\0';
}

static bool get_exe_path_utf8(char *out, size_t cap) {
    wchar_t wexe[4096];
    DWORD n = GetModuleFileNameW(NULL, wexe, 4096);
    if (n == 0 || n >= 4096) return false;
    HelmWinWideToUtf8(wexe, out, cap);
    return out[0] != '\0';
}

int64_t helm_bundle(const uint8_t *what, size_t length, uint8_t *out, size_t room) {
    char key[128];
    if (!what || length == 0 || length >= sizeof(key)) return 0;
    memcpy(key, what, length);
    key[length] = '\0';

    char buf[4096];
    if (strcmp(key, "version") == 0) {
        if (!get_env_utf8(L"HELM_VERSION", buf, sizeof(buf))) {
            snprintf(buf, sizeof(buf), "0.0.0-windows-trial");
        }
        return HelmGiveBytes(buf, strlen(buf), out, room);
    }
    if (strcmp(key, "id") == 0) {
        if (!get_env_utf8(L"HELM_BUNDLE_ID", buf, sizeof(buf))) {
            snprintf(buf, sizeof(buf), "dev.helm.windows.test");
        }
        return HelmGiveBytes(buf, strlen(buf), out, room);
    }
    if (strcmp(key, "resources") == 0) {
        if (get_env_utf8(L"HELM_RESOURCES_DIR", buf, sizeof(buf))) {
            return HelmGiveBytes(buf, strlen(buf), out, room);
        }
        if (get_exe_path_utf8(buf, sizeof(buf))) {
            char *sep = strrchr(buf, '\\');
            char *fwd = strrchr(buf, '/');
            if (fwd && (!sep || fwd > sep)) sep = fwd;
            if (sep) {
                *sep = '\0';
                return HelmGiveBytes(buf, strlen(buf), out, room);
            }
        }
        return 0;
    }
    if (strcmp(key, "path") == 0) {
        if (get_exe_path_utf8(buf, sizeof(buf))) {
            return HelmGiveBytes(buf, strlen(buf), out, room);
        }
        return 0;
    }
    return 0;
}

void helm_private_file(const uint8_t *path, size_t length) {
    if (!path || length == 0 || length >= 3800) return;
    wchar_t wpath[4096];
    size_t wn = HelmWinUtf8ToWide((const char *)path, length, wpath, 4096);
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
        GENERIC_WRITE,
        FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
        NULL,
        OPEN_ALWAYS,
        FILE_ATTRIBUTE_NORMAL,
        NULL);
    if (h != INVALID_HANDLE_VALUE) CloseHandle(h);
}

// --- IANA timezone current hour via Windows built-in icu.dll (Windows 10 1903+ / Windows 11) ----------------------------

typedef uint16_t HelmUChar;
typedef int32_t  HelmUErrorCode;
typedef uint8_t  HelmUBool;
typedef double   HelmUDate;
typedef void     HelmUCalendar;

typedef int32_t        (*fn_ucal_getCanonicalTimeZoneID)(const HelmUChar *, int32_t, HelmUChar *, int32_t, HelmUBool *, HelmUErrorCode *);
typedef HelmUCalendar *(*fn_ucal_open)(const HelmUChar *, int32_t, const char *, int32_t, HelmUErrorCode *);
typedef HelmUDate      (*fn_ucal_getNow)(void);
typedef void           (*fn_ucal_setMillis)(HelmUCalendar *, HelmUDate, HelmUErrorCode *);
typedef int32_t        (*fn_ucal_get)(const HelmUCalendar *, int32_t, HelmUErrorCode *);
typedef void           (*fn_ucal_close)(HelmUCalendar *);

static SRWLOCK icu_mu = SRWLOCK_INIT;
static bool    icu_probed = false;
static bool    icu_ok = false;
static fn_ucal_getCanonicalTimeZoneID p_ucal_canon = NULL;
static fn_ucal_open                   p_ucal_open = NULL;
static fn_ucal_getNow                 p_ucal_now = NULL;
static fn_ucal_setMillis              p_ucal_set_millis = NULL;
static fn_ucal_get                    p_ucal_get = NULL;
static fn_ucal_close                  p_ucal_close = NULL;

static bool ensure_icu(void) {
    AcquireSRWLockExclusive(&icu_mu);
    if (!icu_probed) {
        icu_probed = true;
        HMODULE mod = LoadLibraryW(L"icu.dll");
        if (mod) {
            p_ucal_canon = (fn_ucal_getCanonicalTimeZoneID)(void *)GetProcAddress(mod, "ucal_getCanonicalTimeZoneID");
            p_ucal_open = (fn_ucal_open)(void *)GetProcAddress(mod, "ucal_open");
            p_ucal_now = (fn_ucal_getNow)(void *)GetProcAddress(mod, "ucal_getNow");
            p_ucal_set_millis = (fn_ucal_setMillis)(void *)GetProcAddress(mod, "ucal_setMillis");
            p_ucal_get = (fn_ucal_get)(void *)GetProcAddress(mod, "ucal_get");
            p_ucal_close = (fn_ucal_close)(void *)GetProcAddress(mod, "ucal_close");
            icu_ok = (p_ucal_canon && p_ucal_open && p_ucal_now && p_ucal_set_millis && p_ucal_get && p_ucal_close);
        }
    }
    bool ok = icu_ok;
    ReleaseSRWLockExclusive(&icu_mu);
    return ok;
}

int32_t helm_hour(const uint8_t *zone, size_t length) {
    if (!zone || length == 0 || length >= 128) return -1;
    char tz[128];
    memcpy(tz, zone, length);
    tz[length] = '\0';
    if (tz[0] == '/' || strstr(tz, "..") != NULL) return -1;
    if (strcmp(tz, "UTC") == 0 || strcmp(tz, "GMT") == 0) {
        SYSTEMTIME st;
        GetSystemTime(&st);
        return (int32_t)st.wHour;
    }
    if (!ensure_icu()) {
        static bool logged = false;
        HelmWinUnimplemented("helm_hour", "icu.dll unavailable on this Windows build", &logged);
        return -1;
    }
    wchar_t wtz[128];
    size_t wn = HelmWinUtf8ToWide(tz, length, wtz, 128);
    if (wn == 0) return -1;

    HelmUChar canon[128];
    HelmUBool is_system = 0;
    HelmUErrorCode status = 0;
    int32_t cn = p_ucal_canon((const HelmUChar *)wtz, (int32_t)wn, canon, 128, &is_system, &status);
    if (status > 0 || !is_system || cn <= 0) return -1;

    // UCAL_GREGORIAN = 1, UCAL_HOUR_OF_DAY = 11.
    status = 0;
    HelmUCalendar *cal = p_ucal_open(canon, cn, "en_US", 1, &status);
    if (status > 0 || !cal) {
        if (cal) p_ucal_close(cal);
        return -1;
    }
    p_ucal_set_millis(cal, p_ucal_now(), &status);
    int32_t hr = p_ucal_get(cal, 11, &status);
    p_ucal_close(cal);
    return (status <= 0 && hr >= 0 && hr <= 23) ? hr : -1;
}

// --- Open at Login (HKCU\Software\Microsoft\Windows\CurrentVersion\Run) -------------------------------------------------

static const wchar_t *RUN_SUBKEY = L"Software\\Microsoft\\Windows\\CurrentVersion\\Run";
static const wchar_t *RUN_VALUE = L"Helm";

int32_t helm_login_get(void) {
    DWORD type = 0;
    DWORD cb = 0;
    LSTATUS rc = RegGetValueW(HKEY_CURRENT_USER, RUN_SUBKEY, RUN_VALUE, RRF_RT_REG_SZ, &type, NULL, &cb);
    return (rc == ERROR_SUCCESS && cb > sizeof(wchar_t)) ? 1 : 0;
}

int32_t helm_login_set(int32_t on) {
    HKEY key = NULL;
    if (RegCreateKeyExW(HKEY_CURRENT_USER, RUN_SUBKEY, 0, NULL, 0, KEY_SET_VALUE, NULL, &key, NULL) != ERROR_SUCCESS) {
        return 0;
    }
    LSTATUS rc;
    if (!on) {
        rc = RegDeleteValueW(key, RUN_VALUE);
        RegCloseKey(key);
        return (rc == ERROR_SUCCESS || rc == ERROR_FILE_NOT_FOUND) ? 1 : 0;
    }
    wchar_t exe[4096];
    DWORD n = GetModuleFileNameW(NULL, exe, 4096);
    if (n == 0 || n >= 4000) {
        RegCloseKey(key);
        return 0;
    }
    wchar_t cmd[4200];
    _snwprintf(cmd, 4200, L"\"%s\" --helm-quiet", exe);
    cmd[4199] = L'\0';
    DWORD bytes = (DWORD)((wcslen(cmd) + 1) * sizeof(wchar_t));
    rc = RegSetValueExW(key, RUN_VALUE, 0, REG_SZ, (const BYTE *)cmd, bytes);
    RegCloseKey(key);
    return rc == ERROR_SUCCESS ? 1 : 0;
}

// --- Dialogs / browser open / reveal / tray bridge ----------------------------------------------------------------------

void helm_ask(const uint8_t *json, size_t length) {
    static bool logged = false;
    HelmWinUnimplemented("helm_ask", "confirmation dialog not wired; answering yes so Quit does not hang", &logged);
    char to[64] = "quit";
    char kind[64] = "answer";
    HelmParseJsonString((const char *)json, length, "to", to, sizeof(to));
    HelmParseJsonString((const char *)json, length, "kind", kind, sizeof(kind));
    HelmWinPost(to, kind, "yes");
}

void helm_open_in(const uint8_t *app, size_t app_len, const uint8_t *url, size_t url_len,
                  const uint8_t *to, size_t to_len, const uint8_t *kind, size_t kind_len) {
    (void)app; (void)app_len; (void)url; (void)url_len;
    static bool logged = false;
    HelmWinUnimplemented("helm_open_in", "opening URLs in Ardia is not wired on Windows yet", &logged);
    char t[64] = "", k[64] = "";
    if (to && to_len < sizeof(t)) { memcpy(t, to, to_len); t[to_len] = '\0'; }
    if (kind && kind_len < sizeof(k)) { memcpy(k, kind, kind_len); k[kind_len] = '\0'; }
    if (t[0] && k[0]) HelmWinPost(t, k, "no");
}

void helm_reveal(const uint8_t *path, size_t length) {
    (void)path; (void)length;
    static bool logged = false;
    HelmWinUnimplemented("helm_reveal", "Explorer reveal is not wired on Windows yet", &logged);
}

void helm_tray_menu(const uint8_t *json, size_t length) {
    HelmWinTrayApplyMenu((const char *)json, length);
}

void helm_tray_title(const uint8_t *title, size_t title_len, const uint8_t *tip, size_t tip_len) {
    HelmWinTrayApplyTitle((const char *)title, title_len, (const char *)tip, tip_len);
}

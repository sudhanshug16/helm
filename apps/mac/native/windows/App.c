// Windows core glue: SRWLOCK/CONDITION_VARIABLE message queue, single-instance lock with authenticated handover token,
// private file DACLs, tamper-proof release mode detection, DLL search hardening, Win32 GetMessageW main loop,
// bundle metadata, IANA timezone hour (icu.dll from System32), and login item.
#include "HelmWin.h"
#include "HelmCommon.h"
#include "MenuJson.h"

#include <aclapi.h>
#include <bcrypt.h>
#include <objbase.h>
#include <sddl.h>
#include <shellapi.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#ifndef LOAD_LIBRARY_SEARCH_SYSTEM32
#define LOAD_LIBRARY_SEARCH_SYSTEM32 0x00000800
#endif

// Embedded Win32 RT_RCDATA resource ID injected by build-windows.ps1 -Release ("release").
#define HELM_BUILD_MODE_RES_ID 100

typedef BOOL (WINAPI *fn_SetDefaultDllDirectories)(DWORD);

void HelmWinHardenDllSearchOrder(void) {
    static volatile LONG done = 0;
    if (InterlockedCompareExchange(&done, 1, 0) != 0) return;
    SetDllDirectoryW(L"");
    HMODULE k32 = GetModuleHandleW(L"kernel32.dll");
    if (k32) {
        fn_SetDefaultDllDirectories fn =
            (fn_SetDefaultDllDirectories)(void *)GetProcAddress(k32, "SetDefaultDllDirectories");
        if (fn) fn(LOAD_LIBRARY_SEARCH_SYSTEM32);
    }
}

// --- Private owner-only NTFS DACL (Current User + SYSTEM + Administrators, inheritance blocked) -------------------------

void HelmWinSetPrivateDacl(const wchar_t *path) {
    if (!path || !path[0]) return;
    HANDLE tok = NULL;
    if (!OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &tok)) return;

    DWORD cb = 0;
    GetTokenInformation(tok, TokenUser, NULL, 0, &cb);
    if (cb == 0 || cb > 65536) { CloseHandle(tok); return; }

    PTOKEN_USER tu = (PTOKEN_USER)malloc(cb);
    if (!tu) { CloseHandle(tok); return; }
    if (!GetTokenInformation(tok, TokenUser, tu, cb, &cb)) {
        free(tu);
        CloseHandle(tok);
        return;
    }
    CloseHandle(tok);

    LPWSTR user_sid_str = NULL;
    if (ConvertSidToStringSidW(tu->User.Sid, &user_sid_str) && user_sid_str) {
        // Protected DACL ("D:P"): only current user, SYSTEM, and Administrators get Full Control.
        wchar_t sddl[512];
        int n = _snwprintf(sddl, 512, L"D:P(A;;FA;;;%s)(A;;FA;;;SY)(A;;FA;;;BA)", user_sid_str);
        LocalFree(user_sid_str);
        if (n > 0 && n < 512) {
            PSECURITY_DESCRIPTOR sd = NULL;
            if (ConvertStringSecurityDescriptorToSecurityDescriptorW(sddl, SDDL_REVISION_1, &sd, NULL) && sd) {
                BOOL dacl_present = FALSE, dacl_defaulted = FALSE;
                PACL dacl = NULL;
                if (GetSecurityDescriptorDacl(sd, &dacl_present, &dacl, &dacl_defaulted) && dacl_present && dacl) {
                    wchar_t mutable_path[4096];
                    wcsncpy(mutable_path, path, 4095);
                    mutable_path[4095] = L'\0';
                    SetNamedSecurityInfoW(
                        mutable_path, SE_FILE_OBJECT,
                        DACL_SECURITY_INFORMATION | PROTECTED_DACL_SECURITY_INFORMATION,
                        NULL, NULL, dacl, NULL);
                }
                LocalFree(sd);
            }
        }
    }
    free(tu);
}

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

// --- Single instance, authenticated handover token & shutdown signals ---------------------------------------------------

static HANDLE  lock_handle = INVALID_HANDLE_VALUE;
static wchar_t lock_folder[4096] = L"";
static DWORD   main_thread_id = 0;
static volatile LONG stopping = 0;
static SRWLOCK handover_mu = SRWLOCK_INIT;
static char    handover_token[65] = "";

static bool is_handover_url(const char *arg) {
    if (!arg || !arg[0]) return false;
    bool scheme_ok = strncmp(arg, "helm://", 7) == 0 ||
                     strncmp(arg, "http://", 7) == 0 ||
                     strncmp(arg, "https://", 8) == 0;
    if (!scheme_ok) return false;
    size_t len = strlen(arg);
    if (len >= 8192) return false;
    for (size_t i = 0; i < len; i++) {
        unsigned char c = (unsigned char)arg[i];
        if (c <= 0x20 || c == '"' || c == 0x7F) return false;
    }
    return true;
}

static bool read_startup_args(char *url_out, size_t url_cap, bool *quiet_out) {
    if (url_out && url_cap) url_out[0] = '\0';
    if (quiet_out) *quiet_out = false;
    int argc = 0;
    LPWSTR *argv = CommandLineToArgvW(GetCommandLineW(), &argc);
    if (!argv) return false;
    bool after_dashdash = false;
    for (int i = 1; i < argc; i++) {
        char arg[8192];
        if (HelmWinWideToUtf8(argv[i], arg, sizeof(arg)) == 0) continue;
        if (!after_dashdash && strcmp(arg, "--") == 0) {
            after_dashdash = true;
            continue;
        }
        if (!after_dashdash && strcmp(arg, "--helm-quiet") == 0) {
            if (quiet_out) *quiet_out = true;
        } else if (url_out && url_out[0] == '\0' && is_handover_url(arg)) {
            snprintf(url_out, url_cap, "%s", arg);
            if (after_dashdash) break;
        }
    }
    LocalFree(argv);
    return url_out && url_out[0] != '\0';
}

static void instance_hwnd_path(const wchar_t *folder, wchar_t *out, size_t wcap) {
    _snwprintf(out, wcap, L"%s\\instance.hwnd", folder);
    out[wcap - 1] = L'\0';
}

void HelmWinWriteInstanceHwnd(HWND hwnd) {
    if (!lock_folder[0] || !hwnd) return;
    uint8_t rnd[32];
    if (BCryptGenRandom(NULL, rnd, sizeof(rnd), BCRYPT_USE_SYSTEM_PREFERRED_RNG) != 0) {
        return;
    }
    char tok[65];
    for (int i = 0; i < 32; i++) snprintf(tok + i * 2, 3, "%02x", rnd[i]);
    tok[64] = '\0';

    AcquireSRWLockExclusive(&handover_mu);
    memcpy(handover_token, tok, sizeof(handover_token));
    ReleaseSRWLockExclusive(&handover_mu);

    wchar_t path[4096];
    instance_hwnd_path(lock_folder, path, 4096);
    HANDLE h = CreateFileW(path, GENERIC_WRITE, FILE_SHARE_READ,
                           NULL, CREATE_ALWAYS, FILE_ATTRIBUTE_NORMAL, NULL);
    if (h == INVALID_HANDLE_VALUE) return;
    HelmWinSetPrivateDacl(path);
    char buf[128];
    int n = snprintf(buf, sizeof(buf), "%llu %s\n", (unsigned long long)(uintptr_t)hwnd, tok);
    if (n > 0) {
        DWORD written = 0;
        WriteFile(h, buf, (DWORD)n, &written, NULL);
        FlushFileBuffers(h);
    }
    CloseHandle(h);
}

void HelmWinClearInstanceHwnd(void) {
    AcquireSRWLockExclusive(&handover_mu);
    SecureZeroMemory(handover_token, sizeof(handover_token));
    ReleaseSRWLockExclusive(&handover_mu);
    if (!lock_folder[0]) return;
    wchar_t path[4096];
    instance_hwnd_path(lock_folder, path, 4096);
    DeleteFileW(path);
}

bool HelmWinVerifyHandoverToken(const char *token, size_t len) {
    if (!token || len != 64) return false;
    char expected[65];
    AcquireSRWLockShared(&handover_mu);
    memcpy(expected, handover_token, sizeof(expected));
    ReleaseSRWLockShared(&handover_mu);
    if (expected[0] == '\0') return false;
    unsigned char diff = 0;
    for (size_t i = 0; i < 64; i++) {
        diff |= (unsigned char)(token[i] ^ expected[i]);
    }
    SecureZeroMemory(expected, sizeof(expected));
    return diff == 0;
}

static HWND read_instance_hwnd_and_token(const wchar_t *folder, char token_out[65]) {
    token_out[0] = '\0';
    wchar_t path[4096];
    instance_hwnd_path(folder, path, 4096);
    HANDLE h = CreateFileW(path, GENERIC_READ, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
                           NULL, OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, NULL);
    if (h == INVALID_HANDLE_VALUE) return NULL;
    char buf[160] = "";
    DWORD got = 0;
    BOOL ok = ReadFile(h, buf, sizeof(buf) - 1, &got, NULL);
    CloseHandle(h);
    if (!ok || got == 0) return NULL;
    buf[got] = '\0';

    char *sp = strchr(buf, ' ');
    if (!sp) return NULL;
    *sp = '\0';
    unsigned long long raw = strtoull(buf, NULL, 10);
    HWND target = (HWND)(uintptr_t)raw;
    if (!target || !IsWindow(target)) return NULL;
    wchar_t cls[64] = L"";
    if (GetClassNameW(target, cls, 64) <= 0 || wcscmp(cls, L"HelmTrayWindow") != 0) return NULL;

    const char *tok = sp + 1;
    size_t tlen = 0;
    while (tok[tlen] && tok[tlen] != '\r' && tok[tlen] != '\n' && tok[tlen] != ' ') tlen++;
    if (tlen != 64) return NULL;
    memcpy(token_out, tok, 64);
    token_out[64] = '\0';
    return target;
}

static void handover_to_existing(const wchar_t *folder) {
    char url[8192] = "";
    bool quiet = false;
    read_startup_args(url, sizeof(url), &quiet);
    if (quiet && url[0] == '\0') return;

    HWND target = NULL;
    char tok[65] = "";
    for (int i = 0; i < 20; i++) {
        target = read_instance_hwnd_and_token(folder, tok);
        if (target) break;
        Sleep(50);
    }
    if (!target || tok[0] == '\0') return;

    COPYDATASTRUCT cds;
    memset(&cds, 0, sizeof(cds));
    char *payload = NULL;
    if (url[0]) {
        size_t ulen = strlen(url);
        if (ulen >= sizeof(url)) return;
        size_t plen = 64 + 1 + ulen;
        payload = (char *)malloc(plen);
        if (!payload) return;
        memcpy(payload, tok, 64);
        payload[64] = '\0';
        memcpy(payload + 65, url, ulen);
        cds.dwData = HELM_COPYDATA_LINK;
        cds.cbData = (DWORD)plen;
        cds.lpData = payload;
    } else {
        cds.dwData = HELM_COPYDATA_REOPEN;
        cds.cbData = 64;
        cds.lpData = tok;
    }
    DWORD_PTR res = 0;
    SendMessageTimeoutW(target, WM_COPYDATA, 0, (LPARAM)&cds, SMTO_ABORTIFHUNG, 2000, &res);
    free(payload);
}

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
    HelmWinHardenDllSearchOrder();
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
            wcsncpy(lock_folder, wdir, 4095);
            lock_folder[4095] = L'\0';
            write_lock_marker(lock_handle, 0);
            return 1;
        }
        if (read_lock_marker(h) != 'e') break;
        Sleep(100);
    }
    CloseHandle(h);
    handover_to_existing(wdir);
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

static void delete_retry_wide(const wchar_t *path) {
    if (GetFileAttributesW(path) == INVALID_FILE_ATTRIBUTES) return;
    for (int i = 0; i < 40; i++) {
        if (DeleteFileW(path) || GetLastError() == ERROR_FILE_NOT_FOUND) return;
        Sleep(25);
    }
}

static void cleanup_old_binaries(void) {
    wchar_t exe[4096];
    if (!HelmWinGetExePathWide(exe, 4000)) return;
    wchar_t old_exe[4096];
    _snwprintf(old_exe, 4096, L"%s.old", exe);
    old_exe[4095] = L'\0';
    delete_retry_wide(old_exe);
    wchar_t *sep = wcsrchr(exe, L'\\');
    if (sep) {
        *sep = L'\0';
        wchar_t old_helmd[4096];
        _snwprintf(old_helmd, 4096, L"%s\\resources\\bin\\helmd.exe.old", exe);
        old_helmd[4095] = L'\0';
        delete_retry_wide(old_helmd);
    }
}

typedef BOOL (WINAPI *fn_SetProcessDpiAwarenessContext)(DPI_AWARENESS_CONTEXT);

void helm_run(void) {
    HelmWinHardenDllSearchOrder();
    bool com_inited = SUCCEEDED(CoInitializeEx(NULL, COINIT_APARTMENTTHREADED));
    HMODULE u32 = GetModuleHandleW(L"user32.dll");
    if (u32) {
        fn_SetProcessDpiAwarenessContext fn =
            (fn_SetProcessDpiAwarenessContext)(void *)GetProcAddress(u32, "SetProcessDpiAwarenessContext");
        if (fn) fn(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
    }
    cleanup_old_binaries();
    main_thread_id = GetCurrentThreadId();
    HelmWinTrayStart();

    char start_url[8192] = "";
    bool quiet = false;
    if (read_startup_args(start_url, sizeof(start_url), &quiet)) {
        HelmWinPost("app", "started", "link");
        HelmWinPost("app", "link", start_url);
    } else {
        HelmWinPost("app", "started", quiet ? "quiet" : "");
    }

    MSG msg;
    while (!InterlockedCompareExchange(&stopping, 0, 0)) {
        BOOL r = GetMessageW(&msg, NULL, 0, 0);
        if (r <= 0) break;
        if (msg.hwnd && HelmWinIsDialogHwnd(msg.hwnd)) {
            HWND dlg = GetAncestor(msg.hwnd, GA_ROOT);
            if (dlg && IsDialogMessageW(dlg, &msg)) continue;
        }
        TranslateMessage(&msg);
        DispatchMessageW(&msg);
    }

    HelmWinDictationStop();
    HelmWinTrayStop();
    HelmWinUiCleanup();
    if (com_inited) CoUninitialize();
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

// --- Bundle / env metadata & tamper-proof release detection -------------------------------------------------------------

bool HelmWinGetEnvUtf8(const wchar_t *name, char *out, size_t cap) {
    wchar_t wval[4096];
    DWORD n = GetEnvironmentVariableW(name, wval, 4096);
    if (n == 0 || n >= 4096) return false;
    HelmWinWideToUtf8(wval, out, cap);
    return out[0] != '\0';
}

bool HelmWinGetExePathWide(wchar_t *out, size_t wcap) {
    if (!out || wcap == 0) return false;
    DWORD n = GetModuleFileNameW(NULL, out, (DWORD)wcap);
    return n > 0 && n < wcap;
}

static bool read_resource_file(const wchar_t *res_dir, const wchar_t *name, char *out, size_t cap) {
    if (!res_dir || !res_dir[0] || !name || !out || cap == 0) return false;
    wchar_t p[4096];
    _snwprintf(p, 4096, L"%s\\%s", res_dir, name);
    p[4095] = L'\0';
    HANDLE h = CreateFileW(p, GENERIC_READ, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
                           NULL, OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, NULL);
    if (h == INVALID_HANDLE_VALUE) return false;
    DWORD got = 0;
    BOOL ok = ReadFile(h, out, (DWORD)(cap - 1), &got, NULL);
    CloseHandle(h);
    if (!ok || got == 0) return false;
    out[got] = '\0';
    while (got > 0 && (out[got - 1] == '\r' || out[got - 1] == '\n' || out[got - 1] == ' ' || out[got - 1] == '\t')) {
        out[--got] = '\0';
    }
    return out[0] != '\0';
}

// Always resolves resources relative to this executable's own directory (ignores HELM_RESOURCES_DIR).
static bool get_exe_resources_dir_wide(wchar_t *out, size_t wcap) {
    wchar_t wexe[4096];
    if (!HelmWinGetExePathWide(wexe, 4000)) return false;
    wchar_t *sep = wcsrchr(wexe, L'\\');
    if (!sep) return false;
    *sep = L'\0';
    wchar_t sub[4096];
    _snwprintf(sub, 4096, L"%s\\resources", wexe);
    sub[4095] = L'\0';
    DWORD attr = GetFileAttributesW(sub);
    if (attr != INVALID_FILE_ATTRIBUTES && (attr & FILE_ATTRIBUTE_DIRECTORY)) {
        wcsncpy(out, sub, wcap - 1);
        out[wcap - 1] = L'\0';
        return true;
    }
    wcsncpy(out, wexe, wcap - 1);
    out[wcap - 1] = L'\0';
    return true;
}

static bool has_embedded_release_marker(void) {
    HMODULE mod = GetModuleHandleW(NULL);
    if (!mod) return false;
    HRSRC hr = FindResourceW(mod, MAKEINTRESOURCEW(HELM_BUILD_MODE_RES_ID), RT_RCDATA);
    if (!hr) return false;
    DWORD sz = SizeofResource(mod, hr);
    HGLOBAL hd = LoadResource(mod, hr);
    if (!hd || sz < 7 || sz > 64) return false;
    const char *p = (const char *)LockResource(hd);
    if (!p) return false;
    return (sz >= 7 && memcmp(p, "release", 7) == 0);
}

// Tamper-proof release check:
// 1. Embedded PE RT_RCDATA marker ("release", injected by build-windows.ps1 -Release) -> ALWAYS true.
// 2. Exe-adjacent resources\BUNDLE_ID == "dev.helm.desktop" -> ALWAYS true (ignores env overrides).
// 3. Only if neither marks this binary as a release build, consult HELM_BUNDLE_ID / HELM_RESOURCES_DIR for tests.
bool HelmWinIsReleased(void) {
    if (has_embedded_release_marker()) return true;
    char id[128] = "";
    wchar_t exe_res[4096] = L"";
    if (get_exe_resources_dir_wide(exe_res, 4096) && read_resource_file(exe_res, L"BUNDLE_ID", id, sizeof(id))) {
        if (strcmp(id, "dev.helm.desktop") == 0) return true;
    }
    if (HelmWinGetEnvUtf8(L"HELM_BUNDLE_ID", id, sizeof(id))) {
        return strcmp(id, "dev.helm.desktop") == 0;
    }
    return false;
}

static bool get_resources_dir_wide(wchar_t *out, size_t wcap) {
    if (!HelmWinIsReleased()) {
        wchar_t wenv[4096] = L"";
        DWORD n = GetEnvironmentVariableW(L"HELM_RESOURCES_DIR", wenv, 4096);
        if (n > 0 && n < 4096) {
            wcsncpy(out, wenv, wcap - 1);
            out[wcap - 1] = L'\0';
            return true;
        }
    }
    return get_exe_resources_dir_wide(out, wcap);
}

static bool get_exe_path_utf8(char *out, size_t cap) {
    wchar_t wexe[4096];
    if (!HelmWinGetExePathWide(wexe, 4096)) return false;
    HelmWinWideToUtf8(wexe, out, cap);
    return out[0] != '\0';
}

int64_t helm_bundle(const uint8_t *what, size_t length, uint8_t *out, size_t room) {
    char key[128];
    if (!what || length == 0 || length >= sizeof(key)) return 0;
    memcpy(key, what, length);
    key[length] = '\0';

    bool released = HelmWinIsReleased();
    wchar_t res_w[4096] = L"";
    bool has_res = get_resources_dir_wide(res_w, 4096);
    char buf[4096];

    if (strcmp(key, "version") == 0) {
        if (!released && HelmWinGetEnvUtf8(L"HELM_VERSION", buf, sizeof(buf))) return HelmGiveBytes(buf, strlen(buf), out, room);
        if (has_res && read_resource_file(res_w, L"VERSION", buf, sizeof(buf))) return HelmGiveBytes(buf, strlen(buf), out, room);
        snprintf(buf, sizeof(buf), "0.0.0-windows-trial");
        return HelmGiveBytes(buf, strlen(buf), out, room);
    }
    if (strcmp(key, "id") == 0) {
        if (released) return HelmGiveBytes("dev.helm.desktop", 16, out, room);
        if (HelmWinGetEnvUtf8(L"HELM_BUNDLE_ID", buf, sizeof(buf))) return HelmGiveBytes(buf, strlen(buf), out, room);
        if (has_res && read_resource_file(res_w, L"BUNDLE_ID", buf, sizeof(buf))) return HelmGiveBytes(buf, strlen(buf), out, room);
        snprintf(buf, sizeof(buf), "dev.helm.windows.test");
        return HelmGiveBytes(buf, strlen(buf), out, room);
    }
    if (strcmp(key, "arch") == 0) {
        return HelmGiveBytes("x64", 3, out, room);
    }
    if (strcmp(key, "install") == 0) {
        if (!released && HelmWinGetEnvUtf8(L"HELM_INSTALL_KIND", buf, sizeof(buf))) return HelmGiveBytes(buf, strlen(buf), out, room);
        if (has_res && read_resource_file(res_w, L"INSTALL_KIND", buf, sizeof(buf))) return HelmGiveBytes(buf, strlen(buf), out, room);
        return HelmGiveBytes("windows", 7, out, room);
    }
    if (strcmp(key, "sentry") == 0) {
        if (has_res && read_resource_file(res_w, L"SENTRY_DSN", buf, sizeof(buf))) return HelmGiveBytes(buf, strlen(buf), out, room);
        return 0;
    }
    if (strcmp(key, "sentry_helmd") == 0) {
        if (has_res && read_resource_file(res_w, L"BACKEND_SENTRY_DSN", buf, sizeof(buf))) return HelmGiveBytes(buf, strlen(buf), out, room);
        return 0;
    }
    if (strcmp(key, "resources") == 0) {
        if (has_res && HelmWinWideToUtf8(res_w, buf, sizeof(buf)) > 0) {
            return HelmGiveBytes(buf, strlen(buf), out, room);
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
    if (h != INVALID_HANDLE_VALUE) {
        CloseHandle(h);
        HelmWinSetPrivateDacl(wpath);
    }
}

// --- IANA timezone current hour via Windows built-in icu.dll (loaded strictly from System32) ----------------------------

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
        HMODULE mod = LoadLibraryExW(L"icu.dll", NULL, LOAD_LIBRARY_SEARCH_SYSTEM32);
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

static void login_value_name(wchar_t *out, size_t wcap) {
    if (!HelmWinIsReleased()) {
        char custom[128] = "";
        if (HelmWinGetEnvUtf8(L"HELM_LOGIN_REG_VALUE", custom, sizeof(custom))) {
            HelmWinUtf8ToWide(custom, strlen(custom), out, wcap);
            return;
        }
    }
    wcsncpy(out, L"Helm", wcap - 1);
    out[wcap - 1] = L'\0';
}

int32_t helm_login_get(void) {
    wchar_t val[128];
    login_value_name(val, 128);
    DWORD type = 0;
    DWORD cb = 0;
    LSTATUS rc = RegGetValueW(HKEY_CURRENT_USER, RUN_SUBKEY, val, RRF_RT_REG_SZ, &type, NULL, &cb);
    return (rc == ERROR_SUCCESS && cb > sizeof(wchar_t)) ? 1 : 0;
}

int32_t helm_login_set(int32_t on) {
    wchar_t val[128];
    login_value_name(val, 128);
    HKEY key = NULL;
    if (RegCreateKeyExW(HKEY_CURRENT_USER, RUN_SUBKEY, 0, NULL, 0, KEY_SET_VALUE, NULL, &key, NULL) != ERROR_SUCCESS) {
        return 0;
    }
    LSTATUS rc;
    if (!on) {
        rc = RegDeleteValueW(key, val);
        RegCloseKey(key);
        return (rc == ERROR_SUCCESS || rc == ERROR_FILE_NOT_FOUND) ? 1 : 0;
    }
    wchar_t exe[4096];
    if (!HelmWinGetExePathWide(exe, 4000)) {
        RegCloseKey(key);
        return 0;
    }
    wchar_t cmd[4200];
    _snwprintf(cmd, 4200, L"\"%s\" --helm-quiet", exe);
    cmd[4199] = L'\0';
    DWORD bytes = (DWORD)((wcslen(cmd) + 1) * sizeof(wchar_t));
    rc = RegSetValueExW(key, val, 0, REG_SZ, (const BYTE *)cmd, bytes);
    RegCloseKey(key);
    return rc == ERROR_SUCCESS ? 1 : 0;
}

// --- Tray bridge --------------------------------------------------------------------------------------------------------

void helm_tray_menu(const uint8_t *json, size_t length) {
    HelmWinTrayApplyMenu((const char *)json, length);
}

void helm_tray_title(const uint8_t *title, size_t title_len, const uint8_t *tip, size_t tip_len) {
    HelmWinTrayApplyTitle((const char *)title, title_len, (const char *)tip, tip_len);
}

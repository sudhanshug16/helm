// Single-file per-user Windows installer (`Helm_<version>_x64.exe`) and uninstaller (`Uninstall Helm.exe`).
// - Per-user, zero administrator rights (asInvoker manifest), /SUBSYSTEM:WINDOWS (no console window).
// - Hardened against DLL planting (SetDefaultDllDirectories + LOAD_LIBRARY_SEARCH_SYSTEM32 + /DEPENDENTLOADFLAG:0x800).
// - Full UTF-16 Unicode & >260 char long-path (`\\?\`) support with pure-C ZIP extraction (Zip.c).
// - Staged extraction + full rollback on failure (old version still starts on disk full / corrupt archive / abort).
// - Manifest-scoped uninstaller: deletes only files Helm installed, never follows junctions/symlinks, keeps ~/.helm intact.
#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#ifndef NOMINMAX
#define NOMINMAX
#endif
#define COBJMACROS

#include <windows.h>
#include <bcrypt.h>
#include <commctrl.h>
#include <objbase.h>
#include <shellapi.h>
#include <shlobj.h>
#include <shobjidl.h>
#include <tlhelp32.h>

#include "Zip.h"

#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#ifndef LOAD_LIBRARY_SEARCH_SYSTEM32
#define LOAD_LIBRARY_SEARCH_SYSTEM32 0x00000800
#endif
#ifndef DWMWA_USE_IMMERSIVE_DARK_MODE
#define DWMWA_USE_IMMERSIVE_DARK_MODE 20
#endif
#ifndef DWMWA_WINDOW_CORNER_PREFERENCE
#define DWMWA_WINDOW_CORNER_PREFERENCE 33
#endif
#ifndef DWMWCP_ROUND
#define DWMWCP_ROUND 2
#endif

#define INST_PATH_CAP 8192
#define WM_INST_PROGRESS (WM_APP + 1)
#define WM_INST_DONE     (WM_APP + 2)

typedef HRESULT (WINAPI *fn_DwmSetWindowAttribute)(HWND, DWORD, LPCVOID, DWORD);
typedef UINT    (WINAPI *fn_GetDpiForWindow)(HWND);
typedef BOOL    (WINAPI *fn_SetProcessDpiAwarenessContext)(DPI_AWARENESS_CONTEXT);
typedef BOOL    (WINAPI *fn_SetDefaultDllDirectories)(DWORD);

// --- Configuration parsed from CLI arguments ----------------------------------------------------------------------------

typedef struct InstOpts {
    bool     silent;
    bool     uninstall;
    bool     no_launch;
    bool     no_path;
    bool     no_shortcuts;
    bool     has_payload;
    wchar_t  install_dir[4096];
    wchar_t  start_menu_dir[4096];
    wchar_t  protocol_key[512];
    wchar_t  uninstall_key[512];
    wchar_t  self_exe[4096];
    uint64_t zip_offset;
    uint64_t zip_size;
} InstOpts;

static InstOpts      g_opts;
static HWND          g_hwnd = NULL;
static HWND          g_status = NULL;
static HWND          g_prog = NULL;
static HWND          g_btn = NULL;
static HFONT         g_font_title = NULL;
static HFONT         g_font_body = NULL;
static bool          g_dark = false;
static HBRUSH        g_bg_brush = NULL;
static int           g_exit_code = 0;
static HANDLE        g_worker = NULL;
static volatile LONG g_worker_done = 0;

// --- String list for manifest & rollback --------------------------------------------------------------------------------

typedef struct StrList {
    char **items;
    size_t count;
    size_t cap;
} StrList;

static bool sl_add_unique(StrList *sl, const char *s) {
    if (!sl || !s || !s[0]) return false;
    for (size_t i = 0; i < sl->count; i++) {
        if (_stricmp(sl->items[i], s) == 0) return true;
    }
    if (sl->count == sl->cap) {
        size_t ncap = sl->cap ? sl->cap * 2 : 64;
        if (ncap > 32768) return false;
        char **ni = (char **)realloc(sl->items, ncap * sizeof(char *));
        if (!ni) return false;
        sl->items = ni;
        sl->cap = ncap;
    }
    size_t len = strlen(s);
    char *copy = (char *)malloc(len + 1);
    if (!copy) return false;
    memcpy(copy, s, len + 1);
    sl->items[sl->count++] = copy;
    return true;
}

static void sl_free(StrList *sl) {
    if (!sl) return;
    for (size_t i = 0; i < sl->count; i++) free(sl->items[i]);
    free(sl->items);
    sl->items = NULL;
    sl->count = sl->cap = 0;
}

// --- DLL planting protection, Registry & Long-Path helpers --------------------------------------------------------------

static void harden_dll_search_order(void) {
    SetDllDirectoryW(L"");
    HMODULE k32 = GetModuleHandleW(L"kernel32.dll");
    if (k32) {
        fn_SetDefaultDllDirectories fn =
            (fn_SetDefaultDllDirectories)(void *)GetProcAddress(k32, "SetDefaultDllDirectories");
        if (fn) fn(LOAD_LIBRARY_SEARCH_SYSTEM32);
    }
}

static bool is_dark_mode(void) {
    DWORD val = 1, cb = sizeof(val);
    return RegGetValueW(HKEY_CURRENT_USER,
                        L"Software\\Microsoft\\Windows\\CurrentVersion\\Themes\\Personalize",
                        L"AppsUseLightTheme", RRF_RT_REG_DWORD, NULL, &val, &cb) == ERROR_SUCCESS && val == 0;
}

static void style_win11(HWND hwnd, bool dark) {
    HMODULE dwm = LoadLibraryExW(L"dwmapi.dll", NULL, LOAD_LIBRARY_SEARCH_SYSTEM32);
    if (!dwm) return;
    fn_DwmSetWindowAttribute fn = (fn_DwmSetWindowAttribute)(void *)GetProcAddress(dwm, "DwmSetWindowAttribute");
    if (fn) {
        BOOL d = dark ? TRUE : FALSE;
        fn(hwnd, DWMWA_USE_IMMERSIVE_DARK_MODE, &d, sizeof(d));
        DWORD r = DWMWCP_ROUND;
        fn(hwnd, DWMWA_WINDOW_CORNER_PREFERENCE, &r, sizeof(r));
    }
    FreeLibrary(dwm);
}

static int win_dpi(HWND hwnd) {
    HMODULE u32 = GetModuleHandleW(L"user32.dll");
    if (u32) {
        fn_GetDpiForWindow fn = (fn_GetDpiForWindow)(void *)GetProcAddress(u32, "GetDpiForWindow");
        if (fn && hwnd) {
            UINT d = fn(hwnd);
            if (d >= 72) return (int)d;
        }
    }
    return 96;
}

static int sx(int px, int dpi) { return MulDiv(px, dpi, 96); }

static bool is_reparse_long(const wchar_t *lp) {
    DWORD attr = GetFileAttributesW(lp);
    return (attr != INVALID_FILE_ATTRIBUTES) && ((attr & FILE_ATTRIBUTE_REPARSE_POINT) != 0);
}

static bool join_long_path(const wchar_t *base, const wchar_t *rel, wchar_t *out, size_t wcap) {
    wchar_t *lb = (wchar_t *)malloc(INST_PATH_CAP * sizeof(wchar_t));
    if (!lb) return false;
    if (!HelmWinZipToLongPath(base, lb, INST_PATH_CAP)) { free(lb); return false; }
    if (!rel || !rel[0]) {
        size_t n = wcslen(lb);
        if (n >= wcap) { free(lb); return false; }
        memcpy(out, lb, (n + 1) * sizeof(wchar_t));
        free(lb);
        return true;
    }
    size_t bl = wcslen(lb);
    size_t rl = wcslen(rel);
    bool slash = (bl > 0 && lb[bl - 1] == L'\\');
    if (bl + (slash ? 0 : 1) + rl + 1 > wcap) { free(lb); return false; }
    memcpy(out, lb, bl * sizeof(wchar_t));
    size_t pos = bl;
    if (!slash) out[pos++] = L'\\';
    for (size_t i = 0; i < rl; i++) out[pos++] = (rel[i] == L'/') ? L'\\' : rel[i];
    out[pos] = L'\0';
    free(lb);
    return true;
}

static bool mkdir_p_long(const wchar_t *dir) {
    if (!dir || !dir[0]) return false;
    wchar_t *tmp = (wchar_t *)malloc(INST_PATH_CAP * sizeof(wchar_t));
    if (!tmp) return false;
    if (!HelmWinZipToLongPath(dir, tmp, INST_PATH_CAP)) { free(tmp); return false; }
    size_t n = wcslen(tmp);
    size_t start = 0;
    if (wcsncmp(tmp, L"\\\\?\\UNC\\", 8) == 0) {
        start = 8;
        while (start < n && tmp[start] != L'\\') start++;
        if (start < n) start++;
        while (start < n && tmp[start] != L'\\') start++;
        if (start < n) start++;
    } else if (wcsncmp(tmp, L"\\\\?\\", 4) == 0 && n >= 7 && tmp[5] == L':' && tmp[6] == L'\\') {
        start = 7;
    } else if (n >= 3 && tmp[1] == L':' && tmp[2] == L'\\') {
        start = 3;
    }
    for (size_t i = start; i < n; i++) {
        if (tmp[i] == L'\\') {
            tmp[i] = L'\0';
            if (tmp[0]) {
                DWORD attr = GetFileAttributesW(tmp);
                if (attr != INVALID_FILE_ATTRIBUTES) {
                    if ((attr & FILE_ATTRIBUTE_REPARSE_POINT) || !(attr & FILE_ATTRIBUTE_DIRECTORY)) {
                        free(tmp);
                        return false;
                    }
                } else if (!CreateDirectoryW(tmp, NULL) && GetLastError() != ERROR_ALREADY_EXISTS) {
                    free(tmp);
                    return false;
                }
            }
            tmp[i] = L'\\';
        }
    }
    DWORD attr = GetFileAttributesW(tmp);
    bool ok = false;
    if (attr != INVALID_FILE_ATTRIBUTES) {
        ok = !(attr & FILE_ATTRIBUTE_REPARSE_POINT) && ((attr & FILE_ATTRIBUTE_DIRECTORY) != 0);
    } else {
        ok = CreateDirectoryW(tmp, NULL) || GetLastError() == ERROR_ALREADY_EXISTS;
    }
    free(tmp);
    return ok;
}

static bool is_valid_install_dir(const wchar_t *dir) {
    if (!dir || !dir[0]) return false;
    size_t n = wcslen(dir);
    if (n < 4 || n >= 3800) return false;
    // Reject drive roots like "C:\" or "C:" and relative or ".." paths.
    while (n > 0 && (dir[n - 1] == L'\\' || dir[n - 1] == L'/')) n--;
    if (n <= 2) return false;
    if (dir[1] == L':' && n == 2) return false;
    for (size_t i = 0; i < n; i++) {
        if (dir[i] == L'.' && i + 1 < n && dir[i + 1] == L'.') {
            bool l = (i == 0 || dir[i - 1] == L'\\' || dir[i - 1] == L'/');
            bool r = (i + 2 == n || dir[i + 2] == L'\\' || dir[i + 2] == L'/');
            if (l && r) return false;
        }
    }
    return true;
}

static bool reg_set_sz(HKEY root, const wchar_t *subkey, const wchar_t *name, const wchar_t *val) {
    HKEY key = NULL;
    if (RegCreateKeyExW(root, subkey, 0, NULL, 0, KEY_SET_VALUE, NULL, &key, NULL) != ERROR_SUCCESS) return false;
    DWORD cb = (DWORD)((wcslen(val) + 1) * sizeof(wchar_t));
    LSTATUS rc = RegSetValueExW(key, name, 0, REG_SZ, (const BYTE *)val, cb);
    RegCloseKey(key);
    return rc == ERROR_SUCCESS;
}

static bool reg_set_dword(HKEY root, const wchar_t *subkey, const wchar_t *name, DWORD val) {
    HKEY key = NULL;
    if (RegCreateKeyExW(root, subkey, 0, NULL, 0, KEY_SET_VALUE, NULL, &key, NULL) != ERROR_SUCCESS) return false;
    LSTATUS rc = RegSetValueExW(key, name, 0, REG_DWORD, (const BYTE *)&val, sizeof(val));
    RegCloseKey(key);
    return rc == ERROR_SUCCESS;
}

static void reg_del_tree(HKEY root, const wchar_t *subkey) {
    if (!subkey || !subkey[0]) return;
    RegDeleteTreeW(root, subkey);
}

static void read_version_file(const wchar_t *install_dir, wchar_t *out, size_t cap) {
    wcsncpy(out, L"0.0.0", cap - 1);
    out[cap - 1] = L'\0';
    wchar_t *lp = (wchar_t *)malloc(INST_PATH_CAP * sizeof(wchar_t));
    if (!lp) return;
    if (!join_long_path(install_dir, L"resources\\VERSION", lp, INST_PATH_CAP)) { free(lp); return; }
    HANDLE fh = CreateFileW(lp, GENERIC_READ, FILE_SHARE_READ | FILE_SHARE_WRITE, NULL, OPEN_EXISTING, 0, NULL);
    free(lp);
    if (fh == INVALID_HANDLE_VALUE) return;
    char buf[128] = "";
    DWORD got = 0;
    if (ReadFile(fh, buf, sizeof(buf) - 1, &got, NULL) && got > 0) {
        buf[got] = '\0';
        while (got > 0 && (buf[got - 1] == '\r' || buf[got - 1] == '\n' || buf[got - 1] == ' ')) buf[--got] = '\0';
        if (buf[0]) {
            int n = MultiByteToWideChar(CP_UTF8, 0, buf, -1, out, (int)cap);
            if (n <= 0) wcsncpy(out, L"0.0.0", cap - 1);
        }
    }
    CloseHandle(fh);
}

// Never follows junctions or symlinks (prevents infinite loops and escaping install_dir).
static uint64_t dir_size_bytes_safe(const wchar_t *long_dir, int depth) {
    if (depth > 32 || is_reparse_long(long_dir)) return 0;
    size_t dlen = wcslen(long_dir);
    if (dlen + 4 >= INST_PATH_CAP) return 0;
    wchar_t *pat = (wchar_t *)malloc((dlen + 4) * sizeof(wchar_t));
    if (!pat) return 0;
    _snwprintf(pat, dlen + 4, L"%s\\*", long_dir);
    pat[dlen + 3] = L'\0';
    WIN32_FIND_DATAW fd;
    HANDLE h = FindFirstFileW(pat, &fd);
    free(pat);
    if (h == INVALID_HANDLE_VALUE) return 0;
    uint64_t total = 0;
    wchar_t *child = (wchar_t *)malloc(INST_PATH_CAP * sizeof(wchar_t));
    if (child) {
        do {
            if (wcscmp(fd.cFileName, L".") == 0 || wcscmp(fd.cFileName, L"..") == 0) continue;
            if (fd.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT) continue;
            int cn = _snwprintf(child, INST_PATH_CAP, L"%s\\%s", long_dir, fd.cFileName);
            if (cn <= 0 || (size_t)cn >= INST_PATH_CAP) continue;
            if (fd.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) {
                total += dir_size_bytes_safe(child, depth + 1);
            } else {
                total += ((uint64_t)fd.nFileSizeHigh << 32) | (uint64_t)fd.nFileSizeLow;
            }
        } while (FindNextFileW(h, &fd));
        free(child);
    }
    FindClose(h);
    return total;
}

// Deletes a temporary staging/backup directory that WE created; NEVER follows reparse points.
static void remove_owned_tree_no_reparse(const wchar_t *long_dir, int depth) {
    if (!long_dir || !long_dir[0] || depth > 32) return;
    if (is_reparse_long(long_dir)) return;
    size_t dlen = wcslen(long_dir);
    if (dlen + 4 >= INST_PATH_CAP) return;
    wchar_t *pat = (wchar_t *)malloc((dlen + 4) * sizeof(wchar_t));
    if (!pat) return;
    _snwprintf(pat, dlen + 4, L"%s\\*", long_dir);
    pat[dlen + 3] = L'\0';
    WIN32_FIND_DATAW fd;
    HANDLE h = FindFirstFileW(pat, &fd);
    free(pat);
    if (h != INVALID_HANDLE_VALUE) {
        wchar_t *child = (wchar_t *)malloc(INST_PATH_CAP * sizeof(wchar_t));
        if (child) {
            do {
                if (wcscmp(fd.cFileName, L".") == 0 || wcscmp(fd.cFileName, L"..") == 0) continue;
                int cn = _snwprintf(child, INST_PATH_CAP, L"%s\\%s", long_dir, fd.cFileName);
                if (cn <= 0 || (size_t)cn >= INST_PATH_CAP) continue;
                if (fd.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT) {
                    // Never recurse into a junction/symlink.
                    continue;
                }
                if (fd.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) {
                    remove_owned_tree_no_reparse(child, depth + 1);
                    RemoveDirectoryW(child);
                } else {
                    SetFileAttributesW(child, FILE_ATTRIBUTE_NORMAL);
                    DeleteFileW(child);
                }
            } while (FindNextFileW(h, &fd));
            free(child);
        }
        FindClose(h);
    }
    RemoveDirectoryW(long_dir);
}

// --- Stop running Helm / helmd in target install_dir cleanly ------------------------------------------------------------

typedef struct CloseCtx {
    DWORD pid;
    bool  posted;
} CloseCtx;

static BOOL CALLBACK enum_close_tray(HWND hwnd, LPARAM lParam) {
    CloseCtx *c = (CloseCtx *)lParam;
    DWORD pid = 0;
    GetWindowThreadProcessId(hwnd, &pid);
    if (pid != c->pid) return TRUE;
    wchar_t cls[64] = L"";
    if (GetClassNameW(hwnd, cls, 64) > 0 && wcscmp(cls, L"HelmTrayWindow") == 0) {
        PostMessageW(hwnd, WM_ENDSESSION, TRUE, 0);
        c->posted = true;
    }
    return TRUE;
}

static bool path_starts_with_ci(const wchar_t *path, const wchar_t *prefix) {
    // Compare normalized paths without \\?\ prefix so QueryFullProcessImageNameW matches.
    if (wcsncmp(path, L"\\\\?\\", 4) == 0) path += 4;
    if (wcsncmp(prefix, L"\\\\?\\", 4) == 0) prefix += 4;
    size_t plen = wcslen(prefix);
    if (plen == 0) return false;
    while (plen > 0 && (prefix[plen - 1] == L'\\' || prefix[plen - 1] == L'/')) plen--;
    if (_wcsnicmp(path, prefix, plen) != 0) return false;
    return path[plen] == L'\\' || path[plen] == L'/' || path[plen] == L'\0';
}

static void stop_running_in_dir(const wchar_t *install_dir) {
    DWORD self_pid = GetCurrentProcessId();
    HANDLE snap = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
    if (snap == INVALID_HANDLE_VALUE) return;

    DWORD pids[64];
    int count = 0;

    PROCESSENTRY32W pe;
    memset(&pe, 0, sizeof(pe));
    pe.dwSize = sizeof(pe);
    if (Process32FirstW(snap, &pe)) {
        do {
            if (pe.th32ProcessID == self_pid || pe.th32ProcessID == 0) continue;
            if (_wcsicmp(pe.szExeFile, L"helm.exe") != 0 && _wcsicmp(pe.szExeFile, L"helmd.exe") != 0) continue;
            HANDLE proc = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, pe.th32ProcessID);
            if (!proc) continue;
            wchar_t img[4096] = L"";
            DWORD ilen = 4096;
            if (QueryFullProcessImageNameW(proc, 0, img, &ilen) && path_starts_with_ci(img, install_dir)) {
                if (count < 64) pids[count++] = pe.th32ProcessID;
            }
            CloseHandle(proc);
        } while (Process32NextW(snap, &pe));
    }
    CloseHandle(snap);

    for (int i = 0; i < count; i++) {
        CloseCtx ctx = { pids[i], false };
        EnumWindows(enum_close_tray, (LPARAM)&ctx);
    }

    ULONGLONG deadline = GetTickCount64() + 4000ULL;
    for (;;) {
        bool any_alive = false;
        for (int i = 0; i < count; i++) {
            HANDLE proc = OpenProcess(SYNCHRONIZE, FALSE, pids[i]);
            if (proc) {
                if (WaitForSingleObject(proc, 0) == WAIT_TIMEOUT) any_alive = true;
                CloseHandle(proc);
            }
        }
        if (!any_alive || GetTickCount64() >= deadline) break;
        Sleep(100);
    }

    for (int i = 0; i < count; i++) {
        HANDLE proc = OpenProcess(PROCESS_TERMINATE | SYNCHRONIZE, FALSE, pids[i]);
        if (proc) {
            if (WaitForSingleObject(proc, 0) == WAIT_TIMEOUT) {
                TerminateProcess(proc, 0);
                WaitForSingleObject(proc, 1500);
            }
            CloseHandle(proc);
        }
    }
}

// --- Start Menu shortcut (IShellLinkW) & HKCU\Environment\Path ----------------------------------------------------------

static void create_shortcut(const wchar_t *lnk_path, const wchar_t *target, const wchar_t *workdir, const wchar_t *desc) {
    wchar_t parent[4096];
    wcsncpy(parent, lnk_path, 4095);
    parent[4095] = L'\0';
    wchar_t *sep = wcsrchr(parent, L'\\');
    if (sep && sep > parent) { *sep = L'\0'; mkdir_p_long(parent); }

    IShellLinkW *sl = NULL;
    if (SUCCEEDED(CoCreateInstance(&CLSID_ShellLink, NULL, CLSCTX_INPROC_SERVER, &IID_IShellLinkW, (void **)&sl)) && sl) {
        IShellLinkW_SetPath(sl, target);
        IShellLinkW_SetWorkingDirectory(sl, workdir);
        IShellLinkW_SetDescription(sl, desc);
        IShellLinkW_SetIconLocation(sl, target, 0);
        IPersistFile *pf = NULL;
        if (SUCCEEDED(IShellLinkW_QueryInterface(sl, &IID_IPersistFile, (void **)&pf)) && pf) {
            IPersistFile_Save(pf, lnk_path, TRUE);
            IPersistFile_Release(pf);
        }
        IShellLinkW_Release(sl);
    }
}

static void update_user_path(const wchar_t *dir, bool add) {
    HKEY key = NULL;
    if (RegOpenKeyExW(HKEY_CURRENT_USER, L"Environment", 0, KEY_READ | KEY_SET_VALUE, &key) != ERROR_SUCCESS) return;
    wchar_t *cur = (wchar_t *)calloc(32768, sizeof(wchar_t));
    wchar_t *rebuilt = (wchar_t *)calloc(32768, sizeof(wchar_t));
    if (!cur || !rebuilt) {
        free(cur); free(rebuilt);
        RegCloseKey(key);
        return;
    }
    DWORD type = REG_EXPAND_SZ, cb = (32768 - 1) * sizeof(wchar_t);
    LSTATUS rc = RegQueryValueExW(key, L"Path", NULL, &type, (LPBYTE)cur, &cb);
    if (rc != ERROR_SUCCESS) cur[0] = L'\0';

    size_t dlen = wcslen(dir);
    while (dlen > 0 && dir[dlen - 1] == L'\\') dlen--;

    size_t used = 0;
    bool found = false;
    const wchar_t *p = cur;
    while (*p) {
        const wchar_t *semi = wcschr(p, L';');
        size_t slen = semi ? (size_t)(semi - p) : wcslen(p);
        size_t trim = slen;
        while (trim > 0 && p[trim - 1] == L'\\') trim--;
        bool match = (trim == dlen && _wcsnicmp(p, dir, dlen) == 0);
        if (match) {
            found = true;
            if (!add) {
                p = semi ? semi + 1 : p + slen;
                continue;
            }
        }
        if (slen > 0 && used + slen + 2 < 32768) {
            if (used > 0) rebuilt[used++] = L';';
            memcpy(rebuilt + used, p, slen * sizeof(wchar_t));
            used += slen;
            rebuilt[used] = L'\0';
        }
        p = semi ? semi + 1 : p + slen;
    }

    bool changed = false;
    if (add && !found) {
        if (used + dlen + 2 < 32768) {
            if (used > 0) rebuilt[used++] = L';';
            memcpy(rebuilt + used, dir, dlen * sizeof(wchar_t));
            used += dlen;
            rebuilt[used] = L'\0';
            changed = true;
        }
    } else if (!add && found) {
        changed = true;
    }

    if (changed) {
        RegSetValueExW(key, L"Path", 0, REG_EXPAND_SZ, (const BYTE *)rebuilt, (DWORD)((used + 1) * sizeof(wchar_t)));
        DWORD_PTR res = 0;
        SendMessageTimeoutW(HWND_BROADCAST, WM_SETTINGCHANGE, 0, (LPARAM)L"Environment", SMTO_ABORTIFHUNG, 1500, &res);
    }
    free(cur);
    free(rebuilt);
    RegCloseKey(key);
}

static bool write_bytes_file_long(const wchar_t *long_path, const uint8_t *data, size_t len) {
    if (is_reparse_long(long_path)) return false;
    HANDLE fh = CreateFileW(long_path, GENERIC_WRITE, 0, NULL, CREATE_ALWAYS,
                            FILE_ATTRIBUTE_NORMAL | FILE_FLAG_OPEN_REPARSE_POINT, NULL);
    if (fh == INVALID_HANDLE_VALUE) return false;
    size_t off = 0;
    bool ok = true;
    while (off < len) {
        DWORD chunk = (len - off > 65536u) ? 65536u : (DWORD)(len - off);
        DWORD wr = 0;
        if (!WriteFile(fh, data + off, chunk, &wr, NULL) || wr == 0) { ok = false; break; }
        off += wr;
    }
    if (ok) ok = FlushFileBuffers(fh) ? true : false;
    CloseHandle(fh);
    if (!ok) DeleteFileW(long_path);
    return ok;
}

static bool write_cli_shim_in(const wchar_t *root_dir) {
    wchar_t *bin_dir = (wchar_t *)malloc(INST_PATH_CAP * sizeof(wchar_t));
    wchar_t *shim = (wchar_t *)malloc(INST_PATH_CAP * sizeof(wchar_t));
    if (!bin_dir || !shim) { free(bin_dir); free(shim); return false; }
    bool ok = join_long_path(root_dir, L"bin", bin_dir, INST_PATH_CAP) &&
              mkdir_p_long(bin_dir) &&
              join_long_path(root_dir, L"bin\\helm.cmd", shim, INST_PATH_CAP);
    if (ok) {
        const char *body = "@echo off\r\nchcp 65001 >nul\r\n\"%~dp0..\\resources\\bin\\helmd.exe\" %*\r\n";
        ok = write_bytes_file_long(shim, (const uint8_t *)body, strlen(body));
    }
    free(bin_dir);
    free(shim);
    return ok;
}

// Schedules deletion of ONLY the single running uninstaller executable, followed by a NON-RECURSIVE
// RemoveDirectory on install_dir (so foreign user files or junctions are NEVER deleted).
// Always invokes PowerShell from System32 to prevent binary planting.
static void schedule_self_cleanup(const wchar_t *self_exe, const wchar_t *install_dir) {
    wchar_t sysdir[MAX_PATH] = L"";
    UINT slen = GetSystemDirectoryW(sysdir, MAX_PATH);
    if (slen == 0 || slen >= MAX_PATH - 48) return;
    wchar_t ps_exe[MAX_PATH + 64];
    _snwprintf(ps_exe, MAX_PATH + 64, L"%s\\WindowsPowerShell\\v1.0\\powershell.exe", sysdir);
    ps_exe[MAX_PATH + 63] = L'\0';

    wchar_t esc_exe[4200], esc_dir[4200];
    size_t ei = 0, di = 0;
    for (size_t i = 0; self_exe[i] && ei + 2 < 4200; i++) {
        if (self_exe[i] == L'\'') { esc_exe[ei++] = L'\''; esc_exe[ei++] = L'\''; }
        else esc_exe[ei++] = self_exe[i];
    }
    esc_exe[ei] = L'\0';
    for (size_t i = 0; install_dir[i] && di + 2 < 4200; i++) {
        if (install_dir[i] == L'\'') { esc_dir[di++] = L'\''; esc_dir[di++] = L'\''; }
        else esc_dir[di++] = install_dir[i];
    }
    esc_dir[di] = L'\0';

    wchar_t *script = (wchar_t *)malloc(9200 * sizeof(wchar_t));
    if (!script) return;
    _snwprintf(script, 9200,
               L"Start-Sleep -Milliseconds 600; "
               L"$f = '%s'; $d = '%s'; "
               L"try { if ([System.IO.File]::Exists($f) -and (([System.IO.File]::GetAttributes($f) -band 0x400) -eq 0)) { [System.IO.File]::Delete($f) } } catch {}; "
               L"try { if ([System.IO.Directory]::Exists($d) -and (([System.IO.File]::GetAttributes($d) -band 0x400) -eq 0)) { [System.IO.Directory]::Delete($d, $false) } } catch {}",
               esc_exe, esc_dir);
    script[9199] = L'\0';

    static const wchar_t B64[] = L"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    const uint8_t *bytes = (const uint8_t *)script;
    size_t blen = wcslen(script) * sizeof(wchar_t);
    size_t cap = ((blen + 2) / 3) * 4 + 512;
    wchar_t *cmd = (wchar_t *)malloc(cap * sizeof(wchar_t));
    if (!cmd) { free(script); return; }
    int hdr = _snwprintf(cmd, cap, L"\"%s\" -NoProfile -NonInteractive -WindowStyle Hidden -EncodedCommand ", ps_exe);
    size_t pos = (hdr > 0) ? (size_t)hdr : 0;
    for (size_t i = 0; i < blen; i += 3) {
        uint32_t v = ((uint32_t)bytes[i]) << 16;
        if (i + 1 < blen) v |= ((uint32_t)bytes[i + 1]) << 8;
        if (i + 2 < blen) v |= (uint32_t)bytes[i + 2];
        cmd[pos++] = B64[(v >> 18) & 63];
        cmd[pos++] = B64[(v >> 12) & 63];
        cmd[pos++] = (i + 1 < blen) ? B64[(v >> 6) & 63] : L'=';
        cmd[pos++] = (i + 2 < blen) ? B64[v & 63] : L'=';
    }
    cmd[pos] = L'\0';
    free(script);

    STARTUPINFOW si;
    PROCESS_INFORMATION pi;
    memset(&si, 0, sizeof(si));
    memset(&pi, 0, sizeof(pi));
    si.cb = sizeof(si);
    if (CreateProcessW(ps_exe, cmd, NULL, NULL, FALSE, CREATE_NO_WINDOW | DETACHED_PROCESS, NULL, NULL, &si, &pi)) {
        CloseHandle(pi.hThread);
        CloseHandle(pi.hProcess);
    }
    free(cmd);
}

// --- Exclusive temp directory creation & staged atomic commit with rollback ---------------------------------------------

static bool create_exclusive_subdir(const wchar_t *parent_dir, const wchar_t *prefix, wchar_t *out_long, size_t wcap) {
    for (int attempt = 0; attempt < 8; attempt++) {
        uint8_t rnd[6] = { 0 };
        if (BCryptGenRandom(NULL, rnd, sizeof(rnd), BCRYPT_USE_SYSTEM_PREFERRED_RNG) != 0) {
            ULONGLONG t = GetTickCount64() ^ ((ULONGLONG)GetCurrentProcessId() << 16) ^ (ULONGLONG)attempt;
            memcpy(rnd, &t, sizeof(rnd));
        }
        wchar_t name[96];
        _snwprintf(name, 96, L"%s-%lu-%02x%02x%02x%02x%02x%02x",
                   prefix, (unsigned long)GetCurrentProcessId(),
                   rnd[0], rnd[1], rnd[2], rnd[3], rnd[4], rnd[5]);
        name[95] = L'\0';
        if (!join_long_path(parent_dir, name, out_long, wcap)) return false;
        if (CreateDirectoryW(out_long, NULL)) return true;
        if (GetLastError() != ERROR_ALREADY_EXISTS) return false;
    }
    return false;
}

typedef struct CommittedItem {
    wchar_t *dst_long;
    wchar_t *bak_long;
    bool     had_prev;
} CommittedItem;

static void rollback_committed(CommittedItem *items, size_t count) {
    for (size_t i = count; i-- > 0;) {
        if (items[i].had_prev && items[i].bak_long) {
            MoveFileExW(items[i].bak_long, items[i].dst_long, MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH);
        } else if (items[i].dst_long) {
            DeleteFileW(items[i].dst_long);
        }
    }
}

static void free_committed(CommittedItem *items, size_t count) {
    if (!items) return;
    for (size_t i = 0; i < count; i++) {
        free(items[i].dst_long);
        free(items[i].bak_long);
    }
    free(items);
}

static bool commit_one_file(
    const wchar_t *stage_long,
    const wchar_t *install_long,
    const wchar_t *backup_long,
    const char *rel_utf8,
    CommittedItem *rec)
{
    memset(rec, 0, sizeof(*rec));
    wchar_t wrel[2048];
    int wn = MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, rel_utf8, -1, wrel, 2048);
    if (wn <= 0) return false;
    for (int i = 0; wrel[i]; i++) if (wrel[i] == L'/') wrel[i] = L'\\';

    if (HelmWinZipHasReparseInTree(install_long, wrel)) return false;

    wchar_t *src = (wchar_t *)malloc(INST_PATH_CAP * sizeof(wchar_t));
    wchar_t *dst = (wchar_t *)malloc(INST_PATH_CAP * sizeof(wchar_t));
    wchar_t *bak = (wchar_t *)malloc(INST_PATH_CAP * sizeof(wchar_t));
    if (!src || !dst || !bak) { free(src); free(dst); free(bak); return false; }

    bool paths_ok = join_long_path(stage_long, wrel, src, INST_PATH_CAP) &&
                    join_long_path(install_long, wrel, dst, INST_PATH_CAP) &&
                    join_long_path(backup_long, wrel, bak, INST_PATH_CAP);
    if (!paths_ok) { free(src); free(dst); free(bak); return false; }

    // Ensure parent directories exist in install_dir and backup_dir.
    wchar_t *parent = (wchar_t *)malloc(INST_PATH_CAP * sizeof(wchar_t));
    if (!parent) { free(src); free(dst); free(bak); return false; }
    wcsncpy(parent, dst, INST_PATH_CAP - 1); parent[INST_PATH_CAP - 1] = L'\0';
    wchar_t *sep = wcsrchr(parent, L'\\');
    if (sep && sep > parent) { *sep = L'\0'; if (!mkdir_p_long(parent)) { free(parent); free(src); free(dst); free(bak); return false; } }

    DWORD dst_attr = GetFileAttributesW(dst);
    bool exists = (dst_attr != INVALID_FILE_ATTRIBUTES);
    if (exists) {
        if ((dst_attr & FILE_ATTRIBUTE_REPARSE_POINT) || (dst_attr & FILE_ATTRIBUTE_DIRECTORY)) {
            free(parent); free(src); free(dst); free(bak);
            return false;
        }
        wcsncpy(parent, bak, INST_PATH_CAP - 1); parent[INST_PATH_CAP - 1] = L'\0';
        sep = wcsrchr(parent, L'\\');
        if (sep && sep > parent) { *sep = L'\0'; mkdir_p_long(parent); }
        if (!MoveFileExW(dst, bak, MOVEFILE_REPLACE_EXISTING)) {
            // Fallback for locked file: rename to .old beside dst.
            _snwprintf(bak, INST_PATH_CAP, L"%s.%lu.old", dst, (unsigned long)GetCurrentProcessId());
            bak[INST_PATH_CAP - 1] = L'\0';
            if (!MoveFileExW(dst, bak, MOVEFILE_REPLACE_EXISTING)) {
                free(parent); free(src); free(dst); free(bak);
                return false;
            }
        }
    }
    free(parent);

    if (!MoveFileExW(src, dst, MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH)) {
        if (exists) MoveFileExW(bak, dst, MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH);
        free(src); free(dst); free(bak);
        return false;
    }

    free(src);
    rec->dst_long = dst;
    rec->bak_long = exists ? bak : NULL;
    rec->had_prev = exists;
    if (!exists) free(bak);
    return true;
}

static bool file_has_mz_header(const wchar_t *long_path) {
    if (is_reparse_long(long_path)) return false;
    HANDLE fh = CreateFileW(long_path, GENERIC_READ, FILE_SHARE_READ, NULL, OPEN_EXISTING, 0, NULL);
    if (fh == INVALID_HANDLE_VALUE) return false;
    LARGE_INTEGER sz;
    uint8_t mz[2] = { 0, 0 };
    DWORD got = 0;
    bool ok = GetFileSizeEx(fh, &sz) && sz.QuadPart >= 512 &&
              ReadFile(fh, mz, 2, &got, NULL) && got == 2 &&
              mz[0] == 'M' && mz[1] == 'Z';
    CloseHandle(fh);
    return ok;
}

// --- Core Install & Uninstall logic -------------------------------------------------------------------------------------

static void on_zip_progress(int done, int total, void *ctx) {
    (void)ctx;
    if (!g_hwnd || total <= 0) return;
    int pct = 15 + (done * 65) / total;
    if (pct > 80) pct = 80;
    PostMessageW(g_hwnd, WM_INST_PROGRESS, (WPARAM)pct, 0);
}

static void on_zip_entry(const char *rel_utf8, void *ctx) {
    StrList *sl = (StrList *)ctx;
    sl_add_unique(sl, rel_utf8);
}

static bool is_deferred_commit(const char *rel) {
    return _stricmp(rel, "helm.exe") == 0 ||
           _stricmp(rel, "resources/VERSION") == 0 ||
           _stricmp(rel, "resources/INSTALL_MANIFEST.txt") == 0;
}

static bool run_install(char *err, size_t err_cap) {
    if (!g_opts.has_payload || g_opts.zip_size < 22) {
        snprintf(err, err_cap, "Installer payload is missing or corrupted.");
        return false;
    }
    if (!is_valid_install_dir(g_opts.install_dir)) {
        snprintf(err, err_cap, "Invalid installation directory.");
        return false;
    }

    bool com_inited = SUCCEEDED(CoInitializeEx(NULL, COINIT_APARTMENTTHREADED));
    if (g_hwnd) PostMessageW(g_hwnd, WM_INST_PROGRESS, 5, 0);

    wchar_t *install_long = (wchar_t *)malloc(INST_PATH_CAP * sizeof(wchar_t));
    wchar_t *stage_long = (wchar_t *)malloc(INST_PATH_CAP * sizeof(wchar_t));
    wchar_t *backup_long = (wchar_t *)malloc(INST_PATH_CAP * sizeof(wchar_t));
    if (!install_long || !stage_long || !backup_long) {
        free(install_long); free(stage_long); free(backup_long);
        snprintf(err, err_cap, "Out of memory.");
        if (com_inited) CoUninitialize();
        return false;
    }

    bool ok = false;
    StrList manifest = { NULL, 0, 0 };
    CommittedItem *committed = NULL;
    size_t committed_n = 0;
    bool stage_created = false;
    bool backup_created = false;

    if (!HelmWinZipToLongPath(g_opts.install_dir, install_long, INST_PATH_CAP)) {
        snprintf(err, err_cap, "Invalid installation path.");
        goto done;
    }
    if (is_reparse_long(install_long)) {
        snprintf(err, err_cap, "Refusing to install into a symlink or junction.");
        goto done;
    }
    if (!mkdir_p_long(install_long)) {
        snprintf(err, err_cap, "Could not create installation directory.");
        goto done;
    }
    if (!create_exclusive_subdir(install_long, L".helm-stage", stage_long, INST_PATH_CAP)) {
        snprintf(err, err_cap, "Could not create exclusive staging directory.");
        goto done;
    }
    stage_created = true;
    if (g_hwnd) PostMessageW(g_hwnd, WM_INST_PROGRESS, 15, 0);

    // 1. Extract the ENTIRE archive into stage_dir FIRST (zero live files touched on error/disk-full/kill).
    if (!HelmWinZipExtractVerified(g_opts.self_exe, g_opts.zip_offset, g_opts.zip_size,
                                   NULL, stage_long, false, on_zip_progress, NULL,
                                   on_zip_entry, &manifest, err, err_cap)) {
        goto done;
    }

    // Verify staged helm.exe is a real PE executable.
    {
        wchar_t *staged_exe = (wchar_t *)malloc(INST_PATH_CAP * sizeof(wchar_t));
        bool valid_exe = staged_exe && join_long_path(stage_long, L"helm.exe", staged_exe, INST_PATH_CAP) &&
                         file_has_mz_header(staged_exe);
        free(staged_exe);
        if (!valid_exe) {
            snprintf(err, err_cap, "Archive does not contain a valid helm.exe.");
            goto done;
        }
    }

    // Ensure Uninstall Helm.exe exists in stage by stripping payload from self if not already in ZIP.
    {
        wchar_t *st_uninst = (wchar_t *)malloc(INST_PATH_CAP * sizeof(wchar_t));
        if (st_uninst && join_long_path(stage_long, L"Uninstall Helm.exe", st_uninst, INST_PATH_CAP)) {
            if (GetFileAttributesW(st_uninst) == INVALID_FILE_ATTRIBUTES && g_opts.zip_offset > 0) {
                wchar_t *self_long = (wchar_t *)malloc(INST_PATH_CAP * sizeof(wchar_t));
                HANDLE in_h = (self_long && HelmWinZipToLongPath(g_opts.self_exe, self_long, INST_PATH_CAP))
                                  ? CreateFileW(self_long, GENERIC_READ, FILE_SHARE_READ | FILE_SHARE_WRITE, NULL, OPEN_EXISTING, 0, NULL)
                                  : INVALID_HANDLE_VALUE;
                free(self_long);
                HANDLE out_h = CreateFileW(st_uninst, GENERIC_WRITE, 0, NULL, CREATE_ALWAYS, FILE_ATTRIBUTE_NORMAL, NULL);
                bool copy_ok = (in_h != INVALID_HANDLE_VALUE && out_h != INVALID_HANDLE_VALUE);
                if (copy_ok) {
                    uint64_t rem = g_opts.zip_offset;
                    uint8_t buf[65536];
                    while (rem > 0) {
                        DWORD chunk = rem > sizeof(buf) ? (DWORD)sizeof(buf) : (DWORD)rem;
                        DWORD got = 0, wr = 0;
                        if (!ReadFile(in_h, buf, chunk, &got, NULL) || got == 0 ||
                            !WriteFile(out_h, buf, got, &wr, NULL) || wr != got) {
                            copy_ok = false;
                            break;
                        }
                        rem -= got;
                    }
                    if (copy_ok) copy_ok = FlushFileBuffers(out_h) ? true : false;
                }
                if (in_h != INVALID_HANDLE_VALUE) CloseHandle(in_h);
                if (out_h != INVALID_HANDLE_VALUE) CloseHandle(out_h);
                if (!copy_ok) {
                    free(st_uninst);
                    snprintf(err, err_cap, "Could not stage uninstaller.");
                    goto done;
                }
            }
            sl_add_unique(&manifest, "Uninstall Helm.exe");
        }
        free(st_uninst);
    }

    if (!write_cli_shim_in(stage_long)) {
        snprintf(err, err_cap, "Could not write CLI shim.");
        goto done;
    }
    sl_add_unique(&manifest, "bin/helm.cmd");
    sl_add_unique(&manifest, "resources/INSTALL_MANIFEST.txt");

    // Write INSTALL_MANIFEST.txt into stage_dir/resources/
    {
        wchar_t *res_dir = (wchar_t *)malloc(INST_PATH_CAP * sizeof(wchar_t));
        wchar_t *man_path = (wchar_t *)malloc(INST_PATH_CAP * sizeof(wchar_t));
        size_t mcap = manifest.count * 64 + 256;
        char *mbuf = (char *)malloc(mcap);
        size_t mlen = 0;
        bool mok = (res_dir && man_path && mbuf &&
                    join_long_path(stage_long, L"resources", res_dir, INST_PATH_CAP) &&
                    mkdir_p_long(res_dir) &&
                    join_long_path(stage_long, L"resources\\INSTALL_MANIFEST.txt", man_path, INST_PATH_CAP));
        if (mok) {
            for (size_t i = 0; i < manifest.count; i++) {
                size_t l = strlen(manifest.items[i]);
                if (mlen + l + 2 > mcap) {
                    mcap = (mlen + l + 2) * 2;
                    char *nb = (char *)realloc(mbuf, mcap);
                    if (!nb) { mok = false; break; }
                    mbuf = nb;
                }
                memcpy(mbuf + mlen, manifest.items[i], l);
                mlen += l;
                mbuf[mlen++] = '\n';
            }
            if (mok) mok = write_bytes_file_long(man_path, (const uint8_t *)mbuf, mlen);
        }
        free(res_dir); free(man_path); free(mbuf);
        if (!mok) {
            snprintf(err, err_cap, "Could not write install manifest.");
            goto done;
        }
    }

    // 2. Now that staging is 100% verified on disk, stop any running Helm in install_dir and commit atomically with rollback.
    if (g_hwnd) PostMessageW(g_hwnd, WM_INST_PROGRESS, 85, 0);
    stop_running_in_dir(g_opts.install_dir);

    if (!create_exclusive_subdir(install_long, L".helm-backup", backup_long, INST_PATH_CAP)) {
        snprintf(err, err_cap, "Could not create backup directory.");
        goto done;
    }
    backup_created = true;

    committed = (CommittedItem *)calloc(manifest.count + 1, sizeof(CommittedItem));
    if (!committed) {
        snprintf(err, err_cap, "Out of memory.");
        goto done;
    }

    // Pass 1: commit non-core files first; Pass 2: commit helm.exe, resources/VERSION, and INSTALL_MANIFEST.txt last.
    for (int pass = 0; pass < 2; pass++) {
        for (size_t i = 0; i < manifest.count; i++) {
            bool def = is_deferred_commit(manifest.items[i]);
            if ((pass == 0 && def) || (pass == 1 && !def)) continue;
            if (!commit_one_file(stage_long, install_long, backup_long, manifest.items[i], &committed[committed_n])) {
                rollback_committed(committed, committed_n);
                snprintf(err, err_cap, "Could not replace installed files (rolled back).");
                goto done;
            }
            committed_n++;
        }
    }

    // 3. Register CLI PATH, helm:// protocol, Windows Uninstall entry, and Start Menu shortcut.
    wchar_t dst_exe[4096], uninst_exe[4096], version[128];
    _snwprintf(dst_exe, 4096, L"%s\\helm.exe", g_opts.install_dir);
    _snwprintf(uninst_exe, 4096, L"%s\\Uninstall Helm.exe", g_opts.install_dir);
    dst_exe[4095] = uninst_exe[4095] = L'\0';
    read_version_file(g_opts.install_dir, version, 128);

    if (!g_opts.no_path) {
        wchar_t bin_dir[4096];
        _snwprintf(bin_dir, 4096, L"%s\\bin", g_opts.install_dir);
        bin_dir[4095] = L'\0';
        update_user_path(bin_dir, true);
    }

    if (g_opts.protocol_key[0]) {
        wchar_t icon_key[600], cmd_key[600], icon_val[4200], cmd_val[4200];
        _snwprintf(icon_key, 600, L"%s\\DefaultIcon", g_opts.protocol_key);
        _snwprintf(cmd_key, 600, L"%s\\shell\\open\\command", g_opts.protocol_key);
        _snwprintf(icon_val, 4200, L"\"%s\",0", dst_exe);
        _snwprintf(cmd_val, 4200, L"\"%s\" -- \"%%1\"", dst_exe);
        icon_key[599] = cmd_key[599] = icon_val[4199] = cmd_val[4199] = L'\0';
        reg_set_sz(HKEY_CURRENT_USER, g_opts.protocol_key, NULL, L"URL:Helm Protocol");
        reg_set_sz(HKEY_CURRENT_USER, g_opts.protocol_key, L"URL Protocol", L"");
        reg_set_sz(HKEY_CURRENT_USER, icon_key, NULL, icon_val);
        reg_set_sz(HKEY_CURRENT_USER, cmd_key, NULL, cmd_val);
    }

    if (g_opts.uninstall_key[0]) {
        wchar_t icon_val[4200], un_cmd[4300], qun_cmd[4300];
        _snwprintf(icon_val, 4200, L"\"%s\",0", dst_exe);
        _snwprintf(un_cmd, 4300, L"\"%s\" /UNINSTALL", uninst_exe);
        _snwprintf(qun_cmd, 4300, L"\"%s\" /UNINSTALL /S", uninst_exe);
        icon_val[4199] = un_cmd[4299] = qun_cmd[4299] = L'\0';
        DWORD kb = (DWORD)(dir_size_bytes_safe(install_long, 0) / 1024ULL);
        if (kb == 0) kb = 1;

        reg_set_sz(HKEY_CURRENT_USER, g_opts.uninstall_key, L"DisplayName", L"Helm");
        reg_set_sz(HKEY_CURRENT_USER, g_opts.uninstall_key, L"DisplayVersion", version);
        reg_set_sz(HKEY_CURRENT_USER, g_opts.uninstall_key, L"Publisher", L"Helm");
        reg_set_sz(HKEY_CURRENT_USER, g_opts.uninstall_key, L"DisplayIcon", icon_val);
        reg_set_sz(HKEY_CURRENT_USER, g_opts.uninstall_key, L"InstallLocation", g_opts.install_dir);
        reg_set_sz(HKEY_CURRENT_USER, g_opts.uninstall_key, L"UninstallString", un_cmd);
        reg_set_sz(HKEY_CURRENT_USER, g_opts.uninstall_key, L"QuietUninstallString", qun_cmd);
        reg_set_dword(HKEY_CURRENT_USER, g_opts.uninstall_key, L"NoModify", 1);
        reg_set_dword(HKEY_CURRENT_USER, g_opts.uninstall_key, L"NoRepair", 1);
        reg_set_dword(HKEY_CURRENT_USER, g_opts.uninstall_key, L"EstimatedSize", kb);
    }

    if (!g_opts.no_shortcuts && g_opts.start_menu_dir[0]) {
        wchar_t lnk[4200];
        _snwprintf(lnk, 4200, L"%s\\Helm.lnk", g_opts.start_menu_dir);
        lnk[4199] = L'\0';
        create_shortcut(lnk, dst_exe, g_opts.install_dir, L"Helm Desktop");
    }

    if (g_hwnd) PostMessageW(g_hwnd, WM_INST_PROGRESS, 100, 0);

    if (!g_opts.no_launch) {
        STARTUPINFOW si;
        PROCESS_INFORMATION pi;
        memset(&si, 0, sizeof(si));
        memset(&pi, 0, sizeof(pi));
        si.cb = sizeof(si);
        wchar_t cmd[4200];
        _snwprintf(cmd, 4200, L"\"%s\"", dst_exe);
        cmd[4199] = L'\0';
        if (CreateProcessW(dst_exe, cmd, NULL, NULL, FALSE, DETACHED_PROCESS, NULL, g_opts.install_dir, &si, &pi)) {
            CloseHandle(pi.hThread);
            CloseHandle(pi.hProcess);
        }
    }
    ok = true;

done:
    free_committed(committed, committed_n);
    if (stage_created) remove_owned_tree_no_reparse(stage_long, 0);
    if (backup_created) remove_owned_tree_no_reparse(backup_long, 0);
    sl_free(&manifest);
    free(install_long);
    free(stage_long);
    free(backup_long);
    if (com_inited) CoUninitialize();
    return ok;
}

// Deletes a single relative file inside install_long ONLY if it is safe, not a reparse point,
// has no reparse point in its parent chain, and is not `skip_long`.
static void delete_manifest_file(const wchar_t *install_long, const char *rel_utf8, const wchar_t *skip_long) {
    if (!rel_utf8 || !HelmWinZipIsSafeRelPath(rel_utf8, strlen(rel_utf8))) return;
    wchar_t wrel[2048];
    if (MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, rel_utf8, -1, wrel, 2048) <= 0) return;
    for (int i = 0; wrel[i]; i++) if (wrel[i] == L'/') wrel[i] = L'\\';

    if (HelmWinZipHasReparseInTree(install_long, wrel)) return;

    wchar_t *full = (wchar_t *)malloc(INST_PATH_CAP * sizeof(wchar_t));
    if (!full) return;
    if (join_long_path(install_long, wrel, full, INST_PATH_CAP)) {
        if (!skip_long || _wcsicmp(full, skip_long) != 0) {
            DWORD attr = GetFileAttributesW(full);
            if (attr != INVALID_FILE_ATTRIBUTES && !(attr & FILE_ATTRIBUTE_REPARSE_POINT) && !(attr & FILE_ATTRIBUTE_DIRECTORY)) {
                SetFileAttributesW(full, FILE_ATTRIBUTE_NORMAL);
                DeleteFileW(full);
            }
        }
        // Also remove any sibling `.old` leftover from rename-while-running.
        size_t fl = wcslen(full);
        if (fl + 6 < INST_PATH_CAP) {
            wcscat(full, L".old");
            DWORD oattr = GetFileAttributesW(full);
            if (oattr != INVALID_FILE_ATTRIBUTES && !(oattr & FILE_ATTRIBUTE_REPARSE_POINT) && !(oattr & FILE_ATTRIBUTE_DIRECTORY)) {
                SetFileAttributesW(full, FILE_ATTRIBUTE_NORMAL);
                DeleteFileW(full);
            }
        }
    }
    free(full);
}

static void prune_empty_helm_parents(const wchar_t *install_long, const char *rel_utf8) {
    if (!rel_utf8 || !HelmWinZipIsSafeRelPath(rel_utf8, strlen(rel_utf8))) return;
    wchar_t wrel[2048];
    if (MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, rel_utf8, -1, wrel, 2048) <= 0) return;
    for (int i = 0; wrel[i]; i++) if (wrel[i] == L'/') wrel[i] = L'\\';

    wchar_t *full = (wchar_t *)malloc(INST_PATH_CAP * sizeof(wchar_t));
    if (!full) return;
    for (;;) {
        wchar_t *sep = wcsrchr(wrel, L'\\');
        if (!sep) break;
        *sep = L'\0';
        if (!wrel[0]) break;
        if (HelmWinZipHasReparseInTree(install_long, wrel)) break;
        if (!join_long_path(install_long, wrel, full, INST_PATH_CAP)) break;
        // RemoveDirectoryW ONLY deletes an empty directory and never deletes foreign files or junction targets.
        if (!RemoveDirectoryW(full)) break;
    }
    free(full);
}

static bool load_manifest(const wchar_t *install_long, StrList *out) {
    wchar_t *mp = (wchar_t *)malloc(INST_PATH_CAP * sizeof(wchar_t));
    if (!mp) return false;
    bool path_ok = join_long_path(install_long, L"resources\\INSTALL_MANIFEST.txt", mp, INST_PATH_CAP);
    if (!path_ok || HelmWinZipHasReparseInTree(install_long, L"resources\\INSTALL_MANIFEST.txt")) {
        free(mp);
        return false;
    }
    HANDLE fh = CreateFileW(mp, GENERIC_READ, FILE_SHARE_READ, NULL, OPEN_EXISTING, FILE_FLAG_OPEN_REPARSE_POINT, NULL);
    free(mp);
    if (fh == INVALID_HANDLE_VALUE) return false;
    LARGE_INTEGER sz;
    if (!GetFileSizeEx(fh, &sz) || sz.QuadPart <= 0 || sz.QuadPart > 4 * 1024 * 1024) {
        CloseHandle(fh);
        return false;
    }
    char *buf = (char *)malloc((size_t)sz.QuadPart + 1);
    if (!buf) { CloseHandle(fh); return false; }
    DWORD got = 0;
    BOOL rok = ReadFile(fh, buf, (DWORD)sz.QuadPart, &got, NULL);
    CloseHandle(fh);
    if (!rok || got == 0) { free(buf); return false; }
    buf[got] = '\0';

    char *p = buf;
    while (*p) {
        char *nl = strchr(p, '\n');
        size_t len = nl ? (size_t)(nl - p) : strlen(p);
        while (len > 0 && (p[len - 1] == '\r' || p[len - 1] == ' ')) len--;
        if (len > 0 && len < 2048) {
            char line[2048];
            memcpy(line, p, len);
            line[len] = '\0';
            if (HelmWinZipIsSafeRelPath(line, len)) sl_add_unique(out, line);
        }
        if (!nl) break;
        p = nl + 1;
    }
    free(buf);
    return out->count > 0;
}

static bool run_uninstall(void) {
    if (!is_valid_install_dir(g_opts.install_dir)) return false;

    wchar_t *install_long = (wchar_t *)malloc(INST_PATH_CAP * sizeof(wchar_t));
    wchar_t *self_long = (wchar_t *)malloc(INST_PATH_CAP * sizeof(wchar_t));
    if (!install_long || !self_long) { free(install_long); free(self_long); return false; }
    if (!HelmWinZipToLongPath(g_opts.install_dir, install_long, INST_PATH_CAP) ||
        !HelmWinZipToLongPath(g_opts.self_exe, self_long, INST_PATH_CAP)) {
        free(install_long); free(self_long);
        return false;
    }
    if (is_reparse_long(install_long)) {
        free(install_long); free(self_long);
        return false;
    }

    stop_running_in_dir(g_opts.install_dir);

    if (!g_opts.no_path) {
        wchar_t bin_dir[4096];
        _snwprintf(bin_dir, 4096, L"%s\\bin", g_opts.install_dir);
        bin_dir[4095] = L'\0';
        update_user_path(bin_dir, false);
    }
    if (g_opts.protocol_key[0]) reg_del_tree(HKEY_CURRENT_USER, g_opts.protocol_key);
    if (g_opts.uninstall_key[0]) reg_del_tree(HKEY_CURRENT_USER, g_opts.uninstall_key);

    HKEY run_k = NULL;
    if (RegOpenKeyExW(HKEY_CURRENT_USER, L"Software\\Microsoft\\Windows\\CurrentVersion\\Run", 0, KEY_SET_VALUE, &run_k) == ERROR_SUCCESS) {
        RegDeleteValueW(run_k, L"Helm");
        RegCloseKey(run_k);
    }

    if (!g_opts.no_shortcuts && g_opts.start_menu_dir[0]) {
        wchar_t lnk[4200];
        _snwprintf(lnk, 4200, L"%s\\Helm.lnk", g_opts.start_menu_dir);
        lnk[4199] = L'\0';
        DeleteFileW(lnk);
    }

    // Delete ONLY files that Helm itself installed (manifest-scoped; fallback to fixed Helm allowlist).
    // NEVER touches foreign user files, NEVER follows junctions/symlinks, NEVER touches %USERPROFILE%\.helm.
    StrList manifest = { NULL, 0, 0 };
    if (load_manifest(install_long, &manifest)) {
        for (size_t i = 0; i < manifest.count; i++) {
            delete_manifest_file(install_long, manifest.items[i], self_long);
        }
        delete_manifest_file(install_long, "resources/INSTALL_MANIFEST.txt", self_long);
        for (size_t i = 0; i < manifest.count; i++) {
            prune_empty_helm_parents(install_long, manifest.items[i]);
        }
        sl_free(&manifest);
    } else {
        static const char *FALLBACK_FILES[] = {
            "helm.exe",
            "install-windows.ps1",
            "uninstall-windows.ps1",
            "bin/helm.cmd",
            "resources/VERSION",
            "resources/BUNDLE_ID",
            "resources/INSTALL_KIND",
            "resources/SENTRY_DSN",
            "resources/BACKEND_SENTRY_DSN",
            "resources/INSTALL_MANIFEST.txt",
            "resources/bin/helmd.exe",
            "resources/ardia-plugin/plugin.json",
            "resources/ardia-plugin/NOTICE",
        };
        for (size_t i = 0; i < sizeof(FALLBACK_FILES) / sizeof(FALLBACK_FILES[0]); i++) {
            delete_manifest_file(install_long, FALLBACK_FILES[i], self_long);
        }
        static const wchar_t *KNOWN_SUBTREES[] = { L"resources\\web", L"resources\\ardia-plugin" };
        for (size_t i = 0; i < sizeof(KNOWN_SUBTREES) / sizeof(KNOWN_SUBTREES[0]); i++) {
            if (!HelmWinZipHasReparseInTree(install_long, KNOWN_SUBTREES[i])) {
                wchar_t *sub = (wchar_t *)malloc(INST_PATH_CAP * sizeof(wchar_t));
                if (sub && join_long_path(install_long, KNOWN_SUBTREES[i], sub, INST_PATH_CAP)) {
                    remove_owned_tree_no_reparse(sub, 0);
                }
                free(sub);
            }
        }
        static const wchar_t *EMPTY_DIRS[] = { L"resources\\bin", L"resources", L"bin" };
        for (size_t i = 0; i < sizeof(EMPTY_DIRS) / sizeof(EMPTY_DIRS[0]); i++) {
            if (!HelmWinZipHasReparseInTree(install_long, EMPTY_DIRS[i])) {
                wchar_t *sub = (wchar_t *)malloc(INST_PATH_CAP * sizeof(wchar_t));
                if (sub && join_long_path(install_long, EMPTY_DIRS[i], sub, INST_PATH_CAP)) {
                    RemoveDirectoryW(sub);
                }
                free(sub);
            }
        }
    }

    // Attempt non-recursive RemoveDirectoryW; if Uninstall Helm.exe is running inside install_dir,
    // schedule cleanup of ONLY Uninstall Helm.exe + non-recursive rmdir of install_dir.
    if (!RemoveDirectoryW(install_long)) {
        if (path_starts_with_ci(g_opts.self_exe, g_opts.install_dir)) {
            schedule_self_cleanup(g_opts.self_exe, g_opts.install_dir);
        }
    }

    free(install_long);
    free(self_long);
    return true;
}

// --- Windows 11 GUI progress window -------------------------------------------------------------------------------------

static DWORD WINAPI worker_thread(LPVOID arg) {
    (void)arg;
    char err[256] = "";
    bool ok = g_opts.uninstall ? run_uninstall() : run_install(err, sizeof(err));
    g_exit_code = ok ? 0 : 1;
    InterlockedExchange(&g_worker_done, 1);
    if (g_hwnd) {
        wchar_t *werr = NULL;
        if (!ok && err[0]) {
            werr = (wchar_t *)calloc(256, sizeof(wchar_t));
            if (werr) MultiByteToWideChar(CP_UTF8, 0, err, -1, werr, 255);
        }
        if (!PostMessageW(g_hwnd, WM_INST_DONE, ok ? 1 : 0, (LPARAM)werr) && werr) {
            free(werr);
        }
    }
    return 0;
}

static LRESULT CALLBACK inst_wndproc(HWND hwnd, UINT msg, WPARAM wParam, LPARAM lParam) {
    switch (msg) {
        case WM_CTLCOLORSTATIC: {
            HDC hdc = (HDC)wParam;
            SetTextColor(hdc, g_dark ? RGB(243, 243, 243) : RGB(27, 27, 27));
            SetBkMode(hdc, TRANSPARENT);
            return (LRESULT)g_bg_brush;
        }
        case WM_INST_PROGRESS: {
            int pct = (int)wParam;
            if (g_prog) SendMessageW(g_prog, PBM_SETPOS, (WPARAM)pct, 0);
            if (g_status) {
                wchar_t txt[128];
                _snwprintf(txt, 128, L"Installing Helm... %d%%", pct);
                txt[127] = L'\0';
                SetWindowTextW(g_status, txt);
            }
            return 0;
        }
        case WM_INST_DONE: {
            bool ok = (wParam != 0);
            wchar_t *werr = (wchar_t *)lParam;
            if (ok) {
                if (g_status) SetWindowTextW(g_status, g_opts.uninstall ? L"Helm has been uninstalled." : L"Helm is installed.");
                DestroyWindow(hwnd);
            } else {
                wchar_t txt[384];
                _snwprintf(txt, 384, L"Installation failed: %s", (werr && werr[0]) ? werr : L"Unknown error.");
                txt[383] = L'\0';
                if (g_status) SetWindowTextW(g_status, txt);
                if (g_btn) ShowWindow(g_btn, SW_SHOW);
            }
            if (werr) free(werr);
            return 0;
        }
        case WM_CLOSE:
            if (!InterlockedCompareExchange(&g_worker_done, 0, 0)) return 0;
            DestroyWindow(hwnd);
            return 0;
        case WM_COMMAND:
            if (HIWORD(wParam) == BN_CLICKED && LOWORD(wParam) == 101 && InterlockedCompareExchange(&g_worker_done, 0, 0)) {
                DestroyWindow(hwnd);
            }
            return 0;
        case WM_DESTROY:
            g_hwnd = NULL;
            PostQuitMessage(g_exit_code);
            return 0;
        default:
            return DefWindowProcW(hwnd, msg, wParam, lParam);
    }
}

static bool is_uninstaller_filename(const wchar_t *exe_path) {
    const wchar_t *base = wcsrchr(exe_path, L'\\');
    base = base ? base + 1 : exe_path;
    return _wcsicmp(base, L"Uninstall Helm.exe") == 0 ||
           _wcsicmp(base, L"helm-uninstall.exe") == 0;
}

static void parse_args(void) {
    memset(&g_opts, 0, sizeof(g_opts));
    GetModuleFileNameW(NULL, g_opts.self_exe, 4096);

    wchar_t local_app[4096] = L"", roaming_app[4096] = L"";
    GetEnvironmentVariableW(L"LOCALAPPDATA", local_app, 4096);
    GetEnvironmentVariableW(L"APPDATA", roaming_app, 4096);
    if (local_app[0]) _snwprintf(g_opts.install_dir, 4096, L"%s\\Programs\\Helm", local_app);
    if (roaming_app[0]) _snwprintf(g_opts.start_menu_dir, 4096, L"%s\\Microsoft\\Windows\\Start Menu\\Programs", roaming_app);
    wcsncpy(g_opts.protocol_key, L"Software\\Classes\\helm", 511);
    wcsncpy(g_opts.uninstall_key, L"Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\Helm", 511);

    g_opts.has_payload = HelmWinZipFindFooter(g_opts.self_exe, &g_opts.zip_offset, &g_opts.zip_size);
    // Only default to uninstall mode when invoked as Uninstall Helm.exe without an installer payload.
    // A truncated/corrupted Helm_<ver>_x64.exe must NEVER silently switch to uninstall mode!
    if (!g_opts.has_payload && is_uninstaller_filename(g_opts.self_exe)) {
        g_opts.uninstall = true;
        wcsncpy(g_opts.install_dir, g_opts.self_exe, 4095);
        wchar_t *sep = wcsrchr(g_opts.install_dir, L'\\');
        if (sep) *sep = L'\0';
    }

    int argc = 0;
    LPWSTR *argv = CommandLineToArgvW(GetCommandLineW(), &argc);
    if (!argv) return;
    for (int i = 1; i < argc; i++) {
        const wchar_t *a = argv[i];
        if (_wcsicmp(a, L"/S") == 0 || _wcsicmp(a, L"--silent") == 0) g_opts.silent = true;
        else if (_wcsicmp(a, L"/UNINSTALL") == 0 || _wcsicmp(a, L"--uninstall") == 0) g_opts.uninstall = true;
        else if (_wcsicmp(a, L"/NO-LAUNCH") == 0 || _wcsicmp(a, L"--no-launch") == 0) g_opts.no_launch = true;
        else if (_wcsicmp(a, L"/NO-PATH") == 0 || _wcsicmp(a, L"--no-path") == 0) g_opts.no_path = true;
        else if (_wcsicmp(a, L"/NO-SHORTCUTS") == 0 || _wcsicmp(a, L"--no-shortcuts") == 0) g_opts.no_shortcuts = true;
        else if (_wcsnicmp(a, L"/D=", 3) == 0) { wcsncpy(g_opts.install_dir, a + 3, 4095); g_opts.install_dir[4095] = L'\0'; }
        else if (_wcsnicmp(a, L"/START-MENU=", 12) == 0) { wcsncpy(g_opts.start_menu_dir, a + 12, 4095); g_opts.start_menu_dir[4095] = L'\0'; }
        else if (_wcsnicmp(a, L"/PROTOCOL-KEY=", 14) == 0) { wcsncpy(g_opts.protocol_key, a + 14, 511); g_opts.protocol_key[511] = L'\0'; }
        else if (_wcsnicmp(a, L"/UNINSTALL-KEY=", 15) == 0) { wcsncpy(g_opts.uninstall_key, a + 15, 511); g_opts.uninstall_key[511] = L'\0'; }
    }
    LocalFree(argv);
}

int WINAPI wWinMain(_In_ HINSTANCE hInst, _In_opt_ HINSTANCE hPrev, _In_ LPWSTR lpCmdLine, _In_ int nCmdShow) {
    (void)hPrev; (void)lpCmdLine; (void)nCmdShow;

    harden_dll_search_order();

    HMODULE u32 = GetModuleHandleW(L"user32.dll");
    if (u32) {
        fn_SetProcessDpiAwarenessContext fn =
            (fn_SetProcessDpiAwarenessContext)(void *)GetProcAddress(u32, "SetProcessDpiAwarenessContext");
        if (fn) fn(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
    }

    parse_args();

    if (g_opts.silent) {
        char err[256] = "";
        bool ok = g_opts.uninstall ? run_uninstall() : run_install(err, sizeof(err));
        return ok ? 0 : 1;
    }

    if (g_opts.uninstall) {
        int ans = MessageBoxW(NULL,
                              L"Remove Helm from this computer?\n\nYour chats and settings in .helm will stay intact.",
                              L"Uninstall Helm",
                              MB_YESNO | MB_ICONQUESTION);
        if (ans != IDYES) return 0;
        bool ok = run_uninstall();
        MessageBoxW(NULL,
                    ok ? L"Helm has been uninstalled." : L"Could not uninstall Helm.",
                    L"Uninstall Helm",
                    MB_OK | (ok ? MB_ICONINFORMATION : MB_ICONERROR));
        return ok ? 0 : 1;
    }

    if (!g_opts.has_payload) {
        MessageBoxW(NULL,
                    L"This Helm installer package is incomplete or corrupted. Please download it again.",
                    L"Install Helm",
                    MB_OK | MB_ICONERROR);
        return 1;
    }

    INITCOMMONCONTROLSEX icc = { sizeof(icc), ICC_PROGRESS_CLASS };
    InitCommonControlsEx(&icc);

    g_dark = is_dark_mode();
    g_bg_brush = CreateSolidBrush(g_dark ? RGB(32, 32, 32) : RGB(243, 243, 243));

    WNDCLASSEXW wc;
    memset(&wc, 0, sizeof(wc));
    wc.cbSize = sizeof(wc);
    wc.lpfnWndProc = inst_wndproc;
    wc.hInstance = hInst;
    wc.hIcon = (HICON)LoadImageW(hInst, MAKEINTRESOURCEW(1), IMAGE_ICON, 32, 32, LR_DEFAULTCOLOR | LR_SHARED);
    wc.hCursor = LoadCursorW(NULL, IDC_ARROW);
    wc.hbrBackground = g_bg_brush;
    wc.lpszClassName = L"HelmInstallerWindow";
    RegisterClassExW(&wc);

    int dpi = 96;
    RECT work = { 0, 0, 1280, 720 };
    SystemParametersInfoW(SPI_GETWORKAREA, 0, &work, 0);
    int w = sx(420, dpi), h = sx(176, dpi);
    int x = work.left + ((work.right - work.left) - w) / 2;
    int y = work.top + ((work.bottom - work.top) - h) / 2;

    g_hwnd = CreateWindowExW(
        0, L"HelmInstallerWindow", L"Install Helm",
        WS_OVERLAPPED | WS_CAPTION | WS_SYSMENU,
        x, y, w, h, NULL, NULL, hInst, NULL);
    if (!g_hwnd) return 1;

    dpi = win_dpi(g_hwnd);
    w = sx(420, dpi); h = sx(176, dpi);
    x = work.left + ((work.right - work.left) - w) / 2;
    y = work.top + ((work.bottom - work.top) - h) / 2;
    SetWindowPos(g_hwnd, NULL, x, y, w, h, SWP_NOZORDER);
    style_win11(g_hwnd, g_dark);

    g_font_title = CreateFontW(-sx(18, dpi), 0, 0, 0, FW_SEMIBOLD, FALSE, FALSE, FALSE,
                               DEFAULT_CHARSET, OUT_DEFAULT_PRECIS, CLIP_DEFAULT_PRECIS,
                               CLEARTYPE_QUALITY, DEFAULT_PITCH | FF_SWISS, L"Segoe UI Variable Display");
    g_font_body = CreateFontW(-sx(13, dpi), 0, 0, 0, FW_NORMAL, FALSE, FALSE, FALSE,
                              DEFAULT_CHARSET, OUT_DEFAULT_PRECIS, CLIP_DEFAULT_PRECIS,
                              CLEARTYPE_QUALITY, DEFAULT_PITCH | FF_SWISS, L"Segoe UI");

    HWND title = CreateWindowExW(0, L"STATIC", L"Installing Helm",
                                 WS_CHILD | WS_VISIBLE | SS_LEFT,
                                 sx(24, dpi), sx(20, dpi), sx(360, dpi), sx(28, dpi), g_hwnd, NULL, hInst, NULL);
    g_status = CreateWindowExW(0, L"STATIC", L"Preparing files...",
                               WS_CHILD | WS_VISIBLE | SS_LEFT,
                               sx(24, dpi), sx(54, dpi), sx(360, dpi), sx(22, dpi), g_hwnd, NULL, hInst, NULL);
    g_prog = CreateWindowExW(0, PROGRESS_CLASSW, NULL,
                             WS_CHILD | WS_VISIBLE | PBS_SMOOTH,
                             sx(24, dpi), sx(86, dpi), sx(360, dpi), sx(12, dpi), g_hwnd, NULL, hInst, NULL);
    g_btn = CreateWindowExW(0, L"BUTTON", L"Close",
                            WS_CHILD | WS_TABSTOP | BS_PUSHBUTTON,
                            sx(300, dpi), sx(108, dpi), sx(84, dpi), sx(28, dpi), g_hwnd, (HMENU)(UINT_PTR)101, hInst, NULL);

    SendMessageW(title, WM_SETFONT, (WPARAM)g_font_title, TRUE);
    SendMessageW(g_status, WM_SETFONT, (WPARAM)g_font_body, TRUE);
    SendMessageW(g_btn, WM_SETFONT, (WPARAM)g_font_body, TRUE);
    SendMessageW(g_prog, PBM_SETRANGE, 0, MAKELPARAM(0, 100));

    ShowWindow(g_hwnd, SW_SHOW);
    UpdateWindow(g_hwnd);

    g_worker = CreateThread(NULL, 0, worker_thread, NULL, 0, NULL);
    if (!g_worker) {
        InterlockedExchange(&g_worker_done, 1);
        g_exit_code = 1;
        DestroyWindow(g_hwnd);
    }

    MSG msg;
    while (GetMessageW(&msg, NULL, 0, 0) > 0) {
        if (!g_hwnd || !IsDialogMessageW(g_hwnd, &msg)) {
            TranslateMessage(&msg);
            DispatchMessageW(&msg);
        }
    }

    if (g_worker) {
        WaitForSingleObject(g_worker, INFINITE);
        CloseHandle(g_worker);
        g_worker = NULL;
    }

    if (g_font_title) DeleteObject(g_font_title);
    if (g_font_body) DeleteObject(g_font_body);
    if (g_bg_brush) DeleteObject(g_bg_brush);
    return g_exit_code;
}

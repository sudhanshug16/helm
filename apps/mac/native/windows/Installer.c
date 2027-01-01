// Single-file per-user Windows installer (`Helm_<version>_x64.exe`) and uninstaller (`Uninstall Helm.exe`).
// - Per-user, zero administrator rights (asInvoker manifest), /SUBSYSTEM:WINDOWS (no console window).
// - Full UTF-16 Unicode path support (spaces, ü, हिं, etc.) with pure-C ZIP extraction (Zip.c).
// - Upgrades cleanly over a running Helm, registers in Windows Installed Apps (HKCU\...\Uninstall\Helm),
//   Start Menu shortcut (IShellLinkW), helm:// protocol (HKCU\Software\Classes\helm), and user PATH CLI shim.
// - Interactive Windows 11 Fluent progress UI on double-click, or silent with `/S`.
#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#ifndef NOMINMAX
#define NOMINMAX
#endif
#define COBJMACROS

#include <windows.h>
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

#ifndef DWMWA_USE_IMMERSIVE_DARK_MODE
#define DWMWA_USE_IMMERSIVE_DARK_MODE 20
#endif
#ifndef DWMWA_WINDOW_CORNER_PREFERENCE
#define DWMWA_WINDOW_CORNER_PREFERENCE 33
#endif
#ifndef DWMWCP_ROUND
#define DWMWCP_ROUND 2
#endif

#define WM_INST_PROGRESS (WM_APP + 1)
#define WM_INST_DONE     (WM_APP + 2)

typedef HRESULT (WINAPI *fn_DwmSetWindowAttribute)(HWND, DWORD, LPCVOID, DWORD);
typedef UINT    (WINAPI *fn_GetDpiForWindow)(HWND);
typedef BOOL    (WINAPI *fn_SetProcessDpiAwarenessContext)(DPI_AWARENESS_CONTEXT);

// --- Configuration parsed from CLI arguments ----------------------------------------------------------------------------

typedef struct InstOpts {
    bool    silent;
    bool    uninstall;
    bool    no_launch;
    bool    no_path;
    bool    no_shortcuts;
    wchar_t install_dir[4096];
    wchar_t start_menu_dir[4096];
    wchar_t protocol_key[512];
    wchar_t uninstall_key[512];
    wchar_t self_exe[4096];
    uint64_t zip_offset;
    uint64_t zip_size;
} InstOpts;

static InstOpts g_opts;
static HWND     g_hwnd = NULL;
static HWND     g_status = NULL;
static HWND     g_prog = NULL;
static HWND     g_btn = NULL;
static HFONT    g_font_title = NULL;
static HFONT    g_font_body = NULL;
static bool     g_dark = false;
static HBRUSH   g_bg_brush = NULL;
static int      g_exit_code = 0;

// --- Registry & Path helpers --------------------------------------------------------------------------------------------

static bool is_dark_mode(void) {
    DWORD val = 1, cb = sizeof(val);
    return RegGetValueW(HKEY_CURRENT_USER,
                        L"Software\\Microsoft\\Windows\\CurrentVersion\\Themes\\Personalize",
                        L"AppsUseLightTheme", RRF_RT_REG_DWORD, NULL, &val, &cb) == ERROR_SUCCESS && val == 0;
}

static void style_win11(HWND hwnd, bool dark) {
    HMODULE dwm = LoadLibraryW(L"dwmapi.dll");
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

static void mkdir_p(const wchar_t *dir) {
    if (!dir || !dir[0]) return;
    wchar_t tmp[4096];
    wcsncpy(tmp, dir, 4095);
    tmp[4095] = L'\0';
    size_t n = wcslen(tmp);
    for (size_t i = 0; i < n; i++) if (tmp[i] == L'/') tmp[i] = L'\\';
    size_t start = (n >= 3 && tmp[1] == L':' && tmp[2] == L'\\') ? 3 : 0;
    for (size_t i = start; i < n; i++) {
        if (tmp[i] == L'\\') {
            tmp[i] = L'\0';
            if (tmp[0]) CreateDirectoryW(tmp, NULL);
            tmp[i] = L'\\';
        }
    }
    CreateDirectoryW(tmp, NULL);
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
    wchar_t p[4096];
    _snwprintf(p, 4096, L"%s\\resources\\VERSION", install_dir);
    p[4095] = L'\0';
    HANDLE fh = CreateFileW(p, GENERIC_READ, FILE_SHARE_READ | FILE_SHARE_WRITE, NULL, OPEN_EXISTING, 0, NULL);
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

static uint64_t dir_size_bytes(const wchar_t *dir) {
    wchar_t pat[4096];
    _snwprintf(pat, 4096, L"%s\\*", dir);
    pat[4095] = L'\0';
    WIN32_FIND_DATAW fd;
    HANDLE h = FindFirstFileW(pat, &fd);
    if (h == INVALID_HANDLE_VALUE) return 0;
    uint64_t total = 0;
    do {
        if (wcscmp(fd.cFileName, L".") == 0 || wcscmp(fd.cFileName, L"..") == 0) continue;
        wchar_t child[4096];
        _snwprintf(child, 4096, L"%s\\%s", dir, fd.cFileName);
        child[4095] = L'\0';
        if (fd.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) {
            total += dir_size_bytes(child);
        } else {
            total += ((uint64_t)fd.nFileSizeHigh << 32) | (uint64_t)fd.nFileSizeLow;
        }
    } while (FindNextFileW(h, &fd));
    FindClose(h);
    return total;
}

static void delete_tree_contents(const wchar_t *dir, const wchar_t *skip_file) {
    wchar_t pat[4096];
    _snwprintf(pat, 4096, L"%s\\*", dir);
    pat[4095] = L'\0';
    WIN32_FIND_DATAW fd;
    HANDLE h = FindFirstFileW(pat, &fd);
    if (h == INVALID_HANDLE_VALUE) return;
    do {
        if (wcscmp(fd.cFileName, L".") == 0 || wcscmp(fd.cFileName, L"..") == 0) continue;
        wchar_t child[4096];
        _snwprintf(child, 4096, L"%s\\%s", dir, fd.cFileName);
        child[4095] = L'\0';
        if (skip_file && _wcsicmp(child, skip_file) == 0) continue;
        if (fd.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) {
            delete_tree_contents(child, skip_file);
            RemoveDirectoryW(child);
        } else {
            SetFileAttributesW(child, FILE_ATTRIBUTE_NORMAL);
            DeleteFileW(child);
        }
    } while (FindNextFileW(h, &fd));
    FindClose(h);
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

    DWORD pids[32];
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
                if (count < 32) pids[count++] = pe.th32ProcessID;
            }
            CloseHandle(proc);
        } while (Process32NextW(snap, &pe));
    }
    CloseHandle(snap);

    // Ask HelmTrayWindow to shut down cleanly first.
    for (int i = 0; i < count; i++) {
        CloseCtx ctx = { pids[i], false };
        EnumWindows(enum_close_tray, (LPARAM)&ctx);
    }

    // Wait up to 4 seconds for graceful exit.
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

    // Terminate any lingering helmd.exe inside install_dir if it stayed open.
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
    if (sep && sep > parent) { *sep = L'\0'; mkdir_p(parent); }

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
    wchar_t cur[32768] = L"";
    DWORD type = REG_EXPAND_SZ, cb = sizeof(cur) - sizeof(wchar_t);
    LSTATUS rc = RegQueryValueExW(key, L"Path", NULL, &type, (LPBYTE)cur, &cb);
    if (rc != ERROR_SUCCESS) cur[0] = L'\0';

    size_t dlen = wcslen(dir);
    while (dlen > 0 && dir[dlen - 1] == L'\\') dlen--;

    wchar_t rebuilt[32768] = L"";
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
    RegCloseKey(key);
}

static void write_cli_shim(const wchar_t *install_dir) {
    wchar_t bin_dir[4096], shim[4096];
    _snwprintf(bin_dir, 4096, L"%s\\bin", install_dir);
    bin_dir[4095] = L'\0';
    mkdir_p(bin_dir);
    _snwprintf(shim, 4096, L"%s\\helm.cmd", bin_dir);
    shim[4095] = L'\0';
    const char *body = "@echo off\r\nchcp 65001 >nul\r\n\"%~dp0..\\resources\\bin\\helmd.exe\" %*\r\n";
    HANDLE fh = CreateFileW(shim, GENERIC_WRITE, 0, NULL, CREATE_ALWAYS, FILE_ATTRIBUTE_NORMAL, NULL);
    if (fh != INVALID_HANDLE_VALUE) {
        DWORD wr = 0;
        WriteFile(fh, body, (DWORD)strlen(body), &wr, NULL);
        CloseHandle(fh);
    }
}

// Base64-encodes a UTF-16LE PowerShell script to schedule self-deletion cleanly on any Unicode path (ü, हिं, spaces).
static void schedule_self_cleanup(const wchar_t *install_dir) {
    wchar_t script[4600];
    // Escape single quotes inside PowerShell single-quoted string literal.
    wchar_t esc[4200];
    size_t ei = 0;
    for (size_t i = 0; install_dir[i] && ei + 2 < 4200; i++) {
        if (install_dir[i] == L'\'') { esc[ei++] = L'\''; esc[ei++] = L'\''; }
        else esc[ei++] = install_dir[i];
    }
    esc[ei] = L'\0';
    _snwprintf(script, 4600,
               L"Start-Sleep -Milliseconds 600; Remove-Item -LiteralPath '%s' -Recurse -Force -ErrorAction SilentlyContinue",
               esc);
    script[4599] = L'\0';

    static const wchar_t B64[] = L"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    const uint8_t *bytes = (const uint8_t *)script;
    size_t blen = wcslen(script) * sizeof(wchar_t);
    size_t cap = ((blen + 2) / 3) * 4 + 128;
    wchar_t *cmd = (wchar_t *)malloc(cap * sizeof(wchar_t));
    if (!cmd) return;
    int hdr = _snwprintf(cmd, cap, L"powershell.exe -NoProfile -WindowStyle Hidden -EncodedCommand ");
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

    STARTUPINFOW si;
    PROCESS_INFORMATION pi;
    memset(&si, 0, sizeof(si));
    memset(&pi, 0, sizeof(pi));
    si.cb = sizeof(si);
    if (CreateProcessW(NULL, cmd, NULL, NULL, FALSE, CREATE_NO_WINDOW | DETACHED_PROCESS, NULL, NULL, &si, &pi)) {
        CloseHandle(pi.hThread);
        CloseHandle(pi.hProcess);
    }
    free(cmd);
}

// --- Core Install & Uninstall logic -------------------------------------------------------------------------------------

static void on_zip_progress(int done, int total, void *ctx) {
    (void)ctx;
    if (!g_hwnd || total <= 0) return;
    int pct = 15 + (done * 70) / total;
    if (pct > 85) pct = 85;
    PostMessageW(g_hwnd, WM_INST_PROGRESS, (WPARAM)pct, 0);
}

static bool run_install(char *err, size_t err_cap) {
    CoInitializeEx(NULL, COINIT_APARTMENTTHREADED);
    if (g_hwnd) PostMessageW(g_hwnd, WM_INST_PROGRESS, 5, 0);

    stop_running_in_dir(g_opts.install_dir);
    mkdir_p(g_opts.install_dir);
    if (g_hwnd) PostMessageW(g_hwnd, WM_INST_PROGRESS, 15, 0);

    if (!HelmWinZipExtract(g_opts.self_exe, g_opts.zip_offset, g_opts.zip_size,
                           g_opts.install_dir, true, on_zip_progress, NULL, err, err_cap)) {
        CoUninitialize();
        return false;
    }

    wchar_t dst_exe[4096], uninst_exe[4096], version[128];
    _snwprintf(dst_exe, 4096, L"%s\\helm.exe", g_opts.install_dir);
    _snwprintf(uninst_exe, 4096, L"%s\\Uninstall Helm.exe", g_opts.install_dir);
    dst_exe[4095] = uninst_exe[4095] = L'\0';
    read_version_file(g_opts.install_dir, version, 128);

    // Ensure Uninstall Helm.exe exists by stripping payload from self if not already in ZIP.
    if (GetFileAttributesW(uninst_exe) == INVALID_FILE_ATTRIBUTES && g_opts.zip_offset > 0) {
        HANDLE in_h = CreateFileW(g_opts.self_exe, GENERIC_READ, FILE_SHARE_READ | FILE_SHARE_WRITE, NULL, OPEN_EXISTING, 0, NULL);
        HANDLE out_h = CreateFileW(uninst_exe, GENERIC_WRITE, 0, NULL, CREATE_ALWAYS, FILE_ATTRIBUTE_NORMAL, NULL);
        if (in_h != INVALID_HANDLE_VALUE && out_h != INVALID_HANDLE_VALUE) {
            uint64_t rem = g_opts.zip_offset;
            uint8_t buf[65536];
            while (rem > 0) {
                DWORD chunk = rem > sizeof(buf) ? (DWORD)sizeof(buf) : (DWORD)rem;
                DWORD got = 0, wr = 0;
                if (!ReadFile(in_h, buf, chunk, &got, NULL) || got == 0) break;
                WriteFile(out_h, buf, got, &wr, NULL);
                rem -= got;
            }
        }
        if (in_h != INVALID_HANDLE_VALUE) CloseHandle(in_h);
        if (out_h != INVALID_HANDLE_VALUE) CloseHandle(out_h);
    }

    write_cli_shim(g_opts.install_dir);

    if (!g_opts.no_path) {
        wchar_t bin_dir[4096];
        _snwprintf(bin_dir, 4096, L"%s\\bin", g_opts.install_dir);
        bin_dir[4095] = L'\0';
        update_user_path(bin_dir, true);
    }

    // Register helm:// protocol under HKCU (zero admin).
    if (g_opts.protocol_key[0]) {
        wchar_t icon_key[600], cmd_key[600], icon_val[4200], cmd_val[4200];
        _snwprintf(icon_key, 600, L"%s\\DefaultIcon", g_opts.protocol_key);
        _snwprintf(cmd_key, 600, L"%s\\shell\\open\\command", g_opts.protocol_key);
        _snwprintf(icon_val, 4200, L"\"%s\",0", dst_exe);
        _snwprintf(cmd_val, 4200, L"\"%s\" \"%%1\"", dst_exe);
        icon_key[599] = cmd_key[599] = icon_val[4199] = cmd_val[4199] = L'\0';
        reg_set_sz(HKEY_CURRENT_USER, g_opts.protocol_key, NULL, L"URL:Helm Protocol");
        reg_set_sz(HKEY_CURRENT_USER, g_opts.protocol_key, L"URL Protocol", L"");
        reg_set_sz(HKEY_CURRENT_USER, icon_key, NULL, icon_val);
        reg_set_sz(HKEY_CURRENT_USER, cmd_key, NULL, cmd_val);
    }

    // Register in Windows Installed Apps / Programs and Features (per-user HKCU).
    if (g_opts.uninstall_key[0]) {
        wchar_t icon_val[4200], un_cmd[4300], qun_cmd[4300];
        _snwprintf(icon_val, 4200, L"\"%s\",0", dst_exe);
        _snwprintf(un_cmd, 4300, L"\"%s\" /UNINSTALL", uninst_exe);
        _snwprintf(qun_cmd, 4300, L"\"%s\" /UNINSTALL /S", uninst_exe);
        icon_val[4199] = un_cmd[4299] = qun_cmd[4299] = L'\0';
        DWORD kb = (DWORD)(dir_size_bytes(g_opts.install_dir) / 1024ULL);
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

    // Start Menu shortcut.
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

    CoUninitialize();
    return true;
}

static bool run_uninstall(void) {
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

    delete_tree_contents(g_opts.install_dir, g_opts.self_exe);
    if (!RemoveDirectoryW(g_opts.install_dir)) {
        schedule_self_cleanup(g_opts.install_dir);
    }
    return true;
}

// --- Windows 11 GUI progress window -------------------------------------------------------------------------------------

static DWORD WINAPI worker_thread(LPVOID arg) {
    (void)arg;
    char err[256] = "";
    bool ok = g_opts.uninstall ? run_uninstall() : run_install(err, sizeof(err));
    g_exit_code = ok ? 0 : 1;
    if (g_hwnd) {
        wchar_t *werr = NULL;
        if (!ok && err[0]) {
            werr = (wchar_t *)calloc(256, sizeof(wchar_t));
            if (werr) MultiByteToWideChar(CP_UTF8, 0, err, -1, werr, 255);
        }
        PostMessageW(g_hwnd, WM_INST_DONE, ok ? 1 : 0, (LPARAM)werr);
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
                if (g_status) SetWindowTextW(g_status, txt);
                if (g_btn) ShowWindow(g_btn, SW_SHOW);
            }
            if (werr) free(werr);
            return 0;
        }
        case WM_COMMAND:
            if (HIWORD(wParam) == BN_CLICKED && LOWORD(wParam) == 101) {
                DestroyWindow(hwnd);
            }
            return 0;
        case WM_DESTROY:
            PostQuitMessage(g_exit_code);
            return 0;
        default:
            return DefWindowProcW(hwnd, msg, wParam, lParam);
    }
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

    bool has_payload = HelmWinZipFindFooter(g_opts.self_exe, &g_opts.zip_offset, &g_opts.zip_size);
    if (!has_payload) {
        g_opts.uninstall = true;
        // Default uninstall directory is the directory containing Uninstall Helm.exe.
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
        else if (_wcsnicmp(a, L"/D=", 3) == 0) { wcsncpy(g_opts.install_dir, a + 3, 4095); }
        else if (_wcsnicmp(a, L"/START-MENU=", 12) == 0) { wcsncpy(g_opts.start_menu_dir, a + 12, 4095); }
        else if (_wcsnicmp(a, L"/PROTOCOL-KEY=", 14) == 0) { wcsncpy(g_opts.protocol_key, a + 14, 511); }
        else if (_wcsnicmp(a, L"/UNINSTALL-KEY=", 15) == 0) { wcsncpy(g_opts.uninstall_key, a + 15, 511); }
    }
    LocalFree(argv);
}

int WINAPI wWinMain(HINSTANCE hInst, HINSTANCE hPrev, LPWSTR lpCmdLine, int nCmdShow) {
    (void)hPrev; (void)lpCmdLine; (void)nCmdShow;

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
        run_uninstall();
        MessageBoxW(NULL, L"Helm has been uninstalled.", L"Uninstall Helm", MB_OK | MB_ICONINFORMATION);
        return 0;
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
    wc.hIcon = LoadIconW(hInst, MAKEINTRESOURCEW(1));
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

    HANDLE wt = CreateThread(NULL, 0, worker_thread, NULL, 0, NULL);
    if (wt) CloseHandle(wt);

    MSG msg;
    while (GetMessageW(&msg, NULL, 0, 0) > 0) {
        if (!IsDialogMessageW(g_hwnd, &msg)) {
            TranslateMessage(&msg);
            DispatchMessageW(&msg);
        }
    }

    if (g_font_title) DeleteObject(g_font_title);
    if (g_font_body) DeleteObject(g_font_body);
    if (g_bg_brush) DeleteObject(g_bg_brush);
    return g_exit_code;
}

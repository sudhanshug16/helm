// Windows helm:// protocol registration (HKCU\Software\Classes\helm, no admin rights),
// safe Explorer folder/reveal (SHOpenFolderAndSelectItems), browser URL open, Ardia discovery/launch
// (hardened quoting, zero cmd.exe in release builds), and token-authenticated WM_COPYDATA handover.
#include "HelmWin.h"

#include <objbase.h>
#include <shellapi.h>
#include <shlobj.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <tlhelp32.h>

static bool is_file_wide(const wchar_t *path) {
    DWORD attr = GetFileAttributesW(path);
    return attr != INVALID_FILE_ATTRIBUTES && !(attr & FILE_ATTRIBUTE_DIRECTORY);
}

static bool is_dir_wide(const wchar_t *path) {
    DWORD attr = GetFileAttributesW(path);
    return attr != INVALID_FILE_ATTRIBUTES && (attr & FILE_ATTRIBUTE_DIRECTORY) != 0;
}

static bool has_suffix_ci(const wchar_t *s, const wchar_t *suf) {
    size_t sl = wcslen(s), sufl = wcslen(suf);
    if (sl < sufl) return false;
    return _wcsicmp(s + sl - sufl, suf) == 0;
}

static bool is_safe_open_url(const char *u, bool allow_ardia_scheme) {
    if (!u || !u[0]) return false;
    bool scheme_ok = strncmp(u, "https://", 8) == 0 ||
                     strncmp(u, "http://", 7) == 0 ||
                     (allow_ardia_scheme && strncmp(u, "ardia://", 8) == 0);
    if (!scheme_ok) return false;
    size_t len = strlen(u);
    if (len >= 4000) return false;
    for (size_t i = 0; i < len; i++) {
        unsigned char c = (unsigned char)u[i];
        if (c <= 0x20 || c == '"' || c == '\'' || c == 0x7F) return false;
    }
    return true;
}

// Formats a single Win32 CommandLineToArgvW-quoted argument into out[0..cap].
static bool append_win32_quoted_arg(wchar_t *out, size_t cap, size_t *pos, const wchar_t *arg) {
    if (!out || !pos || !arg) return false;
    if (*pos + 2 >= cap) return false;
    out[(*pos)++] = L'"';
    size_t backslashes = 0;
    for (size_t i = 0; arg[i]; i++) {
        if (arg[i] == L'\\') {
            backslashes++;
        } else if (arg[i] == L'"') {
            if (*pos + backslashes * 2 + 2 >= cap) return false;
            for (size_t k = 0; k < backslashes * 2 + 1; k++) out[(*pos)++] = L'\\';
            out[(*pos)++] = L'"';
            backslashes = 0;
        } else {
            if (*pos + backslashes + 1 >= cap) return false;
            for (size_t k = 0; k < backslashes; k++) out[(*pos)++] = L'\\';
            backslashes = 0;
            out[(*pos)++] = arg[i];
        }
    }
    if (*pos + backslashes * 2 + 2 >= cap) return false;
    for (size_t k = 0; k < backslashes * 2; k++) out[(*pos)++] = L'\\';
    out[(*pos)++] = L'"';
    out[*pos] = L'\0';
    return true;
}

static bool find_ardia_wide(const char *app_utf8, wchar_t *out, size_t wcap) {
    if (!out || wcap == 0) return false;
    out[0] = L'\0';

    // Explicit path/program override (e.g., HELM_ARDIA_APP in non-released test builds).
    if (!HelmWinIsReleased() && app_utf8 && app_utf8[0] && _stricmp(app_utf8, "dev.ardia.browser") != 0) {
        wchar_t wapp[4096];
        HelmWinUtf8ToWide(app_utf8, strlen(app_utf8), wapp, 4096);
        for (size_t i = 0; wapp[i]; i++) if (wapp[i] == L'/') wapp[i] = L'\\';
        if (is_file_wide(wapp)) {
            wcsncpy(out, wapp, wcap - 1);
            out[wcap - 1] = L'\0';
            return true;
        }
        DWORD n = SearchPathW(NULL, wapp, L".exe", (DWORD)wcap, out, NULL);
        if (n > 0 && n < wcap) return true;
        return false;
    }

    // Standard per-user and machine Ardia install paths.
    wchar_t local_app[4096] = L"";
    if (GetEnvironmentVariableW(L"LOCALAPPDATA", local_app, 4096) > 0) {
        const wchar_t *rels[] = {
            L"Programs\\Ardia\\ardia.exe",
            L"Programs\\Ardia\\Ardia.exe",
            L"Ardia\\ardia.exe",
        };
        for (size_t i = 0; i < sizeof(rels) / sizeof(rels[0]); i++) {
            wchar_t cand[4096];
            _snwprintf(cand, 4096, L"%s\\%s", local_app, rels[i]);
            cand[4095] = L'\0';
            if (is_file_wide(cand)) {
                wcsncpy(out, cand, wcap - 1);
                out[wcap - 1] = L'\0';
                return true;
            }
        }
    }
    wchar_t prog_files[4096] = L"";
    if (GetEnvironmentVariableW(L"ProgramFiles", prog_files, 4096) > 0) {
        wchar_t cand[4096];
        _snwprintf(cand, 4096, L"%s\\Ardia\\ardia.exe", prog_files);
        cand[4095] = L'\0';
        if (is_file_wide(cand)) {
            wcsncpy(out, cand, wcap - 1);
            out[wcap - 1] = L'\0';
            return true;
        }
    }
    DWORD n = SearchPathW(NULL, L"ardia.exe", NULL, (DWORD)wcap, out, NULL);
    return n > 0 && n < wcap;
}

static bool is_process_running_wide(const wchar_t *exe_name) {
    if (!exe_name || !exe_name[0]) return false;
    HANDLE snap = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
    if (snap == INVALID_HANDLE_VALUE) return false;
    PROCESSENTRY32W pe;
    memset(&pe, 0, sizeof(pe));
    pe.dwSize = sizeof(pe);
    bool found = false;
    if (Process32FirstW(snap, &pe)) {
        do {
            if (_wcsicmp(pe.szExeFile, exe_name) == 0) {
                found = true;
                break;
            }
        } while (Process32NextW(snap, &pe));
    }
    CloseHandle(snap);
    return found;
}

int32_t helm_setup_find(const uint8_t *app, size_t len) {
    char name[4096] = "";
    if (app && len > 0) {
        size_t n = len < sizeof(name) - 1 ? len : sizeof(name) - 1;
        memcpy(name, app, n);
        name[n] = '\0';
    }
    wchar_t exe[4096] = L"";
    bool found = find_ardia_wide(name, exe, 4096);
    const wchar_t *base = L"ardia.exe";
    if (found) {
        const wchar_t *sep = wcsrchr(exe, L'\\');
        if (sep && sep[1]) base = sep + 1;
    }
    bool running = is_process_running_wide(base);
    return (found ? 1 : 0) | (running ? 2 : 0);
}

void helm_setup_web(const uint8_t *url, size_t len) {
    if (!url || len == 0 || len >= 3800) return;
    char u[4096];
    memcpy(u, url, len);
    u[len] = '\0';
    if (!is_safe_open_url(u, false)) return;
    wchar_t wu[4096];
    HelmWinUtf8ToWide(u, len, wu, 4096);
    ShellExecuteW(NULL, L"open", wu, NULL, NULL, SW_SHOWNORMAL);
}

static bool spawn_detached_app(const wchar_t *app_path, wchar_t *cmdline, bool hide_window) {
    STARTUPINFOW si;
    PROCESS_INFORMATION pi;
    memset(&si, 0, sizeof(si));
    memset(&pi, 0, sizeof(pi));
    si.cb = sizeof(si);
    DWORD flags = DETACHED_PROCESS | (hide_window ? CREATE_NO_WINDOW : 0);
    BOOL ok = CreateProcessW(app_path, cmdline, NULL, NULL, FALSE, flags, NULL, NULL, &si, &pi);
    if (ok) {
        CloseHandle(pi.hThread);
        CloseHandle(pi.hProcess);
        return true;
    }
    return false;
}

void helm_open_in(const uint8_t *app, size_t app_len, const uint8_t *url, size_t url_len,
                  const uint8_t *to, size_t to_len, const uint8_t *kind, size_t kind_len) {
    char a[4096] = "", u[4096] = "", t[64] = "", k[64] = "";
    if (app && app_len < sizeof(a)) { memcpy(a, app, app_len); a[app_len] = '\0'; }
    if (url && url_len < sizeof(u)) { memcpy(u, url, url_len); u[url_len] = '\0'; }
    if (to && to_len < sizeof(t)) { memcpy(t, to, to_len); t[to_len] = '\0'; }
    if (kind && kind_len < sizeof(k)) { memcpy(k, kind, kind_len); k[kind_len] = '\0'; }

    bool ok = false;
    if ((_stricmp(a, "com.apple.finder") == 0 || _stricmp(a, "explorer") == 0) && u[0]) {
        const char *path = (strncmp(u, "file://", 7) == 0) ? u + 7 : u;
        wchar_t wp[4096];
        HelmWinUtf8ToWide(path, strlen(path), wp, 4096);
        for (size_t i = 0; wp[i]; i++) if (wp[i] == L'/') wp[i] = L'\\';
        // Only open actual directories with ShellExecuteW("explore"), never execute arbitrary files!
        if (is_dir_wide(wp)) {
            ok = (INT_PTR)ShellExecuteW(NULL, L"explore", wp, NULL, NULL, SW_SHOWNORMAL) > 32;
        }
    } else {
        wchar_t exe[4096] = L"";
        bool url_valid = (u[0] == '\0') || is_safe_open_url(u, true);
        if (url_valid && find_ardia_wide(a, exe, 4096)) {
            wchar_t wu[4096] = L"";
            if (u[0]) HelmWinUtf8ToWide(u, strlen(u), wu, 4096);
            wchar_t cmd[8192];
            cmd[0] = L'\0';
            bool is_batch = has_suffix_ci(exe, L".cmd") || has_suffix_ci(exe, L".bat");
            if (is_batch) {
                // Batch shims are strictly test-only (never allowed in release builds).
                if (!HelmWinIsReleased()) {
                    bool safe_for_cmd = true;
                    for (size_t i = 0; wu[i]; i++) {
                        if (wu[i] == L'"' || wu[i] == L'\r' || wu[i] == L'\n' ||
                            wu[i] == L'%' || wu[i] == L'!' || wu[i] == L'^' ||
                            wu[i] == L'|' || wu[i] == L'<' || wu[i] == L'>') {
                            safe_for_cmd = false;
                            break;
                        }
                    }
                    wchar_t sysdir[MAX_PATH] = L"", cmd_exe[MAX_PATH + 32] = L"";
                    UINT sn = GetSystemDirectoryW(sysdir, MAX_PATH);
                    if (safe_for_cmd && sn > 0 && sn < MAX_PATH - 16) {
                        _snwprintf(cmd_exe, MAX_PATH + 32, L"%s\\cmd.exe", sysdir);
                        cmd_exe[MAX_PATH + 31] = L'\0';
                        if (wu[0]) _snwprintf(cmd, 8192, L"\"%s\" /d /c \"\"%s\" \"%s\"\"", cmd_exe, exe, wu);
                        else _snwprintf(cmd, 8192, L"\"%s\" /d /c \"\"%s\"\"", cmd_exe, exe);
                        cmd[8191] = L'\0';
                        ok = spawn_detached_app(cmd_exe, cmd, true);
                    }
                }
            } else {
                size_t pos = 0;
                bool qok = append_win32_quoted_arg(cmd, 8192, &pos, exe);
                if (qok && wu[0]) {
                    if (pos + 2 < 8192) { cmd[pos++] = L' '; cmd[pos] = L'\0'; }
                    else qok = false;
                    if (qok) qok = append_win32_quoted_arg(cmd, 8192, &pos, wu);
                }
                if (qok) ok = spawn_detached_app(exe, cmd, false);
            }
        }
    }
    if (t[0] && k[0]) {
        HelmWinPost(t, k, ok ? "yes" : "no");
    }
}

void helm_reveal(const uint8_t *path, size_t length) {
    if (!path || length == 0 || length >= 3800) return;
    wchar_t wp[4096];
    size_t wn = HelmWinUtf8ToWide((const char *)path, length, wp, 4096);
    if (wn == 0) return;
    for (size_t i = 0; i < wn; i++) if (wp[i] == L'/') wp[i] = L'\\';
    // Use SHOpenFolderAndSelectItems (Shell COM API) so there is zero command-line parsing or injection.
    HRESULT hr = CoInitializeEx(NULL, COINIT_APARTMENTTHREADED);
    bool com_inited = SUCCEEDED(hr);
    PIDLIST_ABSOLUTE pidl = NULL;
    if (SUCCEEDED(SHParseDisplayName(wp, NULL, &pidl, 0, NULL)) && pidl) {
        SHOpenFolderAndSelectItems(pidl, 0, NULL, 0);
        CoTaskMemFree(pidl);
    }
    if (com_inited) CoUninitialize();
}

int32_t helm_links_folder(const uint8_t *path, size_t length) {
    if (!path || length == 0 || length >= 3800) return 0;
    wchar_t wp[4096];
    size_t wn = HelmWinUtf8ToWide((const char *)path, length, wp, 4096);
    if (wn == 0) return 0;
    for (size_t i = 0; i < wn; i++) if (wp[i] == L'/') wp[i] = L'\\';
    if (!is_dir_wide(wp)) return 0;
    return (INT_PTR)ShellExecuteW(NULL, L"explore", wp, NULL, NULL, SW_SHOWNORMAL) > 32 ? 1 : 0;
}

static LSTATUS reg_set_sz(HKEY root, const wchar_t *subkey, const wchar_t *name, const wchar_t *val) {
    HKEY key = NULL;
    LSTATUS rc = RegCreateKeyExW(root, subkey, 0, NULL, 0, KEY_SET_VALUE, NULL, &key, NULL);
    if (rc != ERROR_SUCCESS) return rc;
    DWORD bytes = (DWORD)((wcslen(val) + 1) * sizeof(wchar_t));
    rc = RegSetValueExW(key, name, 0, REG_SZ, (const BYTE *)val, bytes);
    RegCloseKey(key);
    return rc;
}

void helm_links_register(void) {
    wchar_t exe[4096] = L"";
    if (!HelmWinGetExePathWide(exe, 4096)) {
        HelmWinPost("links", "refused", "could not resolve executable path");
        return;
    }
    wchar_t base_key[512] = L"Software\\Classes\\helm";
    if (!HelmWinIsReleased()) {
        char custom[256] = "";
        if (HelmWinGetEnvUtf8(L"HELM_PROTOCOL_REG_KEY", custom, sizeof(custom))) {
            HelmWinUtf8ToWide(custom, strlen(custom), base_key, 512);
        }
    }
    wchar_t icon_key[600], cmd_key[600], icon_val[4200], cmd_val[4200];
    _snwprintf(icon_key, 600, L"%s\\DefaultIcon", base_key);
    _snwprintf(cmd_key, 600, L"%s\\shell\\open\\command", base_key);
    _snwprintf(icon_val, 4200, L"\"%s\",0", exe);
    _snwprintf(cmd_val, 4200, L"\"%s\" -- \"%%1\"", exe);
    icon_key[599] = cmd_key[599] = icon_val[4199] = cmd_val[4199] = L'\0';

    LSTATUS rc = reg_set_sz(HKEY_CURRENT_USER, base_key, NULL, L"URL:Helm Protocol");
    if (rc == ERROR_SUCCESS) rc = reg_set_sz(HKEY_CURRENT_USER, base_key, L"URL Protocol", L"");
    if (rc == ERROR_SUCCESS) rc = reg_set_sz(HKEY_CURRENT_USER, icon_key, NULL, icon_val);
    if (rc == ERROR_SUCCESS) rc = reg_set_sz(HKEY_CURRENT_USER, cmd_key, NULL, cmd_val);
    if (rc != ERROR_SUCCESS) {
        char msg[128];
        snprintf(msg, sizeof(msg), "Windows registry write failed (error %ld)", (long)rc);
        HelmWinPost("links", "refused", msg);
    }
}

bool HelmWinLinksHandleCopyData(WPARAM wParam, const COPYDATASTRUCT *cds) {
    (void)wParam;
    if (!cds) return false;
    // Authenticated second-instance link handover: requires "<64-hex-token>\0<url>".
    if (cds->dwData == HELM_COPYDATA_LINK && cds->lpData && cds->cbData > 66 && cds->cbData < 8256) {
        const char *raw = (const char *)cds->lpData;
        if (raw[64] != '\0' || !HelmWinVerifyHandoverToken(raw, 64)) {
            return false;
        }
        size_t ulen = (size_t)cds->cbData - 65;
        if (ulen == 0 || ulen >= 8192) return false;
        const char *uptr = raw + 65;
        if (memchr(uptr, '\0', ulen) != NULL) return false;
        char url[8192];
        memcpy(url, uptr, ulen);
        url[ulen] = '\0';
        if (strncmp(url, "helm://", 7) != 0 && !is_safe_open_url(url, false)) {
            return false;
        }
        HelmWinPost("app", "link", url);
        return true;
    }
    // Authenticated second-instance reopen: requires "<64-hex-token>".
    if (cds->dwData == HELM_COPYDATA_REOPEN && cds->lpData && cds->cbData == 64) {
        if (!HelmWinVerifyHandoverToken((const char *)cds->lpData, 64)) {
            return false;
        }
        HelmWinPost("app", "reopened", "");
        return true;
    }
    // Test-only IPC tags: unconditionally blocked in release builds.
    if (HelmWinIsReleased()) return false;

    if (cds->dwData == HELM_COPYDATA_NOTICE_CLICK) {
        char id[256] = "";
        if (cds->lpData && cds->cbData > 0) {
            size_t n = cds->cbData < sizeof(id) - 1 ? cds->cbData : sizeof(id) - 1;
            memcpy(id, cds->lpData, n);
            id[n] = '\0';
        }
        return HelmWinNoticesOnClickById(id);
    }
    if (cds->dwData == HELM_COPYDATA_SAY && cds->lpData && cds->cbData > 0 && cds->cbData < 16384) {
        helm_post((const uint8_t *)cds->lpData, cds->cbData);
        return true;
    }
    if (cds->dwData == HELM_COPYDATA_DRAW && cds->lpData && cds->cbData > 0 && cds->cbData < 2048) {
        char spec[2048];
        memcpy(spec, cds->lpData, cds->cbData);
        spec[cds->cbData] = '\0';
        HelmWinDrawRequest(spec);
        return true;
    }
    return false;
}

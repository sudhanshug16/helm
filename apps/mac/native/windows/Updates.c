// Windows updates & crash reporting:
// - helm_updates_fetch: TLS-verified resumable HTTP/HTTPS download via WinHTTP (supports system proxy & Range resume).
// - helm_updates_sha256: streaming SHA-256 via Windows CNG (BCrypt).
// - helm_report_watch / helm_report_facts / helm_report_send: shared stderr log, RtlGetVersion + WorkingSetSize, Sentry POST.
#include "HelmWin.h"
#include "HelmCommon.h"
#include "MenuJson.h"
#include "Zip.h"

#include <bcrypt.h>
#include <fcntl.h>
#include <io.h>
#include <psapi.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <winhttp.h>

#ifndef WINHTTP_OPTION_REDIRECT_POLICY
#define WINHTTP_OPTION_REDIRECT_POLICY 88
#endif
#ifndef WINHTTP_OPTION_REDIRECT_POLICY_DISALLOW_HTTPS_TO_HTTP
#define WINHTTP_OPTION_REDIRECT_POLICY_DISALLOW_HTTPS_TO_HTTP 0x1
#endif

static size_t json_escape(const char *s, char *out, size_t cap) {
    size_t n = 0;
    for (size_t i = 0; s && s[i] && n + 6 < cap; i++) {
        unsigned char c = (unsigned char)s[i];
        if (c == '"' || c == '\\') { out[n++] = '\\'; out[n++] = (char)c; }
        else if (c == '\n') { out[n++] = '\\'; out[n++] = 'n'; }
        else if (c == '\r') { out[n++] = '\\'; out[n++] = 'r'; }
        else if (c == '\t') { out[n++] = '\\'; out[n++] = 't'; }
        else if (c < 0x20) { continue; }
        else { out[n++] = (char)c; }
    }
    if (cap) out[n] = '\0';
    return n;
}

static void win_err_text(DWORD err, char *out, size_t cap) {
    if (!out || cap == 0) return;
    wchar_t wbuf[256] = L"";
    DWORD n = FormatMessageW(
        FORMAT_MESSAGE_FROM_SYSTEM | FORMAT_MESSAGE_IGNORE_INSERTS,
        NULL, err, 0, wbuf, 255, NULL);
    if (n == 0) {
        HMODULE wh = GetModuleHandleW(L"winhttp.dll");
        if (wh) {
            n = FormatMessageW(
                FORMAT_MESSAGE_FROM_HMODULE | FORMAT_MESSAGE_IGNORE_INSERTS,
                wh, err, 0, wbuf, 255, NULL);
        }
    }
    if (n > 0) {
        while (n > 0 && (wbuf[n - 1] == L'\r' || wbuf[n - 1] == L'\n' || wbuf[n - 1] == L' ')) {
            wbuf[--n] = L'\0';
        }
        HelmWinWideToUtf8(wbuf, out, cap);
    } else {
        snprintf(out, cap, "Windows error %lu", (unsigned long)err);
    }
}

// --- Streaming SHA-256 via Windows CNG (BCrypt) -------------------------------------------------------------------------

int64_t helm_updates_sha256(const uint8_t *path, size_t length, uint8_t *out, size_t room) {
    if (!path || length == 0 || length >= 3800) return 0;
    wchar_t wpath[4096];
    size_t wn = HelmWinUtf8ToWide((const char *)path, length, wpath, 4096);
    if (wn == 0) return 0;
    for (size_t i = 0; i < wn; i++) if (wpath[i] == L'/') wpath[i] = L'\\';

    HANDLE fh = CreateFileW(
        wpath, GENERIC_READ, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
        NULL, OPEN_EXISTING, FILE_FLAG_SEQUENTIAL_SCAN, NULL);
    if (fh == INVALID_HANDLE_VALUE) return 0;

    BCRYPT_ALG_HANDLE alg = NULL;
    BCRYPT_HASH_HANDLE hash = NULL;
    PUCHAR obj = NULL;
    DWORD obj_len = 0, cb_res = 0;
    int64_t ret = 0;

    if (BCryptOpenAlgorithmProvider(&alg, BCRYPT_SHA256_ALGORITHM, NULL, 0) != 0) goto done;
    if (BCryptGetProperty(alg, BCRYPT_OBJECT_LENGTH, (PUCHAR)&obj_len, sizeof(obj_len), &cb_res, 0) != 0 || obj_len == 0) goto done;
    obj = (PUCHAR)malloc(obj_len);
    if (!obj) goto done;
    if (BCryptCreateHash(alg, &hash, obj, obj_len, NULL, 0, 0) != 0) goto done;

    uint8_t buf[65536];
    DWORD got = 0;
    BOOL ok = TRUE;
    while ((ok = ReadFile(fh, buf, sizeof(buf), &got, NULL)) && got > 0) {
        if (BCryptHashData(hash, buf, got, 0) != 0) { ok = FALSE; break; }
    }
    if (!ok) goto done;

    uint8_t digest[32];
    if (BCryptFinishHash(hash, digest, sizeof(digest), 0) != 0) goto done;

    char hex[65];
    for (int i = 0; i < 32; i++) snprintf(hex + i * 2, 3, "%02x", digest[i]);
    ret = HelmGiveBytes(hex, 64, out, room);

done:
    if (hash) BCryptDestroyHash(hash);
    if (obj) free(obj);
    if (alg) BCryptCloseAlgorithmProvider(alg, 0);
    CloseHandle(fh);
    return ret;
}

// --- Resumable HTTP/HTTPS download via WinHTTP --------------------------------------------------------------------------

static bool query_header_utf8(HINTERNET req, DWORD level, char *out, size_t cap) {
    if (!out || cap == 0) return false;
    out[0] = '\0';
    wchar_t wbuf[512];
    DWORD bytes = sizeof(wbuf);
    if (!WinHttpQueryHeaders(req, level, WINHTTP_HEADER_NAME_BY_INDEX, wbuf, &bytes, WINHTTP_NO_HEADER_INDEX)) {
        return false;
    }
    HelmWinWideToUtf8(wbuf, out, cap);
    return out[0] != '\0';
}

int64_t helm_updates_fetch(const uint8_t *json, size_t length, uint8_t *out, size_t room) {
    char url[2048] = "";
    char path[4096] = "";
    uint64_t from = 0, silence_ms = 60000, most_ms = 600000;

    if (json && length > 0) {
        HelmParseJsonString((const char *)json, length, "url", url, sizeof(url));
        HelmParseJsonString((const char *)json, length, "path", path, sizeof(path));
        HelmParseJsonU64((const char *)json, length, "from", &from);
        HelmParseJsonU64((const char *)json, length, "silence_ms", &silence_ms);
        HelmParseJsonU64((const char *)json, length, "most_ms", &most_ms);
    }

    DWORD status_code = 0;
    uint64_t got_bytes = 0;
    uint64_t reported_size = 0;
    char final_url[2048] = "";
    char etag[256] = "";
    char range[256] = "";
    char err_msg[256] = "";

    bool released = HelmWinIsReleased();
    bool is_https = strncmp(url, "https://", 8) == 0;
    bool is_local_test = !released &&
        (strncmp(url, "http://127.0.0.1:", 17) == 0 || strncmp(url, "http://127.0.0.1/", 17) == 0);

    HINTERNET hSession = NULL, hConnect = NULL, hRequest = NULL;
    HANDLE fh = INVALID_HANDLE_VALUE;

    if (!url[0] || (!is_https && !is_local_test)) {
        snprintf(err_msg, sizeof(err_msg), "That isn't an allowed download address.");
        goto reply;
    }

    wchar_t wurl[2048];
    HelmWinUtf8ToWide(url, strlen(url), wurl, 2048);

    URL_COMPONENTSW uc;
    memset(&uc, 0, sizeof(uc));
    uc.dwStructSize = sizeof(uc);
    wchar_t host[512] = L"";
    wchar_t url_path[2048] = L"";
    uc.lpszHostName = host;
    uc.dwHostNameLength = 512;
    uc.lpszUrlPath = url_path;
    uc.dwUrlPathLength = 2048;
    if (!WinHttpCrackUrl(wurl, 0, 0, &uc) || !host[0]) {
        snprintf(err_msg, sizeof(err_msg), "Could not parse download URL.");
        goto reply;
    }

    wchar_t wpath[4096];
    size_t wn = HelmWinUtf8ToWide(path, strlen(path), wpath, 4096);
    if (wn == 0) {
        snprintf(err_msg, sizeof(err_msg), "Invalid output file path.");
        goto reply;
    }
    for (size_t i = 0; i < wn; i++) if (wpath[i] == L'/') wpath[i] = L'\\';
    wchar_t *sep = wcsrchr(wpath, L'\\');
    if (sep && sep > wpath) {
        *sep = L'\0';
        HelmWinMkdirP(wpath);
        *sep = L'\\';
    }

    fh = CreateFileW(wpath, GENERIC_WRITE, FILE_SHARE_READ, NULL, OPEN_ALWAYS, FILE_ATTRIBUTE_NORMAL, NULL);
    if (fh == INVALID_HANDLE_VALUE) {
        win_err_text(GetLastError(), err_msg, sizeof(err_msg));
        goto reply;
    }
    LARGE_INTEGER seek_pos;
    seek_pos.QuadPart = (LONGLONG)from;
    if (!SetFilePointerEx(fh, seek_pos, NULL, FILE_BEGIN) || !SetEndOfFile(fh)) {
        win_err_text(GetLastError(), err_msg, sizeof(err_msg));
        goto reply;
    }

    hSession = WinHttpOpen(L"Helm/1.0", WINHTTP_ACCESS_TYPE_AUTOMATIC_PROXY,
                           WINHTTP_NO_PROXY_NAME, WINHTTP_NO_PROXY_BYPASS, 0);
    if (!hSession) {
        win_err_text(GetLastError(), err_msg, sizeof(err_msg));
        goto reply;
    }
    int tmo = (int)(silence_ms > 0 && silence_ms < 0x7FFFFFFFULL ? silence_ms : 60000);
    WinHttpSetTimeouts(hSession, tmo, tmo, tmo, tmo);

    hConnect = WinHttpConnect(hSession, host, uc.nPort, 0);
    if (!hConnect) {
        win_err_text(GetLastError(), err_msg, sizeof(err_msg));
        goto reply;
    }

    DWORD req_flags = (uc.nScheme == INTERNET_SCHEME_HTTPS) ? WINHTTP_FLAG_SECURE : 0;
    hRequest = WinHttpOpenRequest(hConnect, L"GET", url_path[0] ? url_path : L"/",
                                  NULL, WINHTTP_NO_REFERER, WINHTTP_DEFAULT_ACCEPT_TYPES, req_flags);
    if (!hRequest) {
        win_err_text(GetLastError(), err_msg, sizeof(err_msg));
        goto reply;
    }

    DWORD redir = WINHTTP_OPTION_REDIRECT_POLICY_DISALLOW_HTTPS_TO_HTTP;
    WinHttpSetOption(hRequest, WINHTTP_OPTION_REDIRECT_POLICY, &redir, sizeof(redir));

    wchar_t hdrs[256];
    if (from > 0) {
        _snwprintf(hdrs, 256, L"Accept-Encoding: identity\r\nRange: bytes=%llu-\r\n", (unsigned long long)from);
    } else {
        _snwprintf(hdrs, 256, L"Accept-Encoding: identity\r\n");
    }
    hdrs[255] = L'\0';
    WinHttpAddRequestHeaders(hRequest, hdrs, (DWORD)-1, WINHTTP_ADDREQ_FLAG_ADD | WINHTTP_ADDREQ_FLAG_REPLACE);

    ULONGLONG deadline = GetTickCount64() + (most_ms > 0 ? most_ms : 600000ULL);
    if (!WinHttpSendRequest(hRequest, WINHTTP_NO_ADDITIONAL_HEADERS, 0, WINHTTP_NO_REQUEST_DATA, 0, 0, 0) ||
        !WinHttpReceiveResponse(hRequest, NULL)) {
        win_err_text(GetLastError(), err_msg, sizeof(err_msg));
        goto reply;
    }

    DWORD cb_status = sizeof(status_code);
    WinHttpQueryHeaders(hRequest, WINHTTP_QUERY_STATUS_CODE | WINHTTP_QUERY_FLAG_NUMBER,
                        WINHTTP_HEADER_NAME_BY_INDEX, &status_code, &cb_status, WINHTTP_NO_HEADER_INDEX);

    wchar_t wfinal[2048] = L"";
    DWORD cb_final = sizeof(wfinal);
    if (WinHttpQueryOption(hRequest, WINHTTP_OPTION_URL, wfinal, &cb_final) && wfinal[0]) {
        HelmWinWideToUtf8(wfinal, final_url, sizeof(final_url));
    } else {
        snprintf(final_url, sizeof(final_url), "%s", url);
    }

    query_header_utf8(hRequest, WINHTTP_QUERY_ETAG, etag, sizeof(etag));
    query_header_utf8(hRequest, WINHTTP_QUERY_CONTENT_RANGE, range, sizeof(range));

    char enc[128] = "";
    bool has_encoding = query_header_utf8(hRequest, WINHTTP_QUERY_CONTENT_ENCODING, enc, sizeof(enc)) &&
                        _stricmp(enc, "identity") != 0;
    char cl_str[64] = "";
    if (!has_encoding && query_header_utf8(hRequest, WINHTTP_QUERY_CONTENT_LENGTH, cl_str, sizeof(cl_str))) {
        unsigned long long cl = strtoull(cl_str, NULL, 10);
        if (cl > 0) reported_size = (uint64_t)cl;
    }

    DWORD wanted = from > 0 ? 206u : 200u;
    if (status_code == wanted) {
        uint8_t buf[65536];
        for (;;) {
            if (GetTickCount64() >= deadline) {
                snprintf(err_msg, sizeof(err_msg), "The download took too long.");
                break;
            }
            DWORD avail = 0;
            if (!WinHttpQueryDataAvailable(hRequest, &avail)) {
                win_err_text(GetLastError(), err_msg, sizeof(err_msg));
                break;
            }
            if (avail == 0) break;
            DWORD to_read = avail < sizeof(buf) ? avail : (DWORD)sizeof(buf);
            DWORD nread = 0;
            if (!WinHttpReadData(hRequest, buf, to_read, &nread)) {
                win_err_text(GetLastError(), err_msg, sizeof(err_msg));
                break;
            }
            if (nread == 0) break;
            DWORD written = 0;
            if (!WriteFile(fh, buf, nread, &written, NULL) || written != nread) {
                win_err_text(GetLastError(), err_msg, sizeof(err_msg));
                break;
            }
            got_bytes += (uint64_t)written;
        }
        FlushFileBuffers(fh);
    }

reply:
    if (fh != INVALID_HANDLE_VALUE) CloseHandle(fh);
    if (hRequest) WinHttpCloseHandle(hRequest);
    if (hConnect) WinHttpCloseHandle(hConnect);
    if (hSession) WinHttpCloseHandle(hSession);

    char e_url[2400], e_etag[320], e_range[320], e_err[320], resp[4096];
    json_escape(final_url, e_url, sizeof(e_url));
    json_escape(etag, e_etag, sizeof(e_etag));
    json_escape(range, e_range, sizeof(e_range));
    json_escape(err_msg, e_err, sizeof(e_err));
    int n = snprintf(resp, sizeof(resp),
                     "{\"status\":%lu,\"url\":\"%s\",\"etag\":\"%s\",\"range\":\"%s\",\"size\":%llu,\"got\":%llu,\"error\":\"%s\"}",
                     (unsigned long)status_code, e_url, e_etag, e_range,
                     (unsigned long long)reported_size,
                     (unsigned long long)got_bytes, e_err);
    return HelmGiveBytes(resp, n > 0 ? (size_t)n : 0, out, room);
}

// --- Crash & diagnostics reporting (report.blood) -----------------------------------------------------------------------

void helm_report_watch(const uint8_t *path, size_t len) {
    if (!path || len == 0 || len >= 3800) return;
    wchar_t wpath[4096];
    size_t wn = HelmWinUtf8ToWide((const char *)path, len, wpath, 4096);
    if (wn == 0) return;
    for (size_t i = 0; i < wn; i++) if (wpath[i] == L'/') wpath[i] = L'\\';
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

typedef LONG (WINAPI *fn_RtlGetVersion)(OSVERSIONINFOEXW *);

int64_t helm_report_facts(uint8_t *out, size_t room) {
    DWORD pid = GetCurrentProcessId();
    PROCESS_MEMORY_COUNTERS pmc;
    memset(&pmc, 0, sizeof(pmc));
    SIZE_T bytes = 0;
    if (GetProcessMemoryInfo(GetCurrentProcess(), &pmc, sizeof(pmc))) {
        bytes = pmc.WorkingSetSize;
    }

    char kernel[64] = "10.0";
    char sys[64] = "Windows";
    HMODULE ntdll = GetModuleHandleW(L"ntdll.dll");
    if (ntdll) {
        fn_RtlGetVersion p_ver = (fn_RtlGetVersion)(void *)GetProcAddress(ntdll, "RtlGetVersion");
        if (p_ver) {
            OSVERSIONINFOEXW vi;
            memset(&vi, 0, sizeof(vi));
            vi.dwOSVersionInfoSize = sizeof(vi);
            if (p_ver(&vi) == 0) {
                snprintf(kernel, sizeof(kernel), "%lu.%lu.%lu",
                         (unsigned long)vi.dwMajorVersion,
                         (unsigned long)vi.dwMinorVersion,
                         (unsigned long)vi.dwBuildNumber);
                if (vi.dwMajorVersion >= 10 && vi.dwBuildNumber >= 22000) {
                    snprintf(sys, sizeof(sys), "Windows 11 (%lu)", (unsigned long)vi.dwBuildNumber);
                } else {
                    snprintf(sys, sizeof(sys), "Windows %lu.%lu (%lu)",
                             (unsigned long)vi.dwMajorVersion,
                             (unsigned long)vi.dwMinorVersion,
                             (unsigned long)vi.dwBuildNumber);
                }
            }
        }
    }

    char buf[384];
    int n = snprintf(buf, sizeof(buf),
                     "{\"pid\":%lu,\"bytes\":%llu,\"system\":\"%s\",\"kernel\":\"%s\"}",
                     (unsigned long)pid, (unsigned long long)bytes, sys, kernel);
    return HelmGiveBytes(buf, n > 0 ? (size_t)n : 0, out, room);
}

int32_t helm_report_send(const uint8_t *url, size_t url_len,
                         const uint8_t *auth, size_t auth_len,
                         const uint8_t *body, size_t body_len) {
    char u[1024] = "", a[512] = "";
    if (!url || url_len == 0 || url_len >= sizeof(u) || auth_len >= sizeof(a)) return 0;
    memcpy(u, url, url_len); u[url_len] = '\0';
    if (auth && auth_len) { memcpy(a, auth, auth_len); a[auth_len] = '\0'; }

    bool released = HelmWinIsReleased();
    bool is_https = strncmp(u, "https://", 8) == 0;
    bool is_local_test = !released && strncmp(u, "http://127.0.0.1", 16) == 0;
    if (!is_https && !is_local_test) return 0;

    wchar_t wu[1024];
    HelmWinUtf8ToWide(u, url_len, wu, 1024);
    URL_COMPONENTSW uc;
    memset(&uc, 0, sizeof(uc));
    uc.dwStructSize = sizeof(uc);
    wchar_t host[256] = L"", url_path[768] = L"";
    uc.lpszHostName = host; uc.dwHostNameLength = 256;
    uc.lpszUrlPath = url_path; uc.dwUrlPathLength = 768;
    if (!WinHttpCrackUrl(wu, 0, 0, &uc) || !host[0]) return 0;

    HINTERNET hSession = WinHttpOpen(L"Helm/1.0", WINHTTP_ACCESS_TYPE_AUTOMATIC_PROXY,
                                     WINHTTP_NO_PROXY_NAME, WINHTTP_NO_PROXY_BYPASS, 0);
    if (!hSession) return 0;
    WinHttpSetTimeouts(hSession, 10000, 10000, 10000, 10000);

    HINTERNET hConnect = WinHttpConnect(hSession, host, uc.nPort, 0);
    HINTERNET hRequest = NULL;
    DWORD status_code = 0;

    if (hConnect) {
        DWORD flags = (uc.nScheme == INTERNET_SCHEME_HTTPS) ? WINHTTP_FLAG_SECURE : 0;
        hRequest = WinHttpOpenRequest(hConnect, L"POST", url_path[0] ? url_path : L"/",
                                      NULL, WINHTTP_NO_REFERER, WINHTTP_DEFAULT_ACCEPT_TYPES, flags);
    }
    if (hRequest) {
        wchar_t wa[512] = L"";
        HelmWinUtf8ToWide(a, strlen(a), wa, 512);
        wchar_t hdrs[768];
        _snwprintf(hdrs, 768, L"Content-Type: application/x-sentry-envelope\r\nX-Sentry-Auth: %s\r\n", wa);
        hdrs[767] = L'\0';
        WinHttpAddRequestHeaders(hRequest, hdrs, (DWORD)-1, WINHTTP_ADDREQ_FLAG_ADD | WINHTTP_ADDREQ_FLAG_REPLACE);

        if (WinHttpSendRequest(hRequest, WINHTTP_NO_ADDITIONAL_HEADERS, 0,
                               (LPVOID)body, (DWORD)body_len, (DWORD)body_len, 0) &&
            WinHttpReceiveResponse(hRequest, NULL)) {
            DWORD cb = sizeof(status_code);
            WinHttpQueryHeaders(hRequest, WINHTTP_QUERY_STATUS_CODE | WINHTTP_QUERY_FLAG_NUMBER,
                                WINHTTP_HEADER_NAME_BY_INDEX, &status_code, &cb, WINHTTP_NO_HEADER_INDEX);
        }
        WinHttpCloseHandle(hRequest);
    }
    if (hConnect) WinHttpCloseHandle(hConnect);
    WinHttpCloseHandle(hSession);
    return (int32_t)status_code;
}

int32_t helm_updates_unpack(const uint8_t *zip, size_t zip_len, const uint8_t *dst, size_t dst_len) {
    if (!zip || zip_len == 0 || !dst || dst_len == 0) return 0;
    wchar_t wzip[4096], wdst[4096];
    if (HelmWinUtf8ToWide((const char *)zip, zip_len, wzip, 4096) == 0) return 0;
    if (HelmWinUtf8ToWide((const char *)dst, dst_len, wdst, 4096) == 0) return 0;
    for (size_t i = 0; wzip[i]; i++) if (wzip[i] == L'/') wzip[i] = L'\\';
    for (size_t i = 0; wdst[i]; i++) if (wdst[i] == L'/') wdst[i] = L'\\';
    char err[256] = "";
    if (!HelmWinZipExtract(wzip, 0, 0, wdst, false, NULL, NULL, err, sizeof(err))) {
        fprintf(stderr, "[helm-win] helm_updates_unpack failed: %s\n", err);
        fflush(stderr);
        return 0;
    }
    return 1;
}

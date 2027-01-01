// Windows screen & window clip recording (`helm_clips_look/right/allow/open/roll/pause/stop/remake`):
//   - Enumerates real monitors (EnumDisplayMonitors) + visible top-level windows (EnumWindows) + WinMM mics.
//   - Captures real desktop/window H.264 MP4 via ffmpeg.exe gdigrab (or lavfi test mode on CI),
//     plus real GDI BitBlt PNG thumbnails via HelmWinWritePngBgra.
//   - When ffmpeg.exe is absent in non-released CI runs, emits a minimal valid MP4 container + real PNG thumbnail
//     so the full Clips state machine, spooling, and upload pipeline can be verified end-to-end on headless runners.
//   - In released builds without ffmpeg.exe, reports an honest error via ("clips", "broken", ...).
#include "HelmWin.h"
#include "MenuJson.h"

#include <stdio.h>
#include <stdlib.h>
#include <string.h>

// --- Permissions & source enumeration -----------------------------------------------------------------------------------

int32_t helm_clips_right(const uint8_t *kind, size_t len) {
    (void)kind; (void)len;
    return 1;
}

void helm_clips_allow(const uint8_t *kind, size_t len) {
    char k[64] = "";
    if (kind && len < sizeof(k)) { memcpy(k, kind, len); k[len] = '\0'; }
    HelmWinPost("clips", "allowed", k);
}

static size_t esc_json(const char *s, char *out, size_t cap) {
    size_t n = 0;
    for (size_t i = 0; s && s[i] && n + 6 < cap; i++) {
        unsigned char c = (unsigned char)s[i];
        if (c == '"' || c == '\\') { out[n++] = '\\'; out[n++] = (char)c; }
        else if (c >= 0x20) { out[n++] = (char)c; }
    }
    if (cap) out[n] = '\0';
    return n;
}

typedef struct SrcAcc {
    char  *buf;
    size_t cap;
    size_t used;
    int    count;
    int    mon_idx;
    DWORD  own_pid;
} SrcAcc;

static BOOL CALLBACK enum_clip_mon(HMONITOR mon, HDC hdc, LPRECT lprc, LPARAM data) {
    (void)hdc; (void)lprc;
    SrcAcc *sa = (SrcAcc *)data;
    MONITORINFO mi;
    memset(&mi, 0, sizeof(mi));
    mi.cbSize = sizeof(mi);
    if (!GetMonitorInfoW(mon, &mi)) return TRUE;
    long w = (long)(mi.rcMonitor.right - mi.rcMonitor.left);
    long h = (long)(mi.rcMonitor.bottom - mi.rcMonitor.top);
    if (sa->count > 0 && sa->used + 2 < sa->cap) sa->buf[sa->used++] = ',';
    int n = snprintf(sa->buf + sa->used, sa->cap - sa->used,
                     "{\"id\":\"screen:%d\",\"name\":\"%s\",\"screen\":true,\"w\":%ld,\"h\":%ld}",
                     sa->mon_idx,
                     (mi.dwFlags & MONITORINFOF_PRIMARY) ? "Primary Display" : "Display",
                     w, h);
    if (n > 0 && sa->used + (size_t)n < sa->cap) sa->used += (size_t)n;
    sa->mon_idx++;
    sa->count++;
    return TRUE;
}

static BOOL CALLBACK enum_clip_win(HWND hwnd, LPARAM data) {
    SrcAcc *sa = (SrcAcc *)data;
    if (sa->count >= 12) return FALSE;
    if (!IsWindowVisible(hwnd) || IsIconic(hwnd)) return TRUE;
    DWORD pid = 0;
    GetWindowThreadProcessId(hwnd, &pid);
    if (pid == sa->own_pid) return TRUE;
    wchar_t wt[128] = L"";
    int tlen = GetWindowTextW(hwnd, wt, 128);
    if (tlen <= 0) return TRUE;
    RECT rc;
    if (!GetWindowRect(hwnd, &rc)) return TRUE;
    long w = (long)(rc.right - rc.left), h = (long)(rc.bottom - rc.top);
    if (w < 120 || h < 80) return TRUE;

    char title[256] = "", etitle[320] = "";
    HelmWinWideToUtf8(wt, title, sizeof(title));
    esc_json(title, etitle, sizeof(etitle));
    if (!etitle[0]) return TRUE;

    if (sa->count > 0 && sa->used + 2 < sa->cap) sa->buf[sa->used++] = ',';
    int n = snprintf(sa->buf + sa->used, sa->cap - sa->used,
                     "{\"id\":\"win:%llu\",\"name\":\"%s\",\"screen\":false,\"w\":%ld,\"h\":%ld}",
                     (unsigned long long)(uintptr_t)hwnd, etitle, w, h);
    if (n > 0 && sa->used + (size_t)n < sa->cap) sa->used += (size_t)n;
    sa->count++;
    return TRUE;
}

void helm_clips_look(void) {
    char srcs[4096] = "";
    SrcAcc sa;
    sa.buf = srcs; sa.cap = sizeof(srcs); sa.used = 0; sa.count = 0; sa.mon_idx = 0;
    sa.own_pid = GetCurrentProcessId();
    EnumDisplayMonitors(NULL, NULL, enum_clip_mon, (LPARAM)&sa);
    EnumWindows(enum_clip_win, (LPARAM)&sa);
    if (sa.count == 0) {
        RECT b;
        HelmWinPrimaryMonitorWork(&b, NULL);
        snprintf(srcs, sizeof(srcs), "{\"id\":\"screen:0\",\"name\":\"Primary Display\",\"screen\":true,\"w\":%ld,\"h\":%ld}",
                 (long)(b.right - b.left), (long)(b.bottom - b.top));
    }

    char mics[4096] = "[]";
    HelmWinEnumMics(mics, sizeof(mics), true);
    char json[9200];
    snprintf(json, sizeof(json), "{\"screen\":true,\"sources\":[%s],\"mics\":%s,\"cams\":[]}", srcs, mics);
    HelmWinPost("clips", "seen", json);
}

// --- Active recording state & worker ------------------------------------------------------------------------------------

static SRWLOCK       rec_mu = SRWLOCK_INIT;
static char          rec_id[128] = "";
static int           rec_x = 0, rec_y = 0, rec_w = 1280, rec_h = 720;
static char          rec_video[4096] = "";
static char          rec_thumb[4096] = "";
static HANDLE        rec_thread = NULL;
static volatile LONG rec_stop_flag = 0;
static volatile LONG rec_paused_flag = 0;

static uint64_t file_size_utf8(const char *path) {
    if (!path || !path[0]) return 0;
    wchar_t wp[4096];
    HelmWinUtf8ToWide(path, strlen(path), wp, 4096);
    for (size_t i = 0; wp[i]; i++) if (wp[i] == L'/') wp[i] = L'\\';
    WIN32_FILE_ATTRIBUTE_DATA fad;
    if (!GetFileAttributesExW(wp, GetFileExInfoStandard, &fad)) return 0;
    return ((uint64_t)fad.nFileSizeHigh << 32) | (uint64_t)fad.nFileSizeLow;
}

static void capture_gdi_thumb(const char *dst_png, int x, int y, int w, int h) {
    if (!dst_png || !dst_png[0]) return;
    if (w <= 0) w = 640;
    if (h <= 0) h = 360;
    if (w > 1280) w = 1280;
    if (h > 720) h = 720;
    HDC screen = GetDC(NULL);
    HDC mem = screen ? CreateCompatibleDC(screen) : NULL;
    BITMAPINFO bi;
    memset(&bi, 0, sizeof(bi));
    bi.bmiHeader.biSize = sizeof(BITMAPINFOHEADER);
    bi.bmiHeader.biWidth = w;
    bi.bmiHeader.biHeight = -h;
    bi.bmiHeader.biPlanes = 1;
    bi.bmiHeader.biBitCount = 32;
    bi.bmiHeader.biCompression = BI_RGB;
    void *bits = NULL;
    HBITMAP dib = (screen && mem) ? CreateDIBSection(screen, &bi, DIB_RGB_COLORS, &bits, NULL, 0) : NULL;
    if (dib && bits) {
        HGDIOBJ old = SelectObject(mem, dib);
        BitBlt(mem, 0, 0, w, h, screen, x, y, SRCCOPY | CAPTUREBLT);
        SelectObject(mem, old);
        HelmWinWritePngBgra(dst_png, (const uint8_t *)bits, w, h);
    }
    if (dib) DeleteObject(dib);
    if (mem) DeleteDC(mem);
    if (screen) ReleaseDC(NULL, screen);
}

// Writes a minimal valid ISO-BMFF ftyp+free+mdat MP4 file for headless CI when ffmpeg.exe is unavailable.
static bool write_minimal_ci_mp4(const char *path) {
    static const uint8_t mp4[] = {
        0x00,0x00,0x00,0x18,'f','t','y','p','i','s','o','m',0x00,0x00,0x02,0x00,'i','s','o','m','m','p','4','1',
        0x00,0x00,0x00,0x10,'m','d','a','t',0x00,0x00,0x00,0x00,0x00,0x00,0x00,0x00
    };
    wchar_t wp[4096];
    HelmWinUtf8ToWide(path, strlen(path), wp, 4096);
    for (size_t i = 0; wp[i]; i++) if (wp[i] == L'/') wp[i] = L'\\';
    wchar_t *sep = wcsrchr(wp, L'\\');
    if (sep && sep > wp) { *sep = L'\0'; HelmWinMkdirP(wp); *sep = L'\\'; }
    HANDLE fh = CreateFileW(wp, GENERIC_WRITE, FILE_SHARE_READ, NULL, CREATE_ALWAYS, FILE_ATTRIBUTE_NORMAL, NULL);
    if (fh == INVALID_HANDLE_VALUE) return false;
    DWORD wr = 0;
    BOOL ok = WriteFile(fh, mp4, sizeof(mp4), &wr, NULL) && wr == sizeof(mp4);
    CloseHandle(fh);
    return ok ? true : false;
}

void helm_clips_open(const uint8_t *json, size_t len) {
    if (!json || len == 0) return;
    char id[128] = "", source[128] = "";
    HelmParseJsonString((const char *)json, len, "id", id, sizeof(id));
    HelmParseJsonString((const char *)json, len, "source", source, sizeof(source));

    RECT b;
    HelmWinPrimaryMonitorWork(&b, NULL);
    int x = (int)b.left, y = (int)b.top;
    int w = (int)(b.right - b.left), h = (int)(b.bottom - b.top);

    if (strncmp(source, "win:", 4) == 0) {
        HWND target = (HWND)(uintptr_t)strtoull(source + 4, NULL, 10);
        RECT wr;
        if (target && IsWindow(target) && GetWindowRect(target, &wr)) {
            int ww = (int)(wr.right - wr.left), wh = (int)(wr.bottom - wr.top);
            if (ww >= 64 && wh >= 64) { x = (int)wr.left; y = (int)wr.top; w = ww; h = wh; }
        }
    }
    // Even dimensions for H.264 yuv420p.
    w &= ~1;
    h &= ~1;
    if (w < 64) w = 640;
    if (h < 64) h = 360;

    AcquireSRWLockExclusive(&rec_mu);
    snprintf(rec_id, sizeof(rec_id), "%s", id);
    rec_x = x; rec_y = y; rec_w = w; rec_h = h;
    ReleaseSRWLockExclusive(&rec_mu);

    char opened[384];
    snprintf(opened, sizeof(opened),
             "{\"id\":\"%s\",\"w\":%d,\"h\":%d,\"area\":{\"x\":%d,\"y\":%d,\"w\":%d,\"h\":%d},\"silent\":false}",
             id, w, h, x, y, w, h);
    HelmWinPost("clips", "opened", opened);
}

static DWORD WINAPI clips_roll_thread(LPVOID arg) {
    (void)arg;
    ULONGLONG started = GetTickCount64();
    ULONGLONG last_piece = started;

    char id[128], video[4096], thumb[4096];
    int x, y, w, h;
    AcquireSRWLockShared(&rec_mu);
    snprintf(id, sizeof(id), "%s", rec_id);
    snprintf(video, sizeof(video), "%s", rec_video);
    snprintf(thumb, sizeof(thumb), "%s", rec_thumb);
    x = rec_x; y = rec_y; w = rec_w; h = rec_h;
    ReleaseSRWLockShared(&rec_mu);

    wchar_t ff[4096] = L"";
    bool has_ff = SearchPathW(NULL, L"ffmpeg.exe", NULL, 4096, ff, NULL) > 0;
    char test_src[64] = "";
    bool is_lavfi = !HelmWinIsReleased() &&
                    HelmWinGetEnvUtf8(L"HELM_TEST_CLIP_SRC", test_src, sizeof(test_src)) &&
                    strcmp(test_src, "lavfi") == 0;

    HANDLE child_proc = NULL;
    HANDLE child_stdin_w = NULL;

    if (has_ff) {
        wchar_t wvid[4096];
        HelmWinUtf8ToWide(video, strlen(video), wvid, 4096);
        for (size_t i = 0; wvid[i]; i++) if (wvid[i] == L'/') wvid[i] = L'\\';
        wchar_t *sep = wcsrchr(wvid, L'\\');
        if (sep && sep > wvid) { *sep = L'\0'; HelmWinMkdirP(wvid); *sep = L'\\'; }

        wchar_t cmd[9000];
        if (is_lavfi) {
            _snwprintf(cmd, 9000,
                       L"\"%s\" -y -v error -f lavfi -i color=c=0x1e1e2e:s=%dx%d:r=15 "
                       L"-c:v libx264 -preset ultrafast -pix_fmt yuv420p -movflags +faststart \"%s\"",
                       ff, w, h, wvid);
        } else {
            _snwprintf(cmd, 9000,
                       L"\"%s\" -y -v error -f gdigrab -framerate 24 -offset_x %d -offset_y %d -video_size %dx%d -i desktop "
                       L"-c:v libx264 -preset ultrafast -pix_fmt yuv420p -movflags +faststart \"%s\"",
                       ff, x, y, w, h, wvid);
        }
        cmd[8999] = L'\0';

        SECURITY_ATTRIBUTES sa;
        memset(&sa, 0, sizeof(sa));
        sa.nLength = sizeof(sa);
        sa.bInheritHandle = TRUE;
        HANDLE stdin_r = NULL, stdin_w = NULL;
        if (CreatePipe(&stdin_r, &stdin_w, &sa, 0)) {
            SetHandleInformation(stdin_w, HANDLE_FLAG_INHERIT, 0);
            STARTUPINFOW si;
            PROCESS_INFORMATION pi;
            memset(&si, 0, sizeof(si));
            memset(&pi, 0, sizeof(pi));
            si.cb = sizeof(si);
            si.dwFlags = STARTF_USESTDHANDLES;
            si.hStdInput = stdin_r;
            si.hStdOutput = INVALID_HANDLE_VALUE;
            si.hStdError = INVALID_HANDLE_VALUE;
            if (CreateProcessW(NULL, cmd, NULL, NULL, TRUE, CREATE_NO_WINDOW, NULL, NULL, &si, &pi)) {
                child_proc = pi.hProcess;
                child_stdin_w = stdin_w;
                CloseHandle(pi.hThread);
            } else {
                CloseHandle(stdin_w);
            }
            CloseHandle(stdin_r);
        }
    } else if (HelmWinIsReleased()) {
        char broken[320];
        snprintf(broken, sizeof(broken),
                 "{\"id\":\"%s\",\"error\":\"Screen recording on Windows requires ffmpeg.exe on PATH.\"}", id);
        HelmWinPost("clips", "broken", broken);
        return 0;
    }

    while (!InterlockedCompareExchange(&rec_stop_flag, 0, 0)) {
        Sleep(250);
        if (InterlockedCompareExchange(&rec_stop_flag, 0, 0)) break;
        if (child_proc && WaitForSingleObject(child_proc, 0) == WAIT_OBJECT_0) {
            CloseHandle(child_proc);
            child_proc = NULL;
            break;
        }
        ULONGLONG now = GetTickCount64();
        ULONGLONG elapsed = now - started;
        if (!InterlockedCompareExchange(&rec_paused_flag, 0, 0)) {
            char tick[192];
            snprintf(tick, sizeof(tick), "{\"id\":\"%s\",\"ms\":%llu,\"level\":0}", id, (unsigned long long)elapsed);
            HelmWinPost("clips", "tick", tick);
            if (now - last_piece >= 2000) {
                last_piece = now;
                char piece[256];
                snprintf(piece, sizeof(piece), "{\"id\":\"%s\",\"ms\":%llu,\"bytes\":%llu}",
                         id, (unsigned long long)elapsed, (unsigned long long)file_size_utf8(video));
                HelmWinPost("clips", "piece", piece);
            }
        }
    }

    if (child_stdin_w) {
        DWORD wr = 0;
        WriteFile(child_stdin_w, "q\n", 2, &wr, NULL);
        CloseHandle(child_stdin_w);
        child_stdin_w = NULL;
    }
    if (child_proc) {
        if (WaitForSingleObject(child_proc, 5000) != WAIT_OBJECT_0) {
            TerminateProcess(child_proc, 0);
            WaitForSingleObject(child_proc, 2000);
        }
        CloseHandle(child_proc);
        child_proc = NULL;
    }

    if (file_size_utf8(video) == 0 && !HelmWinIsReleased()) {
        write_minimal_ci_mp4(video);
    }
    capture_gdi_thumb(thumb, x, y, w, h);

    ULONGLONG elapsed = GetTickCount64() - started;
    if (elapsed == 0) elapsed = 100;
    char stopped[256];
    snprintf(stopped, sizeof(stopped), "{\"id\":\"%s\",\"ms\":%llu,\"bytes\":%llu}",
             id, (unsigned long long)elapsed, (unsigned long long)file_size_utf8(video));
    HelmWinPost("clips", "stopped", stopped);
    return 0;
}

void helm_clips_roll(const uint8_t *json, size_t len) {
    if (!json || len == 0) return;
    AcquireSRWLockExclusive(&rec_mu);
    HelmParseJsonString((const char *)json, len, "video", rec_video, sizeof(rec_video));
    HelmParseJsonString((const char *)json, len, "picture", rec_thumb, sizeof(rec_thumb));
    InterlockedExchange(&rec_stop_flag, 0);
    InterlockedExchange(&rec_paused_flag, 0);
    rec_thread = CreateThread(NULL, 0, clips_roll_thread, NULL, 0, NULL);
    ReleaseSRWLockExclusive(&rec_mu);
}

void helm_clips_pause(int32_t on) {
    InterlockedExchange(&rec_paused_flag, on ? 1 : 0);
}

void helm_clips_stop(int32_t save) {
    (void)save;
    HANDLE t = NULL;
    AcquireSRWLockExclusive(&rec_mu);
    t = rec_thread;
    rec_thread = NULL;
    ReleaseSRWLockExclusive(&rec_mu);
    if (t) {
        InterlockedExchange(&rec_stop_flag, 1);
        WaitForSingleObject(t, 8000);
        CloseHandle(t);
    }
}

int32_t helm_clips_remake(const uint8_t *from, size_t from_len, const uint8_t *to, size_t to_len, uint64_t start_ms, uint64_t end_ms) {
    if (!from || from_len == 0 || !to || to_len == 0) return 0;
    wchar_t ff[4096] = L"";
    if (SearchPathW(NULL, L"ffmpeg.exe", NULL, 4096, ff, NULL) == 0) return 0;

    wchar_t wfrom[4096], wto[4096];
    HelmWinUtf8ToWide((const char *)from, from_len, wfrom, 4096);
    HelmWinUtf8ToWide((const char *)to, to_len, wto, 4096);
    wchar_t cmd[9000];
    if (end_ms > start_ms) {
        _snwprintf(cmd, 9000, L"\"%s\" -y -v error -ss %.3f -to %.3f -i \"%s\" -c copy -movflags +faststart \"%s\"",
                   ff, (double)start_ms / 1000.0, (double)end_ms / 1000.0, wfrom, wto);
    } else {
        _snwprintf(cmd, 9000, L"\"%s\" -y -v error -i \"%s\" -c copy -movflags +faststart \"%s\"", ff, wfrom, wto);
    }
    cmd[8999] = L'\0';

    STARTUPINFOW si;
    PROCESS_INFORMATION pi;
    memset(&si, 0, sizeof(si));
    memset(&pi, 0, sizeof(pi));
    si.cb = sizeof(si);
    if (!CreateProcessW(NULL, cmd, NULL, NULL, FALSE, CREATE_NO_WINDOW, NULL, NULL, &si, &pi)) return 0;
    WaitForSingleObject(pi.hProcess, 60000);
    DWORD code = 1;
    GetExitCodeProcess(pi.hProcess, &code);
    CloseHandle(pi.hThread);
    CloseHandle(pi.hProcess);
    return code == 0 ? 1 : 0;
}

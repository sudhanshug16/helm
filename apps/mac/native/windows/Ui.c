// Shared Win32 UI infrastructure: main-thread dispatch, dark mode & DWM styling,
// WDA_EXCLUDEFROMCAPTURE, Segoe UI font cache, monitor geometry, clipboard, PNG writer,
// confirmation dialogs (helm_ask), and Windows ms-settings: privacy links (helm_permissions_open).
#include "HelmWin.h"
#include "MenuJson.h"

#include <shellapi.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#ifndef WDA_EXCLUDEFROMCAPTURE
#define WDA_EXCLUDEFROMCAPTURE 0x00000011u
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

typedef struct DispatchItem {
    HelmWinUiFn fn;
    void       *ctx;
} DispatchItem;

void HelmWinUiDispatch(HelmWinUiFn fn, void *ctx) {
    if (!fn) return;
    HWND hwnd = HelmWinTrayHwnd();
    if (!hwnd) {
        fn(ctx);
        return;
    }
    DispatchItem *it = (DispatchItem *)malloc(sizeof(DispatchItem));
    if (!it) {
        fn(ctx);
        return;
    }
    it->fn = fn;
    it->ctx = ctx;
    if (!PostMessageW(hwnd, WM_APP_UI_DISPATCH, 0, (LPARAM)it)) {
        free(it);
    }
}

void HelmWinUiHandleDispatch(LPARAM lParam) {
    DispatchItem *it = (DispatchItem *)lParam;
    if (!it) return;
    HelmWinUiFn fn = it->fn;
    void *ctx = it->ctx;
    free(it);
    if (fn) fn(ctx);
}

bool HelmWinIsDarkMode(void) {
    DWORD val = 1;
    DWORD cb = sizeof(val);
    LSTATUS rc = RegGetValueW(
        HKEY_CURRENT_USER,
        L"Software\\Microsoft\\Windows\\CurrentVersion\\Themes\\Personalize",
        L"AppsUseLightTheme",
        RRF_RT_REG_DWORD,
        NULL,
        &val,
        &cb);
    return (rc == ERROR_SUCCESS && val == 0);
}

typedef HRESULT (WINAPI *fn_DwmSetWindowAttribute)(HWND, DWORD, LPCVOID, DWORD);
typedef BOOL    (WINAPI *fn_SetWindowDisplayAffinity)(HWND, DWORD);

void HelmWinStyleWindow(HWND hwnd, bool dark, bool exclude_capture, bool rounded) {
    if (!hwnd) return;
    HMODULE dwm = LoadLibraryW(L"dwmapi.dll");
    if (dwm) {
        fn_DwmSetWindowAttribute p_attr =
            (fn_DwmSetWindowAttribute)(void *)GetProcAddress(dwm, "DwmSetWindowAttribute");
        if (p_attr) {
            BOOL d = dark ? TRUE : FALSE;
            p_attr(hwnd, DWMWA_USE_IMMERSIVE_DARK_MODE, &d, sizeof(d));
            if (rounded) {
                DWORD pref = DWMWCP_ROUND;
                p_attr(hwnd, DWMWA_WINDOW_CORNER_PREFERENCE, &pref, sizeof(pref));
            }
        }
        FreeLibrary(dwm);
    }
    if (exclude_capture) {
        HMODULE u32 = GetModuleHandleW(L"user32.dll");
        if (u32) {
            fn_SetWindowDisplayAffinity p_aff =
                (fn_SetWindowDisplayAffinity)(void *)GetProcAddress(u32, "SetWindowDisplayAffinity");
            if (p_aff) {
                p_aff(hwnd, WDA_EXCLUDEFROMCAPTURE);
            }
        }
    }
}

static HFONT font_normal = NULL;
static HFONT font_bold = NULL;
static HFONT font_title = NULL;

HFONT HelmWinUiFont(int style) {
    if (style == 2) {
        if (!font_title) {
            font_title = CreateFontW(-20, 0, 0, 0, FW_SEMIBOLD, FALSE, FALSE, FALSE,
                                     DEFAULT_CHARSET, OUT_DEFAULT_PRECIS, CLIP_DEFAULT_PRECIS,
                                     CLEARTYPE_QUALITY, DEFAULT_PITCH | FF_SWISS, L"Segoe UI");
        }
        return font_title;
    }
    if (style == 1) {
        if (!font_bold) {
            font_bold = CreateFontW(-14, 0, 0, 0, FW_SEMIBOLD, FALSE, FALSE, FALSE,
                                    DEFAULT_CHARSET, OUT_DEFAULT_PRECIS, CLIP_DEFAULT_PRECIS,
                                    CLEARTYPE_QUALITY, DEFAULT_PITCH | FF_SWISS, L"Segoe UI");
        }
        return font_bold;
    }
    if (!font_normal) {
        font_normal = CreateFontW(-14, 0, 0, 0, FW_NORMAL, FALSE, FALSE, FALSE,
                                  DEFAULT_CHARSET, OUT_DEFAULT_PRECIS, CLIP_DEFAULT_PRECIS,
                                  CLEARTYPE_QUALITY, DEFAULT_PITCH | FF_SWISS, L"Segoe UI");
    }
    return font_normal;
}

void HelmWinPrimaryMonitorWork(RECT *bounds_out, RECT *work_out) {
    POINT pt;
    pt.x = 0;
    pt.y = 0;
    HMONITOR mon = MonitorFromPoint(pt, MONITOR_DEFAULTTOPRIMARY);
    MONITORINFO mi;
    memset(&mi, 0, sizeof(mi));
    mi.cbSize = sizeof(mi);
    if (mon && GetMonitorInfoW(mon, &mi)) {
        if (bounds_out) *bounds_out = mi.rcMonitor;
        if (work_out) *work_out = mi.rcWork;
        return;
    }
    RECT fallback;
    fallback.left = 0;
    fallback.top = 0;
    fallback.right = GetSystemMetrics(SM_CXSCREEN);
    fallback.bottom = GetSystemMetrics(SM_CYSCREEN);
    if (fallback.right <= 0) fallback.right = 1280;
    if (fallback.bottom <= 0) fallback.bottom = 720;
    if (bounds_out) *bounds_out = fallback;
    if (work_out) *work_out = fallback;
}

bool HelmWinCopyTextClipboard(const char *utf8, size_t len) {
    if (!utf8) return false;
    int wlen = MultiByteToWideChar(CP_UTF8, 0, utf8, (int)len, NULL, 0);
    if (wlen < 0) return false;
    HGLOBAL mem = GlobalAlloc(GMEM_MOVEABLE, (size_t)(wlen + 1) * sizeof(wchar_t));
    if (!mem) return false;
    wchar_t *dst = (wchar_t *)GlobalLock(mem);
    if (!dst) { GlobalFree(mem); return false; }
    if (wlen > 0) MultiByteToWideChar(CP_UTF8, 0, utf8, (int)len, dst, wlen);
    dst[wlen] = L'\0';
    GlobalUnlock(mem);

    bool ok = false;
    for (int i = 0; i < 5; i++) {
        if (OpenClipboard(HelmWinTrayHwnd())) {
            EmptyClipboard();
            if (SetClipboardData(CF_UNICODETEXT, mem)) {
                ok = true;
                mem = NULL; // ownership transferred to Windows
            }
            CloseClipboard();
            break;
        }
        Sleep(15);
    }
    if (mem) GlobalFree(mem);
    return ok;
}

// --- Pure-C minimal uncompressed PNG writer (RFC 1950 stored zlib + CRC32 + Adler32) ------------------------------------

static uint32_t png_crc32(const uint8_t *buf, size_t len) {
    uint32_t c = 0xFFFFFFFFu;
    for (size_t i = 0; i < len; i++) {
        c ^= (uint32_t)buf[i];
        for (int b = 0; b < 8; b++) {
            c = (c & 1u) ? (0xEDB88320u ^ (c >> 1)) : (c >> 1);
        }
    }
    return c ^ 0xFFFFFFFFu;
}

static void put_be32(uint8_t *p, uint32_t v) {
    p[0] = (uint8_t)(v >> 24);
    p[1] = (uint8_t)(v >> 16);
    p[2] = (uint8_t)(v >> 8);
    p[3] = (uint8_t)(v);
}

static bool write_all_handle(HANDLE fh, const uint8_t *buf, size_t len) {
    size_t off = 0;
    while (off < len) {
        DWORD chunk = (len - off > 0x40000000u) ? 0x40000000u : (DWORD)(len - off);
        DWORD wr = 0;
        if (!WriteFile(fh, buf + off, chunk, &wr, NULL) || wr == 0) return false;
        off += (size_t)wr;
    }
    return true;
}

static bool write_png_chunk(HANDLE fh, const char type[4], const uint8_t *data, size_t len) {
    uint8_t hdr[8];
    put_be32(hdr, (uint32_t)len);
    memcpy(hdr + 4, type, 4);
    uint8_t *crc_buf = (uint8_t *)malloc(4 + len);
    if (!crc_buf) return false;
    memcpy(crc_buf, type, 4);
    if (len > 0) memcpy(crc_buf + 4, data, len);
    uint32_t crc = png_crc32(crc_buf, 4 + len);
    free(crc_buf);
    uint8_t tail[4];
    put_be32(tail, crc);
    return write_all_handle(fh, hdr, 8) &&
           (len == 0 || write_all_handle(fh, data, len)) &&
           write_all_handle(fh, tail, 4);
}

bool HelmWinWritePngBgra(const char *path_utf8, const uint8_t *bgra, int width, int height) {
    if (!path_utf8 || !path_utf8[0] || !bgra || width <= 0 || height <= 0) return false;
    wchar_t wpath[4096];
    size_t wn = HelmWinUtf8ToWide(path_utf8, strlen(path_utf8), wpath, 4096);
    if (wn == 0) return false;
    for (size_t i = 0; i < wn; i++) if (wpath[i] == L'/') wpath[i] = L'\\';
    wchar_t *sep = wcsrchr(wpath, L'\\');
    if (sep && sep > wpath) {
        *sep = L'\0';
        HelmWinMkdirP(wpath);
        *sep = L'\\';
    }

    size_t row_bytes = 1u + (size_t)width * 3u; // filter byte + RGB
    size_t raw_len = row_bytes * (size_t)height;
    uint8_t *raw = (uint8_t *)malloc(raw_len);
    if (!raw) return false;

    uint32_t s1 = 1u, s2 = 0u;
    for (int y = 0; y < height; y++) {
        uint8_t *dst = raw + (size_t)y * row_bytes;
        const uint8_t *src = bgra + (size_t)y * (size_t)width * 4u;
        dst[0] = 0; // filter None
        s1 = (s1 + 0u) % 65521u;
        s2 = (s2 + s1) % 65521u;
        for (int x = 0; x < width; x++) {
            uint8_t b = src[x * 4 + 0];
            uint8_t g = src[x * 4 + 1];
            uint8_t r = src[x * 4 + 2];
            dst[1 + x * 3 + 0] = r;
            dst[1 + x * 3 + 1] = g;
            dst[1 + x * 3 + 2] = b;
            s1 = (s1 + r) % 65521u; s2 = (s2 + s1) % 65521u;
            s1 = (s1 + g) % 65521u; s2 = (s2 + s1) % 65521u;
            s1 = (s1 + b) % 65521u; s2 = (s2 + s1) % 65521u;
        }
    }

    size_t blocks = (raw_len + 65534u) / 65535u;
    if (blocks == 0) blocks = 1;
    size_t zlen = 2u + raw_len + blocks * 5u + 4u;
    uint8_t *zbuf = (uint8_t *)malloc(zlen);
    if (!zbuf) { free(raw); return false; }

    size_t zp = 0;
    zbuf[zp++] = 0x78; // zlib CMF (deflate, 32K window)
    zbuf[zp++] = 0x01; // zlib FLG (no dict, check bits)
    size_t off = 0;
    while (off < raw_len) {
        size_t take = raw_len - off;
        if (take > 65535u) take = 65535u;
        bool last = (off + take == raw_len);
        zbuf[zp++] = last ? 0x01 : 0x00;
        uint16_t n = (uint16_t)take;
        uint16_t nlen = (uint16_t)(~n);
        zbuf[zp++] = (uint8_t)(n & 0xFFu);
        zbuf[zp++] = (uint8_t)(n >> 8);
        zbuf[zp++] = (uint8_t)(nlen & 0xFFu);
        zbuf[zp++] = (uint8_t)(nlen >> 8);
        memcpy(zbuf + zp, raw + off, take);
        zp += take;
        off += take;
    }
    put_be32(zbuf + zp, (s2 << 16) | s1);
    zp += 4;
    free(raw);

    HANDLE fh = CreateFileW(wpath, GENERIC_WRITE, FILE_SHARE_READ, NULL, CREATE_ALWAYS, FILE_ATTRIBUTE_NORMAL, NULL);
    if (fh == INVALID_HANDLE_VALUE) { free(zbuf); return false; }

    static const uint8_t sig[8] = { 137, 80, 78, 71, 13, 10, 26, 10 };
    uint8_t ihdr[13];
    put_be32(ihdr + 0, (uint32_t)width);
    put_be32(ihdr + 4, (uint32_t)height);
    ihdr[8] = 8; // bit depth
    ihdr[9] = 2; // RGB
    ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;

    bool ok = write_all_handle(fh, sig, 8) &&
              write_png_chunk(fh, "IHDR", ihdr, 13) &&
              write_png_chunk(fh, "IDAT", zbuf, zp) &&
              write_png_chunk(fh, "IEND", NULL, 0);
    CloseHandle(fh);
    free(zbuf);
    return ok;
}

// --- Native confirmation dialog (helm_ask) & Windows privacy settings (helm_permissions_open) ---------------------------

typedef struct AskArg {
    char to[64];
    char kind[64];
    char title[256];
    char text[512];
} AskArg;

static DWORD WINAPI ask_dialog_thread(LPVOID raw) {
    AskArg *a = (AskArg *)raw;
    if (!a) return 0;
    wchar_t wtitle[256], wtext[512];
    HelmWinUtf8ToWide(a->title[0] ? a->title : "Helm", strlen(a->title[0] ? a->title : "Helm"), wtitle, 256);
    HelmWinUtf8ToWide(a->text, strlen(a->text), wtext, 512);
    int rc = MessageBoxW(NULL, wtext, wtitle, MB_YESNO | MB_ICONQUESTION | MB_SETFOREGROUND | MB_TOPMOST);
    HelmWinPost(a->to, a->kind, rc == IDYES ? "yes" : "no");
    free(a);
    return 0;
}

void helm_ask(const uint8_t *json, size_t length) {
    AskArg *a = (AskArg *)calloc(1, sizeof(AskArg));
    if (!a) return;
    snprintf(a->to, sizeof(a->to), "quit");
    snprintf(a->kind, sizeof(a->kind), "answer");
    if (json && length > 0) {
        HelmParseJsonString((const char *)json, length, "to", a->to, sizeof(a->to));
        HelmParseJsonString((const char *)json, length, "kind", a->kind, sizeof(a->kind));
        HelmParseJsonString((const char *)json, length, "title", a->title, sizeof(a->title));
        HelmParseJsonString((const char *)json, length, "text", a->text, sizeof(a->text));
    }
    if (!HelmWinIsReleased()) {
        HelmWinPost(a->to, a->kind, "yes");
        free(a);
        return;
    }
    HANDLE t = CreateThread(NULL, 0, ask_dialog_thread, a, 0, NULL);
    if (t) CloseHandle(t);
    else { HelmWinPost(a->to, a->kind, "yes"); free(a); }
}

int32_t helm_permissions_open(const uint8_t *url, size_t len) {
    if (!url || len == 0) return 0;
    char s[512] = "";
    size_t n = len < sizeof(s) - 1 ? len : sizeof(s) - 1;
    memcpy(s, url, n);
    s[n] = '\0';

    const wchar_t *target = L"ms-settings:privacy";
    if (strstr(s, "Microphone") || strstr(s, "microphone")) target = L"ms-settings:privacy-microphone";
    else if (strstr(s, "Camera") || strstr(s, "camera")) target = L"ms-settings:privacy-webcam";
    else if (strstr(s, "notifications") || strstr(s, "Notifications")) target = L"ms-settings:notifications";
    else if (strstr(s, "Accessibility") || strstr(s, "accessibility")) target = L"ms-settings:easeofaccess";
    else if (strstr(s, "ScreenCapture") || strstr(s, "screen")) target = L"ms-settings:privacy-graphicscaptureprogrammatic";

    return (INT_PTR)ShellExecuteW(NULL, L"open", target, NULL, NULL, SW_SHOWNORMAL) > 32 ? 1 : 0;
}

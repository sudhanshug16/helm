// Shared Win32 UI infrastructure: Windows 11 Fluent palette & owner-drawn rounded controls,
// PerMonitorV2 DPI scaling, DWM dark mode / rounded corners / Mica backdrop, WDA_EXCLUDEFROMCAPTURE,
// MSAA/UIA accessible names (IAccPropServices), PNG screenshot capture, clipboard, helm_ask, and ms-settings:.
#ifndef COBJMACROS
#define COBJMACROS
#endif
#include "HelmWin.h"
#include "MenuJson.h"

#include <oleacc.h>
#include <objbase.h>
#include <shellapi.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#ifndef LOAD_LIBRARY_SEARCH_SYSTEM32
#define LOAD_LIBRARY_SEARCH_SYSTEM32 0x00000800
#endif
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
#ifndef DWMWA_SYSTEMBACKDROP_TYPE
#define DWMWA_SYSTEMBACKDROP_TYPE 38
#endif
#ifndef DWMSBT_MAINWINDOW
#define DWMSBT_MAINWINDOW 2
#endif
#ifndef PW_RENDERFULLCONTENT
#define PW_RENDERFULLCONTENT 0x00000002u
#endif

static volatile LONG g_dark_override = -1; // -1 = system, 0 = light, 1 = dark
static volatile LONG g_dpi_override = 0;   // 0 = system, else test DPI (96/144/192)

typedef struct DispatchItem {
    HelmWinUiFn fn;
    void       *ctx;
} DispatchItem;

void HelmWinUiDispatch(HelmWinUiFn fn, void *ctx) {
    if (!fn) return;
    HWND hwnd = HelmWinTrayHwnd();
    if (!hwnd) return;
    DispatchItem *it = (DispatchItem *)malloc(sizeof(DispatchItem));
    if (!it) return;
    it->fn = fn;
    it->ctx = ctx;
    if (!PostMessageW(hwnd, WM_APP_UI_DISPATCH, 0, (LPARAM)it)) free(it);
}

void HelmWinUiHandleDispatch(LPARAM lParam) {
    DispatchItem *it = (DispatchItem *)lParam;
    if (!it) return;
    HelmWinUiFn fn = it->fn;
    void *ctx = it->ctx;
    free(it);
    if (fn) fn(ctx);
}

void HelmWinSetDarkOverride(int mode) { InterlockedExchange(&g_dark_override, mode); }
void HelmWinSetDpiOverride(int dpi) { InterlockedExchange(&g_dpi_override, dpi); }

bool HelmWinIsDarkMode(void) {
    LONG ov = InterlockedCompareExchange(&g_dark_override, 0, 0);
    if (ov == 0) return false;
    if (ov == 1) return true;
    DWORD val = 1, cb = sizeof(val);
    LSTATUS rc = RegGetValueW(
        HKEY_CURRENT_USER,
        L"Software\\Microsoft\\Windows\\CurrentVersion\\Themes\\Personalize",
        L"AppsUseLightTheme", RRF_RT_REG_DWORD, NULL, &val, &cb);
    return (rc == ERROR_SUCCESS && val == 0);
}

void HelmWinGetTheme(HelmWinTheme *out, bool force_dark) {
    bool dark = force_dark ? true : HelmWinIsDarkMode();
    out->dark = dark;
    if (dark) {
        out->bg          = RGB(32, 32, 32);    // #202020 Win11 Dark Mica
        out->card        = RGB(43, 43, 43);    // #2B2B2B Elevated card
        out->surface     = RGB(38, 38, 38);    // #262626 Input surface
        out->border      = RGB(64, 64, 64);    // #404040 Hairline stroke
        out->text        = RGB(243, 243, 243); // #F3F3F3 Primary ink
        out->muted       = RGB(170, 170, 170); // #AAAAAA Secondary ink
        out->accent      = RGB(96, 205, 255);  // #60CDFF Win11 Dark Accent
        out->accent_text = RGB(16, 16, 16);
        out->sel_bg      = RGB(52, 64, 78);
        out->btn_bg      = RGB(50, 50, 50);
        out->btn_hover   = RGB(62, 62, 62);
        out->btn_border  = RGB(74, 74, 74);
        out->danger      = RGB(255, 153, 164);
        out->success     = RGB(108, 203, 95);
    } else {
        out->bg          = RGB(243, 243, 243); // #F3F3F3 Win11 Light Mica
        out->card        = RGB(255, 255, 255); // #FFFFFF Card
        out->surface     = RGB(251, 251, 251); // #FBFBFB Input
        out->border      = RGB(224, 224, 224); // #E0E0E0 Hairline stroke
        out->text        = RGB(27, 27, 27);    // #1B1B1B Primary ink
        out->muted       = RGB(96, 96, 96);    // #606060 Secondary ink
        out->accent      = RGB(0, 103, 192);   // #0067C0 Win11 Light Accent
        out->accent_text = RGB(255, 255, 255);
        out->sel_bg      = RGB(232, 242, 252);
        out->btn_bg      = RGB(251, 251, 251);
        out->btn_hover   = RGB(240, 240, 240);
        out->btn_border  = RGB(209, 209, 209);
        out->danger      = RGB(196, 43, 28);
        out->success     = RGB(15, 123, 15);
    }
}

typedef HRESULT (WINAPI *fn_DwmSetWindowAttribute)(HWND, DWORD, LPCVOID, DWORD);
typedef BOOL    (WINAPI *fn_SetWindowDisplayAffinity)(HWND, DWORD);
typedef UINT    (WINAPI *fn_GetDpiForWindow)(HWND);

int HelmWinDpiForHwnd(HWND hwnd) {
    LONG ov = InterlockedCompareExchange(&g_dpi_override, 0, 0);
    if (ov >= 72) return (int)ov;
    HMODULE u32 = GetModuleHandleW(L"user32.dll");
    if (u32 && hwnd) {
        fn_GetDpiForWindow fn = (fn_GetDpiForWindow)(void *)GetProcAddress(u32, "GetDpiForWindow");
        if (fn) {
            UINT d = fn(hwnd);
            if (d >= 72) return (int)d;
        }
    }
    return 96;
}

int HelmWinScale(int px, int dpi) {
    return MulDiv(px, dpi >= 72 ? dpi : 96, 96);
}

void HelmWinStyleWindow(HWND hwnd, bool dark, bool exclude_capture, bool rounded) {
    if (!hwnd) return;
    // LR_SHARED reuses one cached HICON handle rather than allocating a new USER handle on every call.
    HICON ico = (HICON)LoadImageW(GetModuleHandleW(NULL), MAKEINTRESOURCEW(1), IMAGE_ICON, 32, 32, LR_DEFAULTCOLOR | LR_SHARED);
    if (ico) {
        SendMessageW(hwnd, WM_SETICON, ICON_BIG, (LPARAM)ico);
        SendMessageW(hwnd, WM_SETICON, ICON_SMALL, (LPARAM)ico);
    }
    HMODULE dwm = LoadLibraryExW(L"dwmapi.dll", NULL, LOAD_LIBRARY_SEARCH_SYSTEM32);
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
            DWORD backdrop = DWMSBT_MAINWINDOW;
            p_attr(hwnd, DWMWA_SYSTEMBACKDROP_TYPE, &backdrop, sizeof(backdrop));
        }
        FreeLibrary(dwm);
    }
    if (exclude_capture) {
        HMODULE u32 = GetModuleHandleW(L"user32.dll");
        if (u32) {
            fn_SetWindowDisplayAffinity p_aff =
                (fn_SetWindowDisplayAffinity)(void *)GetProcAddress(u32, "SetWindowDisplayAffinity");
            if (p_aff) p_aff(hwnd, WDA_EXCLUDEFROMCAPTURE);
        }
    }
}

// Per-DPI font cache (4 styles: 0=body 14px, 1=semibold 14px, 2=title 20px, 3=small 12px) x 4 DPI buckets.
typedef struct FontSlot {
    int   dpi;
    HFONT f[4];
} FontSlot;
static FontSlot g_fonts[4];

HFONT HelmWinUiFontDpi(int style, int dpi) {
    if (style < 0 || style > 3) style = 0;
    if (dpi < 72) dpi = 96;
    int slot = -1;
    for (int i = 0; i < 4; i++) {
        if (g_fonts[i].dpi == dpi) { slot = i; break; }
        if (g_fonts[i].dpi == 0 && slot < 0) slot = i;
    }
    if (slot < 0) slot = 0;
    if (g_fonts[slot].dpi != dpi) {
        for (int k = 0; k < 4; k++) {
            if (g_fonts[slot].f[k]) { DeleteObject(g_fonts[slot].f[k]); g_fonts[slot].f[k] = NULL; }
        }
        g_fonts[slot].dpi = dpi;
    }
    if (!g_fonts[slot].f[style]) {
        int px = (style == 2) ? 20 : (style == 3) ? 12 : 14;
        int weight = (style == 1 || style == 2) ? FW_SEMIBOLD : FW_NORMAL;
        const wchar_t *face = (style == 2) ? L"Segoe UI Variable Display" : L"Segoe UI";
        g_fonts[slot].f[style] = CreateFontW(
            -HelmWinScale(px, dpi), 0, 0, 0, weight, FALSE, FALSE, FALSE,
            DEFAULT_CHARSET, OUT_DEFAULT_PRECIS, CLIP_DEFAULT_PRECIS,
            CLEARTYPE_QUALITY, DEFAULT_PITCH | FF_SWISS, face);
    }
    return g_fonts[slot].f[style];
}

HFONT HelmWinUiFont(int style) { return HelmWinUiFontDpi(style, 96); }

void HelmWinUiCleanup(void) {
    for (int i = 0; i < 4; i++) {
        for (int k = 0; k < 4; k++) {
            if (g_fonts[i].f[k]) {
                DeleteObject(g_fonts[i].f[k]);
                g_fonts[i].f[k] = NULL;
            }
        }
        g_fonts[i].dpi = 0;
    }
}

// --- Windows 11 Fluent GDI drawing helpers ------------------------------------------------------------------------------

void HelmWinFillRoundRect(HDC hdc, RECT rc, int radius, COLORREF fill, COLORREF border) {
    HBRUSH br = CreateSolidBrush(fill);
    HPEN pen = CreatePen(PS_SOLID, 1, border);
    HGDIOBJ ob = SelectObject(hdc, br);
    HGDIOBJ op = SelectObject(hdc, pen);
    RoundRect(hdc, rc.left, rc.top, rc.right, rc.bottom, radius, radius);
    SelectObject(hdc, op);
    SelectObject(hdc, ob);
    DeleteObject(pen);
    DeleteObject(br);
}

void HelmWinDrawFluentButton(const DRAWITEMSTRUCT *dis, const HelmWinTheme *th, int dpi, bool primary) {
    if (!dis || !th) return;
    HDC hdc = dis->hDC;
    RECT rc = dis->rcItem;
    bool disabled = (dis->itemState & ODS_DISABLED) != 0;
    bool pressed  = (dis->itemState & ODS_SELECTED) != 0;
    bool focused  = (dis->itemState & ODS_FOCUS) != 0;

    // Paint parent background behind rounded corners.
    HBRUSH bgb = CreateSolidBrush(th->bg);
    FillRect(hdc, &rc, bgb);
    DeleteObject(bgb);

    COLORREF fill = primary ? th->accent : th->btn_bg;
    COLORREF bdr  = primary ? th->accent : th->btn_border;
    COLORREF ink  = primary ? th->accent_text : th->text;
    if (disabled) {
        fill = th->surface;
        bdr  = th->border;
        ink  = th->muted;
    } else if (pressed) {
        fill = primary ? (th->dark ? RGB(72, 185, 235) : RGB(0, 86, 162)) : th->btn_hover;
    }

    int rad = HelmWinScale(8, dpi);
    HelmWinFillRoundRect(hdc, rc, rad, fill, bdr);

    if (focused && !disabled) {
        RECT fr = rc;
        InflateRect(&fr, -HelmWinScale(2, dpi), -HelmWinScale(2, dpi));
        HPEN fpen = CreatePen(PS_SOLID, HelmWinScale(2, dpi), primary ? th->accent_text : th->accent);
        HGDIOBJ ob = SelectObject(hdc, GetStockObject(NULL_BRUSH));
        HGDIOBJ op = SelectObject(hdc, fpen);
        RoundRect(hdc, fr.left, fr.top, fr.right, fr.bottom, rad - 2, rad - 2);
        SelectObject(hdc, op);
        SelectObject(hdc, ob);
        DeleteObject(fpen);
    }

    wchar_t text[256] = L"";
    GetWindowTextW(dis->hwndItem, text, 256);
    HFONT f = HelmWinUiFontDpi(primary ? 1 : 0, dpi);
    HGDIOBJ of = SelectObject(hdc, f);
    SetBkMode(hdc, TRANSPARENT);
    SetTextColor(hdc, ink);
    RECT trc = rc;
    int hpad = HelmWinScale(10, dpi);
    if (trc.right - trc.left >= HelmWinScale(48, dpi)) {
        trc.left += hpad;
        trc.right -= hpad;
    }
    DrawTextW(hdc, text, -1, &trc, DT_CENTER | DT_VCENTER | DT_SINGLELINE | DT_END_ELLIPSIS);
    SelectObject(hdc, of);
}

// Sets UIA / MSAA accessible name on a Win32 control via IAccPropServices (read by Narrator, NVDA, UIA).
void HelmWinSetAccessibleName(HWND hwnd, const wchar_t *name) {
    if (!hwnd || !name || !name[0]) return;
    static const CLSID HELM_CLSID_AccPropServices = {
        0xb5f8350b, 0x0548, 0x48b1, { 0xa6, 0xee, 0x88, 0xbd, 0x00, 0xb4, 0xa5, 0xe7 }
    };
    static const IID HELM_IID_IAccPropServices = {
        0x6e26e776, 0x04f0, 0x495d, { 0x80, 0xe4, 0x33, 0x30, 0x35, 0x2e, 0x31, 0x69 }
    };
    static const GUID PROP_ACC_NAME = {
        0x608d3df1, 0x8128, 0x4aa7, { 0xa4, 0x28, 0xf5, 0x5e, 0x49, 0x26, 0x72, 0x91 }
    };
    IAccPropServices *aps = NULL;
    if (SUCCEEDED(CoCreateInstance(&HELM_CLSID_AccPropServices, NULL, CLSCTX_INPROC_SERVER, &HELM_IID_IAccPropServices, (void **)&aps)) && aps) {
        IAccPropServices_SetHwndPropStr(aps, hwnd, OBJID_CLIENT, CHILDID_SELF, PROP_ACC_NAME, name);
        IAccPropServices_Release(aps);
    }
}

bool HelmWinIsDialogHwnd(HWND hwnd) {
    if (!hwnd) return false;
    HWND root = GetAncestor(hwnd, GA_ROOT);
    if (!root) return false;
    wchar_t cls[64] = L"";
    if (GetClassNameW(root, cls, 64) <= 0) return false;
    return wcscmp(cls, L"HelmSetupWindow") == 0 ||
           wcscmp(cls, L"HelmClipsPanel") == 0 ||
           wcscmp(cls, L"HelmPointComposer") == 0;
}

void HelmWinPrimaryMonitorWork(RECT *bounds_out, RECT *work_out) {
    POINT pt = { 0, 0 };
    HMONITOR mon = MonitorFromPoint(pt, MONITOR_DEFAULTTOPRIMARY);
    MONITORINFO mi;
    memset(&mi, 0, sizeof(mi));
    mi.cbSize = sizeof(mi);
    if (mon && GetMonitorInfoW(mon, &mi)) {
        if (bounds_out) *bounds_out = mi.rcMonitor;
        if (work_out) *work_out = mi.rcWork;
        return;
    }
    RECT fallback = { 0, 0, GetSystemMetrics(SM_CXSCREEN), GetSystemMetrics(SM_CYSCREEN) };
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
            if (SetClipboardData(CF_UNICODETEXT, mem)) { ok = true; mem = NULL; }
            CloseClipboard();
            break;
        }
        Sleep(15);
    }
    if (mem) GlobalFree(mem);
    return ok;
}

// --- Pure-C minimal uncompressed PNG writer & HWND screenshot capture ---------------------------------------------------

static uint32_t png_crc32(const uint8_t *buf, size_t len) {
    uint32_t c = 0xFFFFFFFFu;
    for (size_t i = 0; i < len; i++) {
        c ^= (uint32_t)buf[i];
        for (int b = 0; b < 8; b++) c = (c & 1u) ? (0xEDB88320u ^ (c >> 1)) : (c >> 1);
    }
    return c ^ 0xFFFFFFFFu;
}
static void put_be32(uint8_t *p, uint32_t v) {
    p[0] = (uint8_t)(v >> 24); p[1] = (uint8_t)(v >> 16);
    p[2] = (uint8_t)(v >> 8);  p[3] = (uint8_t)(v);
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
    return write_all_handle(fh, hdr, 8) && (len == 0 || write_all_handle(fh, data, len)) && write_all_handle(fh, tail, 4);
}

bool HelmWinWritePngBgra(const char *path_utf8, const uint8_t *bgra, int width, int height) {
    if (!path_utf8 || !path_utf8[0] || !bgra || width <= 0 || height <= 0 || width > 8192 || height > 8192) return false;
    wchar_t wpath[4096];
    size_t wn = HelmWinUtf8ToWide(path_utf8, strlen(path_utf8), wpath, 4096);
    if (wn == 0) return false;
    for (size_t i = 0; i < wn; i++) if (wpath[i] == L'/') wpath[i] = L'\\';
    wchar_t *sep = wcsrchr(wpath, L'\\');
    if (sep && sep > wpath) { *sep = L'\0'; HelmWinMkdirP(wpath); *sep = L'\\'; }

    size_t row_bytes = 1u + (size_t)width * 3u;
    size_t raw_len = row_bytes * (size_t)height;
    uint8_t *raw = (uint8_t *)malloc(raw_len);
    if (!raw) return false;

    uint32_t s1 = 1u, s2 = 0u;
    for (int y = 0; y < height; y++) {
        uint8_t *dst = raw + (size_t)y * row_bytes;
        const uint8_t *src = bgra + (size_t)y * (size_t)width * 4u;
        dst[0] = 0;
        s1 = (s1 + 0u) % 65521u; s2 = (s2 + s1) % 65521u;
        for (int x = 0; x < width; x++) {
            uint8_t b = src[x * 4 + 0], g = src[x * 4 + 1], r = src[x * 4 + 2];
            dst[1 + x * 3 + 0] = r; dst[1 + x * 3 + 1] = g; dst[1 + x * 3 + 2] = b;
            s1 = (s1 + r) % 65521u; s2 = (s2 + s1) % 65521u;
            s1 = (s1 + g) % 65521u; s2 = (s2 + s1) % 65521u;
            s1 = (s1 + b) % 65521u; s2 = (s2 + s1) % 65521u;
        }
    }

    size_t blocks = (raw_len + 65534u) / 65535u;
    if (blocks == 0) blocks = 1;
    size_t zlen = 2u + raw_len + blocks * 5u + 4u;
    if (zlen < 11u || zlen < raw_len) { free(raw); return false; }
    uint8_t *zbuf = (uint8_t *)malloc(zlen);
    if (!zbuf) { free(raw); return false; }

    size_t zp = 0;
    zbuf[zp++] = 0x78; zbuf[zp++] = 0x01;
    size_t off = 0;
    while (off < raw_len) {
        size_t take = raw_len - off;
        if (take > 65535u) take = 65535u;
        bool last = (off + take == raw_len);
        zbuf[zp++] = last ? 0x01 : 0x00;
        uint16_t n = (uint16_t)take, nlen = (uint16_t)(~n);
        zbuf[zp++] = (uint8_t)(n & 0xFFu); zbuf[zp++] = (uint8_t)(n >> 8);
        zbuf[zp++] = (uint8_t)(nlen & 0xFFu); zbuf[zp++] = (uint8_t)(nlen >> 8);
        memcpy(zbuf + zp, raw + off, take);
        zp += take; off += take;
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
    ihdr[8] = 8; ihdr[9] = 2; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;

    bool ok = write_all_handle(fh, sig, 8) &&
              write_png_chunk(fh, "IHDR", ihdr, 13) &&
              write_png_chunk(fh, "IDAT", zbuf, zp) &&
              write_png_chunk(fh, "IEND", NULL, 0);
    CloseHandle(fh);
    free(zbuf);
    return ok;
}

typedef HRESULT (WINAPI *fn_DwmFlush)(void);

static void flush_dwm_and_paint(HWND hwnd) {
    if (hwnd && IsWindow(hwnd)) {
        RedrawWindow(hwnd, NULL, NULL,
                     RDW_ERASE | RDW_FRAME | RDW_INVALIDATE | RDW_ALLCHILDREN | RDW_UPDATENOW);
    }
    MSG m;
    for (int i = 0; i < 64 && PeekMessageW(&m, NULL, WM_PAINT, WM_PAINT, PM_REMOVE); i++) {
        DispatchMessageW(&m);
    }
    HMODULE dwm = LoadLibraryExW(L"dwmapi.dll", NULL, LOAD_LIBRARY_SEARCH_SYSTEM32);
    if (dwm) {
        fn_DwmFlush p_flush = (fn_DwmFlush)(void *)GetProcAddress(dwm, "DwmFlush");
        if (p_flush) { p_flush(); p_flush(); }
        FreeLibrary(dwm);
    }
}

typedef BOOL (WINAPI *fn_GetWindowDisplayAffinity)(HWND, DWORD *);

bool HelmWinCaptureHwndPng(HWND hwnd, const char *path_utf8) {
    // Lifting WDA_EXCLUDEFROMCAPTURE is strictly forbidden in release builds.
    if (HelmWinIsReleased()) return false;
    if (!hwnd || !IsWindow(hwnd) || !IsWindowVisible(hwnd)) return false;

    // Windows excludes WDA_EXCLUDEFROMCAPTURE windows from PrintWindow (rendering them solid black).
    // Temporarily lift affinity during test-only screenshot capture, then restore immediately.
    DWORD saved_aff = 0;
    fn_SetWindowDisplayAffinity p_set_aff = NULL;
    HMODULE u32 = GetModuleHandleW(L"user32.dll");
    if (u32) {
        fn_GetWindowDisplayAffinity p_get_aff =
            (fn_GetWindowDisplayAffinity)(void *)GetProcAddress(u32, "GetWindowDisplayAffinity");
        p_set_aff = (fn_SetWindowDisplayAffinity)(void *)GetProcAddress(u32, "SetWindowDisplayAffinity");
        if (p_get_aff && p_set_aff && p_get_aff(hwnd, &saved_aff) && saved_aff != 0) {
            p_set_aff(hwnd, 0);
        } else {
            saved_aff = 0;
        }
    }

    flush_dwm_and_paint(hwnd);
    Sleep(80);
    flush_dwm_and_paint(hwnd);

    RECT rc;
    bool ok = false;
    if (GetWindowRect(hwnd, &rc)) {
        int w = (int)(rc.right - rc.left), h = (int)(rc.bottom - rc.top);
        if (w > 0 && h > 0 && w <= 4096 && h <= 4096) {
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
                if (!PrintWindow(hwnd, mem, PW_RENDERFULLCONTENT)) {
                    PrintWindow(hwnd, mem, 0);
                }
                SelectObject(mem, old);
                ok = HelmWinWritePngBgra(path_utf8, (const uint8_t *)bits, w, h);
            }
            if (dib) DeleteObject(dib);
            if (mem) DeleteDC(mem);
            if (screen) ReleaseDC(NULL, screen);
        }
    }

    if (saved_aff != 0 && p_set_aff) {
        p_set_aff(hwnd, saved_aff);
    }
    return ok;
}

// Test-only screenshot capture helper invoked via HELM_COPYDATA_DRAW ("<theme>|<dpi>|<prefix>|<folder>").
// Example: "dark|96|dark-100|C:\temp\shots" or "light|144|light-150|C:\temp\shots".
typedef struct DrawReq { char spec[2048]; } DrawReq;

static void draw_request_ui(void *raw) {
    DrawReq *r = (DrawReq *)raw;
    if (!r) return;
    char theme[32] = "system", dpi_s[16] = "0", prefix[64] = "win", folder[1800] = "";
    const char *p = r->spec;
    const char *p1 = strchr(p, '|');
    if (p1) {
        size_t n = (size_t)(p1 - p); if (n >= sizeof(theme)) n = sizeof(theme) - 1;
        memcpy(theme, p, n); theme[n] = '\0';
        const char *p2 = strchr(p1 + 1, '|');
        if (p2) {
            n = (size_t)(p2 - (p1 + 1)); if (n >= sizeof(dpi_s)) n = sizeof(dpi_s) - 1;
            memcpy(dpi_s, p1 + 1, n); dpi_s[n] = '\0';
            const char *p3 = strchr(p2 + 1, '|');
            if (p3) {
                n = (size_t)(p3 - (p2 + 1)); if (n >= sizeof(prefix)) n = sizeof(prefix) - 1;
                memcpy(prefix, p2 + 1, n); prefix[n] = '\0';
                snprintf(folder, sizeof(folder), "%s", p3 + 1);
            }
        }
    } else {
        snprintf(folder, sizeof(folder), "%s", p);
    }

    if (strcmp(theme, "dark") == 0) HelmWinSetDarkOverride(1);
    else if (strcmp(theme, "light") == 0) HelmWinSetDarkOverride(0);
    else HelmWinSetDarkOverride(-1);

    int dpi = atoi(dpi_s);
    HelmWinSetDpiOverride(dpi >= 72 ? dpi : 0);

    HelmWinSetupRefreshTheme();
    HelmWinSearchRefreshTheme();
    HelmWinPointRefreshTheme();
    HelmWinPillsRefreshTheme();

    if (folder[0]) {
        static const struct { const wchar_t *cls; const char *name; } TARGETS[] = {
            { L"HelmSetupWindow",   "setup" },
            { L"HelmSearchWindow",  "search" },
            { L"HelmPointComposer", "ask-helm" },
            { L"HelmDictationPill", "dictation-pill" },
            { L"HelmClipsPanel",    "clips-panel" },
            { L"HelmClipsPill",     "clips-pill" },
        };
        DWORD own = GetCurrentProcessId();
        for (size_t i = 0; i < sizeof(TARGETS) / sizeof(TARGETS[0]); i++) {
            HWND w = FindWindowW(TARGETS[i].cls, NULL);
            if (!w || !IsWindowVisible(w)) continue;
            DWORD pid = 0;
            GetWindowThreadProcessId(w, &pid);
            if (pid != own) continue;
            char out[2400];
            snprintf(out, sizeof(out), "%s\\%s-%s.png", folder, prefix, TARGETS[i].name);
            HelmWinCaptureHwndPng(w, out);
        }
    }

    free(r);
}

void HelmWinDrawRequest(const char *spec_utf8) {
    if (!spec_utf8 || !spec_utf8[0] || HelmWinIsReleased()) return;
    DrawReq *r = (DrawReq *)calloc(1, sizeof(DrawReq));
    if (!r) return;
    snprintf(r->spec, sizeof(r->spec), "%s", spec_utf8);
    HelmWinUiDispatch(draw_request_ui, r);
}

// --- Native confirmation dialog (helm_ask) & Windows privacy settings (helm_permissions_open) ---------------------------

typedef struct AskArg { char to[64]; char kind[64]; char title[256]; char text[512]; } AskArg;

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
    if (json && length > 0 && length <= 65536) {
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
    memcpy(s, url, n); s[n] = '\0';

    const wchar_t *target = L"ms-settings:privacy";
    if (strstr(s, "Microphone") || strstr(s, "microphone")) target = L"ms-settings:privacy-microphone";
    else if (strstr(s, "Camera") || strstr(s, "camera")) target = L"ms-settings:privacy-webcam";
    else if (strstr(s, "notifications") || strstr(s, "Notifications")) target = L"ms-settings:notifications";
    else if (strstr(s, "Accessibility") || strstr(s, "accessibility")) target = L"ms-settings:easeofaccess";
    else if (strstr(s, "ScreenCapture") || strstr(s, "screen")) target = L"ms-settings:privacy-graphicscaptureprogrammatic";

    return (INT_PTR)ShellExecuteW(NULL, L"open", target, NULL, NULL, SW_SHOWNORMAL) > 32 ? 1 : 0;
}

// Native Win32 Ask Helm composer (`HelmPointComposer`), full-screen selection overlay (`HelmPointOverlay`,
// excluded from capture via WDA_EXCLUDEFROMCAPTURE), active-window/hit inspection, and GDI BitBlt PNG capture.
#include "HelmWin.h"
#include "MenuJson.h"

#include <bcrypt.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#define IDC_PT_CTX   4001
#define IDC_PT_DROP  4002
#define IDC_PT_PICK  4003
#define IDC_PT_CLOSE 4004
#define IDC_PT_EDIT  4005
#define IDC_PT_MIC   4006
#define IDC_PT_ASK   4007
#define IDC_PT_ERR   4008
#define IDC_PT_OPEN  4009

static const wchar_t *PT_CLASS = L"HelmPointComposer";
static const wchar_t *MK_CLASS = L"HelmPointOverlay";

static HWND    pt_hwnd = NULL;
static HWND    pt_ctx = NULL;
static HWND    pt_drop = NULL;
static HWND    pt_pick = NULL;
static HWND    pt_edit = NULL;
static HWND    pt_mic = NULL;
static HWND    pt_ask = NULL;
static HWND    pt_err = NULL;
static HWND    pt_open = NULL;
static WNDPROC pt_orig_edit = NULL;
static bool    pt_class_reg = false;

static HWND    mk_hwnd = NULL;
static bool    mk_class_reg = false;
static bool    mk_fixed = false;
static RECT    mk_box = { 0, 0, 0, 0 };
static bool    mk_dragging = false;
static POINT   mk_start = { 0, 0 };
static POINT   mk_cur = { 0, 0 };
static int     mk_vx = 0, mk_vy = 0;

static void pt_send_question(void) {
    if (!pt_edit) return;
    wchar_t wbuf[2048] = L"";
    GetWindowTextW(pt_edit, wbuf, 2048);
    char utf8[4096] = "";
    HelmWinWideToUtf8(wbuf, utf8, sizeof(utf8));
    if (utf8[0]) HelmWinPost("point", "ask", utf8);
}

static LRESULT CALLBACK pt_edit_proc(HWND hwnd, UINT msg, WPARAM wParam, LPARAM lParam) {
    if (msg == WM_KEYDOWN) {
        if (wParam == VK_ESCAPE) { HelmWinPost("point", "close", ""); return 0; }
        if (wParam == VK_RETURN) { pt_send_question(); return 0; }
    }
    return CallWindowProcW(pt_orig_edit, hwnd, msg, wParam, lParam);
}

static LRESULT CALLBACK pt_wndproc(HWND hwnd, UINT msg, WPARAM wParam, LPARAM lParam) {
    switch (msg) {
        case WM_COMMAND:
            if (HIWORD(wParam) == BN_CLICKED) {
                switch (LOWORD(wParam)) {
                    case IDC_PT_DROP:  HelmWinPost("point", "drop", ""); break;
                    case IDC_PT_PICK:  HelmWinPost("point", "point", ""); break;
                    case IDC_PT_CLOSE: HelmWinPost("point", "close", ""); break;
                    case IDC_PT_MIC:   HelmWinPost("point", "mic", ""); break;
                    case IDC_PT_ASK:   pt_send_question(); break;
                    case IDC_PT_OPEN:  HelmWinPost("point", "open", ""); break;
                    default: break;
                }
            }
            return 0;
        case WM_CLOSE:
            if (mk_hwnd && IsWindowVisible(mk_hwnd)) HelmWinPost("point", "cancel", "");
            HelmWinPost("point", "close", "");
            return 0;
        default:
            return DefWindowProcW(hwnd, msg, wParam, lParam);
    }
}

static void ensure_pt_window(void) {
    if (pt_hwnd && IsWindow(pt_hwnd)) return;
    HINSTANCE inst = GetModuleHandleW(NULL);
    if (!pt_class_reg) {
        WNDCLASSEXW wc;
        memset(&wc, 0, sizeof(wc));
        wc.cbSize = sizeof(wc);
        wc.lpfnWndProc = pt_wndproc;
        wc.hInstance = inst;
        wc.hCursor = LoadCursorW(NULL, IDC_ARROW);
        wc.hbrBackground = (HBRUSH)(COLOR_WINDOW + 1);
        wc.lpszClassName = PT_CLASS;
        RegisterClassExW(&wc);
        pt_class_reg = true;
    }
    RECT work;
    HelmWinPrimaryMonitorWork(NULL, &work);
    int w = 560, h = 136;
    int x = work.left + ((work.right - work.left) - w) / 2;
    int y = work.top + 120;
    pt_hwnd = CreateWindowExW(
        WS_EX_TOPMOST | WS_EX_TOOLWINDOW,
        PT_CLASS, L"Ask Helm",
        WS_POPUP | WS_BORDER,
        x, y, w, h, NULL, NULL, inst, NULL);
    if (!pt_hwnd) return;
    HelmWinStyleWindow(pt_hwnd, HelmWinIsDarkMode(), true, true);

    HFONT f = HelmWinUiFont(0);
    pt_ctx = CreateWindowExW(0, L"STATIC", L"", WS_CHILD | WS_VISIBLE | SS_LEFT | SS_ENDELLIPSIS,
                             12, 12, 340, 22, pt_hwnd, (HMENU)(UINT_PTR)IDC_PT_CTX, inst, NULL);
    pt_drop = CreateWindowExW(0, L"BUTTON", L"x", WS_CHILD | BS_PUSHBUTTON,
                              356, 10, 24, 24, pt_hwnd, (HMENU)(UINT_PTR)IDC_PT_DROP, inst, NULL);
    pt_pick = CreateWindowExW(0, L"BUTTON", L"Point at screen", WS_CHILD | WS_VISIBLE | BS_PUSHBUTTON,
                              390, 10, 124, 24, pt_hwnd, (HMENU)(UINT_PTR)IDC_PT_PICK, inst, NULL);
    HWND close_b = CreateWindowExW(0, L"BUTTON", L"x", WS_CHILD | WS_VISIBLE | BS_PUSHBUTTON,
                                   522, 10, 26, 24, pt_hwnd, (HMENU)(UINT_PTR)IDC_PT_CLOSE, inst, NULL);

    pt_edit = CreateWindowExW(WS_EX_CLIENTEDGE, L"EDIT", L"", WS_CHILD | WS_VISIBLE | ES_AUTOHSCROLL,
                              12, 44, 404, 30, pt_hwnd, (HMENU)(UINT_PTR)IDC_PT_EDIT, inst, NULL);
    pt_mic = CreateWindowExW(0, L"BUTTON", L"Mic", WS_CHILD | BS_PUSHBUTTON,
                             422, 44, 54, 30, pt_hwnd, (HMENU)(UINT_PTR)IDC_PT_MIC, inst, NULL);
    pt_ask = CreateWindowExW(0, L"BUTTON", L"Ask", WS_CHILD | WS_VISIBLE | BS_DEFPUSHBUTTON,
                             482, 44, 66, 30, pt_hwnd, (HMENU)(UINT_PTR)IDC_PT_ASK, inst, NULL);

    pt_err = CreateWindowExW(0, L"STATIC", L"", WS_CHILD | SS_LEFT,
                             12, 86, 410, 36, pt_hwnd, (HMENU)(UINT_PTR)IDC_PT_ERR, inst, NULL);
    pt_open = CreateWindowExW(0, L"BUTTON", L"Open in Ardia", WS_CHILD | BS_PUSHBUTTON,
                              428, 86, 120, 28, pt_hwnd, (HMENU)(UINT_PTR)IDC_PT_OPEN, inst, NULL);

    HWND ctrls[] = { pt_ctx, pt_drop, pt_pick, close_b, pt_edit, pt_mic, pt_ask, pt_err, pt_open };
    for (size_t i = 0; i < sizeof(ctrls) / sizeof(ctrls[0]); i++) {
        if (ctrls[i]) SendMessageW(ctrls[i], WM_SETFONT, (WPARAM)f, TRUE);
    }
    pt_orig_edit = (WNDPROC)(void *)SetWindowLongPtrW(pt_edit, GWLP_WNDPROC, (LONG_PTR)(void *)pt_edit_proc);
}

// --- Full-screen pointing / region overlay ------------------------------------------------------------------------------

static LRESULT CALLBACK mk_wndproc(HWND hwnd, UINT msg, WPARAM wParam, LPARAM lParam) {
    switch (msg) {
        case WM_PAINT: {
            PAINTSTRUCT ps;
            HDC hdc = BeginPaint(hwnd, &ps);
            RECT rc;
            GetClientRect(hwnd, &rc);
            HBRUSH bg = CreateSolidBrush(RGB(10, 12, 18));
            FillRect(hdc, &rc, bg);
            DeleteObject(bg);

            RECT r = mk_box;
            if (mk_dragging) {
                r.left = mk_start.x < mk_cur.x ? mk_start.x : mk_cur.x;
                r.top = mk_start.y < mk_cur.y ? mk_start.y : mk_cur.y;
                r.right = mk_start.x > mk_cur.x ? mk_start.x : mk_cur.x;
                r.bottom = mk_start.y > mk_cur.y ? mk_start.y : mk_cur.y;
            }
            OffsetRect(&r, -mk_vx, -mk_vy);
            if (r.right - r.left >= 4 && r.bottom - r.top >= 4) {
                HBRUSH fill = CreateSolidBrush(RGB(99, 102, 241));
                FillRect(hdc, &r, fill);
                DeleteObject(fill);
                HBRUSH border = CreateSolidBrush(RGB(180, 190, 255));
                FrameRect(hdc, &r, border);
                DeleteObject(border);
            }
            EndPaint(hwnd, &ps);
            return 0;
        }
        case WM_KEYDOWN:
            if (wParam == VK_ESCAPE) { HelmWinPost("point", "cancel", ""); return 0; }
            break;
        case WM_RBUTTONDOWN:
            if (!mk_fixed) { HelmWinPost("point", "cancel", ""); return 0; }
            break;
        case WM_LBUTTONDOWN:
            if (!mk_fixed) {
                mk_dragging = true;
                POINT pt;
                GetCursorPos(&pt);
                mk_start = mk_cur = pt;
                SetCapture(hwnd);
                HelmWinPost("point", "drag", "");
                return 0;
            }
            break;
        case WM_MOUSEMOVE:
            if (!mk_fixed) {
                POINT pt;
                GetCursorPos(&pt);
                if (mk_dragging) {
                    mk_cur = pt;
                    InvalidateRect(hwnd, NULL, FALSE);
                } else {
                    char buf[96];
                    snprintf(buf, sizeof(buf), "{\"x\":%ld,\"y\":%ld}", (long)pt.x, (long)pt.y);
                    HelmWinPost("point", "at", buf);
                }
                return 0;
            }
            break;
        case WM_LBUTTONUP:
            if (!mk_fixed && mk_dragging) {
                mk_dragging = false;
                ReleaseCapture();
                POINT pt;
                GetCursorPos(&pt);
                mk_cur = pt;
                long x0 = mk_start.x < pt.x ? mk_start.x : pt.x;
                long y0 = mk_start.y < pt.y ? mk_start.y : pt.y;
                long rw = labs(pt.x - mk_start.x);
                long rh = labs(pt.y - mk_start.y);
                if (rw >= 6 && rh >= 6) {
                    char buf[160];
                    snprintf(buf, sizeof(buf), "{\"x\":%ld,\"y\":%ld,\"width\":%ld,\"height\":%ld}", x0, y0, rw, rh);
                    HelmWinPost("point", "region", buf);
                } else {
                    HelmWinPost("point", "pick", "");
                }
                InvalidateRect(hwnd, NULL, FALSE);
                return 0;
            }
            break;
        default:
            break;
    }
    return DefWindowProcW(hwnd, msg, wParam, lParam);
}

static void ensure_mk_window(void) {
    if (mk_hwnd && IsWindow(mk_hwnd)) return;
    HINSTANCE inst = GetModuleHandleW(NULL);
    if (!mk_class_reg) {
        WNDCLASSEXW wc;
        memset(&wc, 0, sizeof(wc));
        wc.cbSize = sizeof(wc);
        wc.lpfnWndProc = mk_wndproc;
        wc.hInstance = inst;
        wc.hCursor = LoadCursorW(NULL, IDC_CROSS);
        wc.lpszClassName = MK_CLASS;
        RegisterClassExW(&wc);
        mk_class_reg = true;
    }
    mk_vx = GetSystemMetrics(SM_XVIRTUALSCREEN);
    mk_vy = GetSystemMetrics(SM_YVIRTUALSCREEN);
    int vw = GetSystemMetrics(SM_CXVIRTUALSCREEN);
    int vh = GetSystemMetrics(SM_CYVIRTUALSCREEN);
    if (vw <= 0) vw = 1280;
    if (vh <= 0) vh = 720;

    mk_hwnd = CreateWindowExW(
        WS_EX_TOPMOST | WS_EX_TOOLWINDOW | WS_EX_LAYERED,
        MK_CLASS, L"Helm Point Overlay",
        WS_POPUP,
        mk_vx, mk_vy, vw, vh, NULL, NULL, inst, NULL);
    if (mk_hwnd) {
        SetLayeredWindowAttributes(mk_hwnd, 0, 56, LWA_ALPHA);
        HelmWinStyleWindow(mk_hwnd, true, true, false);
    }
}

// --- Screen enumeration, active-window info, and screenshot thread ------------------------------------------------------

typedef struct MonList {
    char  *buf;
    size_t cap;
    size_t used;
    int    count;
} MonList;

static BOOL CALLBACK enum_mon_cb(HMONITOR mon, HDC hdc, LPRECT lprc, LPARAM data) {
    (void)hdc; (void)lprc;
    MonList *ml = (MonList *)data;
    MONITORINFO mi;
    memset(&mi, 0, sizeof(mi));
    mi.cbSize = sizeof(mi);
    if (!GetMonitorInfoW(mon, &mi)) return TRUE;
    if (ml->count > 0 && ml->used + 2 < ml->cap) ml->buf[ml->used++] = ',';
    int n = snprintf(ml->buf + ml->used, ml->cap - ml->used,
                     "{\"bounds\":{\"x\":%ld,\"y\":%ld,\"width\":%ld,\"height\":%ld},"
                     "\"work\":{\"x\":%ld,\"y\":%ld,\"width\":%ld,\"height\":%ld}}",
                     (long)mi.rcMonitor.left, (long)mi.rcMonitor.top,
                     (long)(mi.rcMonitor.right - mi.rcMonitor.left), (long)(mi.rcMonitor.bottom - mi.rcMonitor.top),
                     (long)mi.rcWork.left, (long)mi.rcWork.top,
                     (long)(mi.rcWork.right - mi.rcWork.left), (long)(mi.rcWork.bottom - mi.rcWork.top));
    if (n > 0 && ml->used + (size_t)n < ml->cap) ml->used += (size_t)n;
    ml->count++;
    return TRUE;
}

static size_t json_esc(const char *s, char *out, size_t cap) {
    size_t n = 0;
    for (size_t i = 0; s && s[i] && n + 6 < cap; i++) {
        unsigned char c = (unsigned char)s[i];
        if (c == '"' || c == '\\') { out[n++] = '\\'; out[n++] = (char)c; }
        else if (c >= 0x20) { out[n++] = (char)c; }
    }
    if (cap) out[n] = '\0';
    return n;
}

static bool describe_window(HWND target, char *app_out, size_t app_cap, char *title_out, size_t title_cap, DWORD *pid_out, RECT *rc_out) {
    app_out[0] = '\0';
    title_out[0] = '\0';
    *pid_out = 0;
    if (!target || !IsWindow(target)) return false;
    GetWindowThreadProcessId(target, pid_out);
    GetWindowRect(target, rc_out);
    wchar_t wt[256] = L"";
    GetWindowTextW(target, wt, 256);
    HelmWinWideToUtf8(wt, title_out, title_cap);
    if (*pid_out) {
        HANDLE proc = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, *pid_out);
        if (proc) {
            wchar_t wp[4096] = L"";
            DWORD wl = 4096;
            if (QueryFullProcessImageNameW(proc, 0, wp, &wl) && wl > 0) {
                const wchar_t *sep = wcsrchr(wp, L'\\');
                HelmWinWideToUtf8(sep ? sep + 1 : wp, app_out, app_cap);
            }
            CloseHandle(proc);
        }
    }
    return app_out[0] != '\0' || title_out[0] != '\0';
}

typedef struct ShootArg {
    int  no;
    int  x, y, w, h;
    char path[4096];
} ShootArg;

static DWORD WINAPI shoot_thread(LPVOID raw) {
    ShootArg *s = (ShootArg *)raw;
    if (!s) return 0;
    int w = s->w > 0 ? s->w : GetSystemMetrics(SM_CXSCREEN);
    int h = s->h > 0 ? s->h : GetSystemMetrics(SM_CYSCREEN);
    if (w <= 0) w = 640;
    if (h <= 0) h = 480;
    if (w > 4096) w = 4096;
    if (h > 4096) h = 4096;

    bool ok = false;
    HDC screen = GetDC(NULL);
    HDC mem = screen ? CreateCompatibleDC(screen) : NULL;
    BITMAPINFO bi;
    memset(&bi, 0, sizeof(bi));
    bi.bmiHeader.biSize = sizeof(BITMAPINFOHEADER);
    bi.bmiHeader.biWidth = w;
    bi.bmiHeader.biHeight = -h; // top-down
    bi.bmiHeader.biPlanes = 1;
    bi.bmiHeader.biBitCount = 32;
    bi.bmiHeader.biCompression = BI_RGB;
    void *bits = NULL;
    HBITMAP dib = (screen && mem) ? CreateDIBSection(screen, &bi, DIB_RGB_COLORS, &bits, NULL, 0) : NULL;
    if (dib && bits) {
        HGDIOBJ old = SelectObject(mem, dib);
        BitBlt(mem, 0, 0, w, h, screen, s->x, s->y, SRCCOPY | CAPTUREBLT);
        SelectObject(mem, old);
        ok = HelmWinWritePngBgra(s->path, (const uint8_t *)bits, w, h);
    }
    if (dib) DeleteObject(dib);
    if (mem) DeleteDC(mem);
    if (screen) ReleaseDC(NULL, screen);

    if (ok) {
        wchar_t wp[4096];
        HelmWinUtf8ToWide(s->path, strlen(s->path), wp, 4096);
        for (size_t i = 0; wp[i]; i++) if (wp[i] == L'/') wp[i] = L'\\';
        WIN32_FILE_ATTRIBUTE_DATA fad;
        unsigned long long fsz = 0;
        if (GetFileAttributesExW(wp, GetFileExInfoStandard, &fad)) {
            fsz = ((unsigned long long)fad.nFileSizeHigh << 32) | (unsigned long long)fad.nFileSizeLow;
        }
        char epath[4200];
        json_esc(s->path, epath, sizeof(epath));
        char resp[4600];
        snprintf(resp, sizeof(resp),
                 "{\"no\":%d,\"picture\":{\"path\":\"%s\",\"width\":%d,\"height\":%d,\"size\":%llu}}",
                 s->no, epath, w, h, fsz);
        HelmWinPost("point", "shot", resp);
    } else {
        char resp[64];
        snprintf(resp, sizeof(resp), "{\"no\":%d}", s->no);
        HelmWinPost("point", "shot", resp);
    }
    free(s);
    return 0;
}

typedef struct PointArg {
    char  *what;
    char  *data;
    size_t data_len;
} PointArg;

static unsigned long long wall_ms_now(void) {
    FILETIME ft;
    GetSystemTimeAsFileTime(&ft);
    ULARGE_INTEGER ui;
    ui.LowPart = ft.dwLowDateTime;
    ui.HighPart = ft.dwHighDateTime;
    return (ui.QuadPart - 116444736000000000ULL) / 10000ULL;
}

static void point_do_ui(void *raw) {
    PointArg *a = (PointArg *)raw;
    if (!a) return;

    if (strcmp(a->what, "look") == 0) {
        char mons[2048] = "";
        MonList ml;
        ml.buf = mons; ml.cap = sizeof(mons); ml.used = 0; ml.count = 0;
        EnumDisplayMonitors(NULL, NULL, enum_mon_cb, (LPARAM)&ml);
        if (ml.count == 0) {
            RECT b, w;
            HelmWinPrimaryMonitorWork(&b, &w);
            snprintf(mons, sizeof(mons),
                     "{\"bounds\":{\"x\":%ld,\"y\":%ld,\"width\":%ld,\"height\":%ld},"
                     "\"work\":{\"x\":%ld,\"y\":%ld,\"width\":%ld,\"height\":%ld}}",
                     (long)b.left, (long)b.top, (long)(b.right - b.left), (long)(b.bottom - b.top),
                     (long)w.left, (long)w.top, (long)(w.right - w.left), (long)(w.bottom - w.top));
        }
        POINT cur;
        if (!GetCursorPos(&cur)) { cur.x = 0; cur.y = 0; }
        HWND fg = GetForegroundWindow();
        DWORD fg_pid = 0;
        if (fg) GetWindowThreadProcessId(fg, &fg_pid);
        bool own = (fg_pid == GetCurrentProcessId());
        uint8_t rnd[8];
        if (BCryptGenRandom(NULL, rnd, sizeof(rnd), BCRYPT_USE_SYSTEM_PREFERRED_RNG) != 0) memset(rnd, 0x42, sizeof(rnd));
        char luck[17];
        for (int i = 0; i < 8; i++) snprintf(luck + i * 2, 3, "%02x", rnd[i]);
        char json[2600];
        snprintf(json, sizeof(json),
                 "{\"screens\":[%s],\"x\":%ld,\"y\":%ld,\"own\":%s,\"at\":%llu,\"luck\":\"%s\"}",
                 mons, (long)cur.x, (long)cur.y, own ? "true" : "false", wall_ms_now(), luck);
        HelmWinPost("point", "looked", json);
    } else if (strcmp(a->what, "show") == 0) {
        ensure_pt_window();
        if (pt_hwnd) {
            char app[128] = "", detail[256] = "", err[512] = "";
            bool reading = false, can_drop = false, can_point = false, can_dictate = false, busy = false, can_open = false;
            HelmParseJsonString(a->data, a->data_len, "app", app, sizeof(app));
            HelmParseJsonString(a->data, a->data_len, "detail", detail, sizeof(detail));
            HelmParseJsonString(a->data, a->data_len, "error", err, sizeof(err));
            HelmParseJsonBool(a->data, a->data_len, "reading", &reading);
            HelmParseJsonBool(a->data, a->data_len, "can_drop", &can_drop);
            HelmParseJsonBool(a->data, a->data_len, "can_point", &can_point);
            HelmParseJsonBool(a->data, a->data_len, "can_dictate", &can_dictate);
            HelmParseJsonBool(a->data, a->data_len, "busy", &busy);
            HelmParseJsonBool(a->data, a->data_len, "can_open", &can_open);

            char badge[384] = "";
            if (reading) snprintf(badge, sizeof(badge), "Reading screen...");
            else if (app[0] && detail[0]) snprintf(badge, sizeof(badge), "%s - %s", app, detail);
            else if (app[0]) snprintf(badge, sizeof(badge), "%s", app);
            else if (detail[0]) snprintf(badge, sizeof(badge), "%s", detail);

            wchar_t wb[384], we[512];
            HelmWinUtf8ToWide(badge, strlen(badge), wb, 384);
            HelmWinUtf8ToWide(err, strlen(err), we, 512);
            SetWindowTextW(pt_ctx, wb);
            SetWindowTextW(pt_err, we);
            ShowWindow(pt_drop, can_drop ? SW_SHOW : SW_HIDE);
            ShowWindow(pt_pick, can_point ? SW_SHOW : SW_HIDE);
            ShowWindow(pt_mic, can_dictate ? SW_SHOW : SW_HIDE);
            ShowWindow(pt_open, can_open ? SW_SHOW : SW_HIDE);
            ShowWindow(pt_err, err[0] ? SW_SHOW : SW_HIDE);
            EnableWindow(pt_ask, busy ? FALSE : TRUE);
            EnableWindow(pt_edit, busy ? FALSE : TRUE);

            const char *fs = NULL;
            size_t fl = 0;
            if (HelmParseJsonSlice(a->data, a->data_len, "frame", &fs, &fl)) {
                int fx = (int)HelmParseJsonNumber(fs, fl, "x", 200);
                int fy = (int)HelmParseJsonNumber(fs, fl, "y", 120);
                int fw = (int)HelmParseJsonNumber(fs, fl, "width", 560);
                int fh = (int)HelmParseJsonNumber(fs, fl, "height", 136);
                if (fw >= 420 && fh >= 100) {
                    SetWindowPos(pt_hwnd, HWND_TOPMOST, fx, fy, fw, fh, SWP_NOACTIVATE);
                }
            }
            if (!IsWindowVisible(pt_hwnd)) {
                ShowWindow(pt_hwnd, SW_SHOW);
                SetForegroundWindow(pt_hwnd);
                SetFocus(pt_edit);
            }
        }
    } else if (strcmp(a->what, "insert") == 0) {
        if (pt_edit && a->data && a->data[0]) {
            wchar_t cur[2048] = L"", add[1024] = L"", joined[3100] = L"";
            GetWindowTextW(pt_edit, cur, 2048);
            HelmWinUtf8ToWide(a->data, a->data_len, add, 1024);
            if (cur[0]) _snwprintf(joined, 3100, L"%s %s", cur, add);
            else _snwprintf(joined, 3100, L"%s", add);
            joined[3099] = L'\0';
            SetWindowTextW(pt_edit, joined);
        }
    } else if (strcmp(a->what, "focus") == 0) {
        if (pt_hwnd && IsWindow(pt_hwnd)) {
            ShowWindow(pt_hwnd, SW_SHOW);
            SetForegroundWindow(pt_hwnd);
            if (pt_edit) SetFocus(pt_edit);
        }
    } else if (strcmp(a->what, "mark") == 0) {
        ensure_mk_window();
        if (mk_hwnd) {
            mk_fixed = false;
            HelmParseJsonBool(a->data, a->data_len, "fixed", &mk_fixed);
            memset(&mk_box, 0, sizeof(mk_box));
            const char *bs = NULL; size_t bl = 0;
            if (HelmParseJsonSlice(a->data, a->data_len, "bounds", &bs, &bl)) {
                mk_box.left = (LONG)HelmParseJsonNumber(bs, bl, "x", 0);
                mk_box.top = (LONG)HelmParseJsonNumber(bs, bl, "y", 0);
                mk_box.right = mk_box.left + (LONG)HelmParseJsonNumber(bs, bl, "width", 0);
                mk_box.bottom = mk_box.top + (LONG)HelmParseJsonNumber(bs, bl, "height", 0);
            }
            LONG_PTR ex = GetWindowLongPtrW(mk_hwnd, GWL_EXSTYLE);
            if (mk_fixed) ex |= WS_EX_TRANSPARENT | WS_EX_NOACTIVATE;
            else ex &= ~(WS_EX_TRANSPARENT | WS_EX_NOACTIVATE);
            SetWindowLongPtrW(mk_hwnd, GWL_EXSTYLE, ex);
            ShowWindow(mk_hwnd, mk_fixed ? SW_SHOWNOACTIVATE : SW_SHOW);
            InvalidateRect(mk_hwnd, NULL, TRUE);
        }
    } else if (strcmp(a->what, "unmark") == 0) {
        mk_dragging = false;
        if (mk_hwnd && IsWindow(mk_hwnd)) ShowWindow(mk_hwnd, SW_HIDE);
    } else if (strcmp(a->what, "close") == 0) {
        mk_dragging = false;
        if (mk_hwnd && IsWindow(mk_hwnd)) ShowWindow(mk_hwnd, SW_HIDE);
        if (pt_hwnd && IsWindow(pt_hwnd)) {
            ShowWindow(pt_hwnd, SW_HIDE);
            if (pt_edit) SetWindowTextW(pt_edit, L"");
        }
    } else if (strcmp(a->what, "front") == 0) {
        HWND fg = GetForegroundWindow();
        DWORD pid = 0;
        RECT rc;
        memset(&rc, 0, sizeof(rc));
        char app[256] = "", title[512] = "";
        if (describe_window(fg, app, sizeof(app), title, sizeof(title), &pid, &rc)) {
            if (pid == GetCurrentProcessId()) {
                HelmWinPost("point", "front", "{\"is\":\"helm\"}");
            } else {
                char eapp[320], etitle[640], msg[1200];
                json_esc(app, eapp, sizeof(eapp));
                json_esc(title, etitle, sizeof(etitle));
                snprintf(msg, sizeof(msg),
                         "{\"is\":\"yes\",\"target\":{\"kind\":\"screen\",\"app\":\"%s\",\"window\":\"%s\",\"pid\":%lu,"
                         "\"bounds\":{\"x\":%ld,\"y\":%ld,\"width\":%ld,\"height\":%ld}}}",
                         eapp, etitle, (unsigned long)pid,
                         (long)rc.left, (long)rc.top, (long)(rc.right - rc.left), (long)(rc.bottom - rc.top));
                HelmWinPost("point", "front", msg);
                HelmWinPost("point", "text", "{\"is\":\"yes\",\"target\":{}}");
            }
        } else {
            HelmWinPost("point", "front", "{\"is\":\"none\"}");
        }
    } else if (strcmp(a->what, "hit") == 0) {
        int no = (int)HelmParseJsonNumber(a->data, a->data_len, "no", 0);
        POINT pt;
        pt.x = (LONG)HelmParseJsonNumber(a->data, a->data_len, "x", 0);
        pt.y = (LONG)HelmParseJsonNumber(a->data, a->data_len, "y", 0);
        HWND w = WindowFromPoint(pt);
        if (w) w = GetAncestor(w, GA_ROOT);
        DWORD pid = 0;
        RECT rc;
        memset(&rc, 0, sizeof(rc));
        char app[256] = "", title[512] = "";
        if (w && describe_window(w, app, sizeof(app), title, sizeof(title), &pid, &rc)) {
            if (pid == GetCurrentProcessId()) {
                char resp[96];
                snprintf(resp, sizeof(resp), "{\"no\":%d,\"is\":\"helm\"}", no);
                HelmWinPost("point", "hit", resp);
            } else {
                char eapp[320], etitle[640], resp[1280];
                json_esc(app, eapp, sizeof(eapp));
                json_esc(title, etitle, sizeof(etitle));
                snprintf(resp, sizeof(resp),
                         "{\"no\":%d,\"is\":\"yes\",\"target\":{\"kind\":\"element\",\"app\":\"%s\",\"window\":\"%s\",\"pid\":%lu,"
                         "\"bounds\":{\"x\":%ld,\"y\":%ld,\"width\":%ld,\"height\":%ld}}}",
                         no, eapp, etitle, (unsigned long)pid,
                         (long)rc.left, (long)rc.top, (long)(rc.right - rc.left), (long)(rc.bottom - rc.top));
                HelmWinPost("point", "hit", resp);
            }
        } else {
            char resp[96];
            snprintf(resp, sizeof(resp), "{\"no\":%d,\"is\":\"none\"}", no);
            HelmWinPost("point", "hit", resp);
        }
    } else if (strcmp(a->what, "shoot") == 0) {
        ShootArg *s = (ShootArg *)calloc(1, sizeof(ShootArg));
        if (s) {
            s->no = (int)HelmParseJsonNumber(a->data, a->data_len, "no", 0);
            HelmParseJsonString(a->data, a->data_len, "path", s->path, sizeof(s->path));
            const char *as = NULL; size_t al = 0;
            if (HelmParseJsonSlice(a->data, a->data_len, "area", &as, &al)) {
                s->x = (int)HelmParseJsonNumber(as, al, "x", 0);
                s->y = (int)HelmParseJsonNumber(as, al, "y", 0);
                s->w = (int)HelmParseJsonNumber(as, al, "width", 0);
                s->h = (int)HelmParseJsonNumber(as, al, "height", 0);
            }
            HANDLE t = CreateThread(NULL, 0, shoot_thread, s, 0, NULL);
            if (t) CloseHandle(t);
            else free(s);
        }
    }

    free(a->what);
    free(a->data);
    free(a);
}

void helm_point_do(const uint8_t *what, size_t what_len, const uint8_t *data, size_t data_len) {
    PointArg *a = (PointArg *)calloc(1, sizeof(PointArg));
    if (!a) return;
    a->what = (char *)malloc(what_len + 1);
    a->data = (char *)malloc(data_len + 1);
    if (!a->what || !a->data) { free(a->what); free(a->data); free(a); return; }
    if (what_len) memcpy(a->what, what, what_len);
    a->what[what_len] = '\0';
    if (data_len) memcpy(a->data, data, data_len);
    a->data[data_len] = '\0';
    a->data_len = data_len;
    HelmWinUiDispatch(point_do_ui, a);
}

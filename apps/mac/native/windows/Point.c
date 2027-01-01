// Windows 11 Fluent Ask Helm composer (`HelmPointComposer`), full-screen selection overlay (`HelmPointOverlay`,
// excluded from capture via WDA_EXCLUDEFROMCAPTURE), bounded-timeout UI Automation (`Uia.c`), and GDI BitBlt PNG capture.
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
static HWND    pt_close = NULL;
static HWND    pt_edit = NULL;
static HWND    pt_mic = NULL;
static HWND    pt_ask = NULL;
static HWND    pt_err = NULL;
static HWND    pt_open = NULL;
static WNDPROC pt_orig_edit = NULL;
static bool    pt_class_reg = false;
static HelmWinTheme pt_theme;
static HBRUSH  pt_bg_brush = NULL;
static HBRUSH  pt_edit_brush = NULL;
static char   *pt_last_show = NULL;
static size_t  pt_last_show_len = 0;

static HWND    mk_hwnd = NULL;
static bool    mk_class_reg = false;
static bool    mk_fixed = false;
static RECT    mk_box = { 0, 0, 0, 0 };
static bool    mk_dragging = false;
static POINT   mk_start = { 0, 0 };
static POINT   mk_cur = { 0, 0 };
static int     mk_vx = 0, mk_vy = 0;

static bool    pt_can_drop = false;
static bool    pt_can_point = true;
static bool    pt_can_dictate = false;
static bool    pt_can_open = false;

static void pt_input_rect(HWND hwnd, int dpi, RECT *out) {
    RECT rc;
    GetClientRect(hwnd, &rc);
    int cw = rc.right - rc.left;
    int pad = HelmWinScale(14, dpi);
    int gap = HelmWinScale(6, dpi);
    int ask_w = HelmWinScale(64, dpi);
    int mic_w = HelmWinScale(50, dpi);
    int right_edge = cw - pad - ask_w - gap;
    if (pt_can_dictate) right_edge -= (mic_w + gap);
    if (right_edge < pad + HelmWinScale(120, dpi)) right_edge = pad + HelmWinScale(120, dpi);
    out->left   = pad;
    out->top    = HelmWinScale(46, dpi);
    out->right  = right_edge;
    out->bottom = HelmWinScale(82, dpi);
}

static void layout_pt_window(int dpi);
static void apply_pt_show_json(const char *data, size_t data_len);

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
        case WM_ERASEBKGND: {
            HDC hdc = (HDC)wParam;
            RECT rc;
            GetClientRect(hwnd, &rc);
            int dpi = HelmWinDpiForHwnd(hwnd);
            HBRUSH b = CreateSolidBrush(pt_theme.bg);
            FillRect(hdc, &rc, b);
            DeleteObject(b);
            HPEN pen = CreatePen(PS_SOLID, 1, pt_theme.border);
            HGDIOBJ op = SelectObject(hdc, pen);
            HGDIOBJ ob = SelectObject(hdc, GetStockObject(NULL_BRUSH));
            Rectangle(hdc, rc.left, rc.top, rc.right, rc.bottom);
            SelectObject(hdc, ob);
            SelectObject(hdc, op);
            DeleteObject(pen);
            // Rounded Fluent input card around EDIT box (computed dynamically from client width)
            RECT in_rc;
            pt_input_rect(hwnd, dpi, &in_rc);
            HelmWinFillRoundRect(hdc, in_rc, HelmWinScale(8, dpi), pt_theme.card, pt_theme.border);
            return 1;
        }
        case WM_CTLCOLOREDIT: {
            HDC hdc = (HDC)wParam;
            SetTextColor(hdc, pt_theme.text);
            SetBkColor(hdc, pt_theme.card);
            return (LRESULT)(pt_edit_brush ? pt_edit_brush : GetStockObject(NULL_BRUSH));
        }
        case WM_CTLCOLORSTATIC: {
            HDC hdc = (HDC)wParam;
            HWND ctl = (HWND)lParam;
            SetTextColor(hdc, ctl == pt_err ? pt_theme.danger : pt_theme.muted);
            SetBkMode(hdc, TRANSPARENT);
            return (LRESULT)(pt_bg_brush ? pt_bg_brush : GetStockObject(NULL_BRUSH));
        }
        case WM_DRAWITEM: {
            const DRAWITEMSTRUCT *dis = (const DRAWITEMSTRUCT *)lParam;
            if (dis) {
                bool primary = (dis->CtlID == IDC_PT_ASK || dis->CtlID == IDC_PT_OPEN);
                HelmWinDrawFluentButton(dis, &pt_theme, HelmWinDpiForHwnd(hwnd), primary);
                return TRUE;
            }
            break;
        }
        case WM_DPICHANGED: {
            if (pt_last_show) apply_pt_show_json(pt_last_show, pt_last_show_len);
            else layout_pt_window(HelmWinDpiForHwnd(hwnd));
            return 0;
        }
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
        case WM_DESTROY:
            pt_hwnd = NULL;
            if (pt_bg_brush) { DeleteObject(pt_bg_brush); pt_bg_brush = NULL; }
            if (pt_edit_brush) { DeleteObject(pt_edit_brush); pt_edit_brush = NULL; }
            return 0;
        default:
            break;
    }
    return DefWindowProcW(hwnd, msg, wParam, lParam);
}

static void layout_pt_window(int dpi) {
    if (!pt_hwnd) return;
    RECT rc;
    GetClientRect(pt_hwnd, &rc);
    int cw = rc.right - rc.left;
    if (cw < HelmWinScale(320, dpi)) cw = HelmWinScale(460, dpi);

    HFONT f_body  = HelmWinUiFontDpi(0, dpi);
    HFONT f_small = HelmWinUiFontDpi(3, dpi);
    HFONT f_bold  = HelmWinUiFontDpi(1, dpi);

    int pad = HelmWinScale(14, dpi);
    int gap = HelmWinScale(6, dpi);

    // Top row: [ctx badge ... ] [x drop?] [Point at screen?] [x close]
    int close_w = HelmWinScale(28, dpi);
    int close_x = cw - pad - close_w;
    int rx = close_x;
    int pick_w = HelmWinScale(124, dpi);
    int pick_x = rx - gap - pick_w;
    if (pt_can_point) rx = pick_x;
    int drop_w = HelmWinScale(28, dpi);
    int drop_x = rx - gap - drop_w;
    if (pt_can_drop) rx = drop_x;
    int ctx_w = rx - gap - pad;
    if (ctx_w < HelmWinScale(80, dpi)) ctx_w = HelmWinScale(80, dpi);

    MoveWindow(pt_ctx,   pad,     HelmWinScale(14, dpi), ctx_w,   HelmWinScale(20, dpi), TRUE);
    MoveWindow(pt_drop,  drop_x,  HelmWinScale(10, dpi), drop_w,  HelmWinScale(26, dpi), TRUE);
    MoveWindow(pt_pick,  pick_x,  HelmWinScale(10, dpi), pick_w,  HelmWinScale(26, dpi), TRUE);
    MoveWindow(pt_close, close_x, HelmWinScale(10, dpi), close_w, HelmWinScale(26, dpi), TRUE);

    // Middle row: [rounded edit box] [Mic?] [Ask]
    int ask_w = HelmWinScale(64, dpi);
    int ask_x = cw - pad - ask_w;
    int mic_w = HelmWinScale(50, dpi);
    int mic_x = ask_x - gap - mic_w;
    RECT in_rc;
    pt_input_rect(pt_hwnd, dpi, &in_rc);
    int ed_pad = HelmWinScale(10, dpi);
    MoveWindow(pt_edit, in_rc.left + ed_pad, HelmWinScale(55, dpi),
               (in_rc.right - in_rc.left) - ed_pad * 2, HelmWinScale(20, dpi), TRUE);
    MoveWindow(pt_mic,  mic_x, HelmWinScale(46, dpi), mic_w, HelmWinScale(36, dpi), TRUE);
    MoveWindow(pt_ask,  ask_x, HelmWinScale(46, dpi), ask_w, HelmWinScale(36, dpi), TRUE);

    // Bottom row (error / Open in Ardia)
    int open_w = HelmWinScale(124, dpi);
    int open_x = cw - pad - open_w;
    int err_w = (pt_can_open ? open_x - gap : cw - pad) - pad;
    if (err_w < HelmWinScale(100, dpi)) err_w = HelmWinScale(100, dpi);
    MoveWindow(pt_err,  pad,    HelmWinScale(90, dpi), err_w,  HelmWinScale(34, dpi), TRUE);
    MoveWindow(pt_open, open_x, HelmWinScale(90, dpi), open_w, HelmWinScale(30, dpi), TRUE);

    SendMessageW(pt_ctx,   WM_SETFONT, (WPARAM)f_small, TRUE);
    SendMessageW(pt_drop,  WM_SETFONT, (WPARAM)f_small, TRUE);
    SendMessageW(pt_pick,  WM_SETFONT, (WPARAM)f_small, TRUE);
    SendMessageW(pt_close, WM_SETFONT, (WPARAM)f_small, TRUE);
    SendMessageW(pt_edit,  WM_SETFONT, (WPARAM)f_body,  TRUE);
    SendMessageW(pt_mic,   WM_SETFONT, (WPARAM)f_small, TRUE);
    SendMessageW(pt_ask,   WM_SETFONT, (WPARAM)f_bold,  TRUE);
    SendMessageW(pt_err,   WM_SETFONT, (WPARAM)f_small, TRUE);
    SendMessageW(pt_open,  WM_SETFONT, (WPARAM)f_small, TRUE);
}

static void ensure_pt_window(void) {
    if (pt_hwnd && IsWindow(pt_hwnd)) return;
    HINSTANCE inst = GetModuleHandleW(NULL);
    if (!pt_class_reg) {
        WNDCLASSEXW wc;
        memset(&wc, 0, sizeof(wc));
        wc.cbSize = sizeof(wc);
        wc.style = CS_HREDRAW | CS_VREDRAW;
        wc.lpfnWndProc = pt_wndproc;
        wc.hInstance = inst;
        wc.hCursor = LoadCursorW(NULL, IDC_ARROW);
        wc.lpszClassName = PT_CLASS;
        RegisterClassExW(&wc);
        pt_class_reg = true;
    }
    HelmWinGetTheme(&pt_theme, false);
    if (pt_bg_brush) DeleteObject(pt_bg_brush);
    if (pt_edit_brush) DeleteObject(pt_edit_brush);
    pt_bg_brush = CreateSolidBrush(pt_theme.bg);
    pt_edit_brush = CreateSolidBrush(pt_theme.card);

    RECT work;
    HelmWinPrimaryMonitorWork(NULL, &work);
    int w = 560, h = 136;
    int x = work.left + ((work.right - work.left) - w) / 2;
    int y = work.top + 120;
    pt_hwnd = CreateWindowExW(
        WS_EX_TOPMOST | WS_EX_TOOLWINDOW,
        PT_CLASS, L"Ask Helm",
        WS_POPUP,
        x, y, w, h, NULL, NULL, inst, NULL);
    if (!pt_hwnd) return;
    HelmWinStyleWindow(pt_hwnd, pt_theme.dark, true, true);
    HelmWinSetAccessibleName(pt_hwnd, L"Ask Helm");

    pt_ctx   = CreateWindowExW(0, L"STATIC", L"", WS_CHILD | WS_VISIBLE | SS_LEFT | SS_ENDELLIPSIS, 0, 0, 10, 10, pt_hwnd, (HMENU)(UINT_PTR)IDC_PT_CTX, inst, NULL);
    pt_drop  = CreateWindowExW(0, L"BUTTON", L"\x00D7", WS_CHILD | WS_TABSTOP | BS_OWNERDRAW, 0, 0, 10, 10, pt_hwnd, (HMENU)(UINT_PTR)IDC_PT_DROP, inst, NULL);
    pt_pick  = CreateWindowExW(0, L"BUTTON", L"Point at screen", WS_CHILD | WS_VISIBLE | WS_TABSTOP | BS_OWNERDRAW, 0, 0, 10, 10, pt_hwnd, (HMENU)(UINT_PTR)IDC_PT_PICK, inst, NULL);
    pt_close = CreateWindowExW(0, L"BUTTON", L"\x00D7", WS_CHILD | WS_VISIBLE | WS_TABSTOP | BS_OWNERDRAW, 0, 0, 10, 10, pt_hwnd, (HMENU)(UINT_PTR)IDC_PT_CLOSE, inst, NULL);
    pt_edit  = CreateWindowExW(0, L"EDIT", L"", WS_CHILD | WS_VISIBLE | WS_TABSTOP | ES_AUTOHSCROLL, 0, 0, 10, 10, pt_hwnd, (HMENU)(UINT_PTR)IDC_PT_EDIT, inst, NULL);
    pt_mic   = CreateWindowExW(0, L"BUTTON", L"Mic", WS_CHILD | WS_TABSTOP | BS_OWNERDRAW, 0, 0, 10, 10, pt_hwnd, (HMENU)(UINT_PTR)IDC_PT_MIC, inst, NULL);
    pt_ask   = CreateWindowExW(0, L"BUTTON", L"Ask", WS_CHILD | WS_VISIBLE | WS_TABSTOP | BS_OWNERDRAW, 0, 0, 10, 10, pt_hwnd, (HMENU)(UINT_PTR)IDC_PT_ASK, inst, NULL);
    pt_err   = CreateWindowExW(0, L"STATIC", L"", WS_CHILD | SS_LEFT, 0, 0, 10, 10, pt_hwnd, (HMENU)(UINT_PTR)IDC_PT_ERR, inst, NULL);
    pt_open  = CreateWindowExW(0, L"BUTTON", L"Open in Ardia", WS_CHILD | WS_TABSTOP | BS_OWNERDRAW, 0, 0, 10, 10, pt_hwnd, (HMENU)(UINT_PTR)IDC_PT_OPEN, inst, NULL);

    HelmWinSetAccessibleName(pt_drop,  L"Remove screen context");
    HelmWinSetAccessibleName(pt_pick,  L"Point at screen");
    HelmWinSetAccessibleName(pt_close, L"Close Ask Helm");
    HelmWinSetAccessibleName(pt_edit,  L"Ask Helm question");
    HelmWinSetAccessibleName(pt_mic,   L"Dictate question");
    HelmWinSetAccessibleName(pt_ask,   L"Send question to Helm");
    HelmWinSetAccessibleName(pt_open,  L"Open chat in Ardia");
    SendMessageW(pt_edit, 0x1501 /* EM_SETCUEBANNER */, TRUE, (LPARAM)L"Ask Helm anything about this screen...");

    pt_orig_edit = (WNDPROC)(void *)SetWindowLongPtrW(pt_edit, GWLP_WNDPROC, (LONG_PTR)(void *)pt_edit_proc);
    layout_pt_window(HelmWinDpiForHwnd(pt_hwnd));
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
                HBRUSH fill = CreateSolidBrush(RGB(0, 103, 192));
                FillRect(hdc, &r, fill);
                DeleteObject(fill);
                HBRUSH border = CreateSolidBrush(RGB(96, 205, 255));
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
                POINT pt; GetCursorPos(&pt);
                mk_start = mk_cur = pt;
                SetCapture(hwnd);
                HelmWinPost("point", "drag", "");
                return 0;
            }
            break;
        case WM_MOUSEMOVE:
            if (!mk_fixed) {
                POINT pt; GetCursorPos(&pt);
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
                POINT pt; GetCursorPos(&pt);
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

// --- Screen enumeration, bounded UIA async workers, and screenshot thread -----------------------------------------------

typedef struct MonList { char *buf; size_t cap; size_t used; int count; } MonList;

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
        else if (c == '\n') { out[n++] = '\\'; out[n++] = 'n'; }
        else if (c == '\r') { out[n++] = '\\'; out[n++] = 'r'; }
        else if (c == '\t') { out[n++] = '\\'; out[n++] = 't'; }
        else if (c >= 0x20) { out[n++] = (char)c; }
    }
    if (cap) out[n] = '\0';
    return n;
}

typedef struct FrontJob { HWND fg; } FrontJob;
static DWORD WINAPI front_uia_thread(LPVOID raw) {
    FrontJob *fj = (FrontJob *)raw;
    HWND fg = fj ? fj->fg : NULL;
    free(fj);

    HelmUiaResult r;
    HelmWinUiaFront(fg, &r, 450);
    if (r.is_helm) {
        HelmWinPost("point", "front", "{\"is\":\"helm\"}");
        return 0;
    }
    if (r.timed_out) {
        HelmWinPost("point", "front", "{\"is\":\"slow\"}");
        HelmWinPost("point", "text", "{\"is\":\"slow\",\"target\":{}}");
        return 0;
    }
    if (!r.app[0] && !r.window[0]) {
        HelmWinPost("point", "front", "{\"is\":\"none\"}");
        return 0;
    }

    char eapp[320], ewin[640], esnip[320], etext[2400], eurl[2400];
    json_esc(r.app, eapp, sizeof(eapp));
    json_esc(r.window, ewin, sizeof(ewin));
    json_esc(r.snippet, esnip, sizeof(esnip));
    json_esc(r.text, etext, sizeof(etext));
    json_esc(r.url, eurl, sizeof(eurl));

    char *fmsg = (char *)malloc(1600);
    if (fmsg) {
        snprintf(fmsg, 1600,
                 "{\"is\":\"yes\",\"target\":{\"kind\":\"screen\",\"app\":\"%s\",\"window\":\"%s\",\"pid\":%lu,"
                 "\"bounds\":{\"x\":%ld,\"y\":%ld,\"width\":%ld,\"height\":%ld}}}",
                 eapp, ewin, (unsigned long)r.pid,
                 (long)r.bounds.left, (long)r.bounds.top,
                 (long)(r.bounds.right - r.bounds.left), (long)(r.bounds.bottom - r.bounds.top));
        HelmWinPost("point", "front", fmsg);
        free(fmsg);
    }

    char *tmsg = (char *)malloc(6400);
    if (tmsg) {
        snprintf(tmsg, 6400,
                 "{\"is\":\"yes\",\"target\":{\"window\":\"%s\",\"snippet\":\"%s\",\"text\":\"%s\",\"url\":\"%s\"}}",
                 ewin, esnip, etext, eurl);
        HelmWinPost("point", "text", tmsg);
        free(tmsg);
    }
    return 0;
}

static volatile LONG active_hit_workers = 0;

typedef struct HitJob { int no; POINT pt; } HitJob;
static DWORD WINAPI hit_uia_thread(LPVOID raw) {
    HitJob *hj = (HitJob *)raw;
    if (!hj) { InterlockedDecrement(&active_hit_workers); return 0; }
    int no = hj->no;
    POINT pt = hj->pt;
    free(hj);

    HelmUiaResult r;
    HelmWinUiaHit(pt, &r, 400);
    if (!HelmWinIsReleased()) {
        fprintf(stderr, "[helm-win] uia hit no=%d timed_out=%d is_helm=%d role=%s title=%s url=%s\n",
                no, r.timed_out ? 1 : 0, r.is_helm ? 1 : 0, r.role, r.title, r.url);
        fflush(stderr);
    }
    if (r.is_helm) {
        char resp[96];
        snprintf(resp, sizeof(resp), "{\"no\":%d,\"is\":\"helm\"}", no);
        HelmWinPost("point", "hit", resp);
        InterlockedDecrement(&active_hit_workers);
        return 0;
    }
    if (r.timed_out) {
        char resp[96];
        snprintf(resp, sizeof(resp), "{\"no\":%d,\"is\":\"slow\"}", no);
        HelmWinPost("point", "hit", resp);
        InterlockedDecrement(&active_hit_workers);
        return 0;
    }
    if (!r.ok && !r.app[0] && !r.window[0]) {
        char resp[96];
        snprintf(resp, sizeof(resp), "{\"no\":%d,\"is\":\"none\"}", no);
        HelmWinPost("point", "hit", resp);
        InterlockedDecrement(&active_hit_workers);
        return 0;
    }

    char eapp[320], ewin[640], erole[96], etitle[640], eval[1200], esnip[320], etext[2400], eurl[2400];
    json_esc(r.app, eapp, sizeof(eapp));
    json_esc(r.window, ewin, sizeof(ewin));
    json_esc(r.role, erole, sizeof(erole));
    json_esc(r.title, etitle, sizeof(etitle));
    json_esc(r.value, eval, sizeof(eval));
    json_esc(r.snippet, esnip, sizeof(esnip));
    json_esc(r.text, etext, sizeof(etext));
    json_esc(r.url, eurl, sizeof(eurl));

    char *resp = (char *)malloc(8192);
    if (resp) {
        snprintf(resp, 8192,
                 "{\"no\":%d,\"is\":\"yes\",\"target\":{\"kind\":\"element\",\"app\":\"%s\",\"window\":\"%s\","
                 "\"role\":\"%s\",\"title\":\"%s\",\"value\":\"%s\",\"snippet\":\"%s\",\"text\":\"%s\",\"url\":\"%s\","
                 "\"pid\":%lu,\"bounds\":{\"x\":%ld,\"y\":%ld,\"width\":%ld,\"height\":%ld}}}",
                 no, eapp, ewin, erole, etitle, eval, esnip, etext, eurl,
                 (unsigned long)r.pid,
                 (long)r.bounds.left, (long)r.bounds.top,
                 (long)(r.bounds.right - r.bounds.left), (long)(r.bounds.bottom - r.bounds.top));
        HelmWinPost("point", "hit", resp);
        free(resp);
    }
    InterlockedDecrement(&active_hit_workers);
    return 0;
}

typedef struct ShootArg { int no; int x, y, w, h; char path[4096]; } ShootArg;

static DWORD WINAPI shoot_thread(LPVOID raw) {
    ShootArg *s = (ShootArg *)raw;
    if (!s) return 0;
    int w = s->w > 0 ? s->w : GetSystemMetrics(SM_CXSCREEN);
    int h = s->h > 0 ? s->h : GetSystemMetrics(SM_CYSCREEN);
    if (w <= 0) w = 640; if (h <= 0) h = 480;
    if (w > 4096) w = 4096; if (h > 4096) h = 4096;

    bool ok = false;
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

static unsigned long long wall_ms_now(void) {
    FILETIME ft;
    GetSystemTimeAsFileTime(&ft);
    ULARGE_INTEGER ui;
    ui.LowPart = ft.dwLowDateTime;
    ui.HighPart = ft.dwHighDateTime;
    return (ui.QuadPart - 116444736000000000ULL) / 10000ULL;
}

static void apply_pt_show_json(const char *data, size_t data_len) {
    ensure_pt_window();
    if (!pt_hwnd) return;

    HelmWinGetTheme(&pt_theme, false);
    if (pt_bg_brush) DeleteObject(pt_bg_brush);
    if (pt_edit_brush) DeleteObject(pt_edit_brush);
    pt_bg_brush = CreateSolidBrush(pt_theme.bg);
    pt_edit_brush = CreateSolidBrush(pt_theme.card);
    HelmWinStyleWindow(pt_hwnd, pt_theme.dark, true, true);

    int dpi = HelmWinDpiForHwnd(pt_hwnd);

    char app[128] = "", detail[256] = "", err[512] = "";
    bool reading = false, can_drop = false, can_point = false, can_dictate = false, busy = false, can_open = false;
    HelmParseJsonString(data, data_len, "app", app, sizeof(app));
    HelmParseJsonString(data, data_len, "detail", detail, sizeof(detail));
    HelmParseJsonString(data, data_len, "error", err, sizeof(err));
    HelmParseJsonBool(data, data_len, "reading", &reading);
    HelmParseJsonBool(data, data_len, "can_drop", &can_drop);
    HelmParseJsonBool(data, data_len, "can_point", &can_point);
    HelmParseJsonBool(data, data_len, "can_dictate", &can_dictate);
    HelmParseJsonBool(data, data_len, "busy", &busy);
    HelmParseJsonBool(data, data_len, "can_open", &can_open);
    pt_can_drop = can_drop;
    pt_can_point = can_point;
    pt_can_dictate = can_dictate;
    pt_can_open = can_open;

    char badge[384] = "";
    if (reading) snprintf(badge, sizeof(badge), "Reading screen...");
    else if (app[0] && detail[0]) snprintf(badge, sizeof(badge), "%s  \xC2\xB7  %s", app, detail);
    else if (app[0]) snprintf(badge, sizeof(badge), "%s", app);
    else if (detail[0]) snprintf(badge, sizeof(badge), "%s", detail);
    else snprintf(badge, sizeof(badge), "Ask Helm anything");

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

    int fx = 200, fy = 120, fw = 480, fh = (err[0] || can_open) ? 136 : 98;
    const char *fs = NULL; size_t fl = 0;
    if (HelmParseJsonSlice(data, data_len, "frame", &fs, &fl)) {
        fx = (int)HelmParseJsonNumber(fs, fl, "x", fx);
        fy = (int)HelmParseJsonNumber(fs, fl, "y", fy);
        int rw = (int)HelmParseJsonNumber(fs, fl, "width", fw);
        int rh = (int)HelmParseJsonNumber(fs, fl, "height", fh);
        if (rw >= 460 && rw <= 1600) fw = rw;
        if (rh >= 98 && rh <= 1000) fh = rh;
    }
    int sw = HelmWinScale(fw, dpi), sh = HelmWinScale(fh, dpi);
    RECT work;
    HelmWinPrimaryMonitorWork(NULL, &work);
    if (fx + sw > work.right) fx = work.right - sw;
    if (fy + sh > work.bottom) fy = work.bottom - sh;
    if (fx < work.left) fx = work.left;
    if (fy < work.top) fy = work.top;
    SetWindowPos(pt_hwnd, HWND_TOPMOST, fx, fy, sw, sh, SWP_NOACTIVATE | SWP_FRAMECHANGED);
    layout_pt_window(dpi);
    if (!IsWindowVisible(pt_hwnd)) {
        ShowWindow(pt_hwnd, SW_SHOW);
        SetForegroundWindow(pt_hwnd);
        SetFocus(pt_edit);
    }
    RedrawWindow(pt_hwnd, NULL, NULL, RDW_ERASE | RDW_FRAME | RDW_INVALIDATE | RDW_ALLCHILDREN | RDW_UPDATENOW);
}

typedef struct PointArg { char *what; char *data; size_t data_len; } PointArg;

static void point_do_ui(void *raw) {
    PointArg *a = (PointArg *)raw;
    if (!a) return;

    if (strcmp(a->what, "look") == 0) {
        char mons[2048] = "";
        MonList ml = { mons, sizeof(mons), 0, 0 };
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
        free(pt_last_show);
        pt_last_show = (char *)malloc(a->data_len + 1);
        if (pt_last_show) {
            memcpy(pt_last_show, a->data, a->data_len + 1);
            pt_last_show_len = a->data_len;
        }
        apply_pt_show_json(a->data, a->data_len);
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
        FrontJob *fj = (FrontJob *)calloc(1, sizeof(FrontJob));
        if (fj) {
            fj->fg = GetForegroundWindow();
            HANDLE t = CreateThread(NULL, 0, front_uia_thread, fj, 0, NULL);
            if (t) CloseHandle(t);
            else free(fj);
        }
    } else if (strcmp(a->what, "hit") == 0) {
        int no = (int)HelmParseJsonNumber(a->data, a->data_len, "no", 0);
        if (InterlockedIncrement(&active_hit_workers) > 6) {
            InterlockedDecrement(&active_hit_workers);
            char resp[96];
            snprintf(resp, sizeof(resp), "{\"no\":%d,\"is\":\"slow\"}", no);
            HelmWinPost("point", "hit", resp);
        } else {
            HitJob *hj = (HitJob *)calloc(1, sizeof(HitJob));
            if (hj) {
                hj->no = no;
                hj->pt.x = (LONG)HelmParseJsonNumber(a->data, a->data_len, "x", 0);
                hj->pt.y = (LONG)HelmParseJsonNumber(a->data, a->data_len, "y", 0);
                HANDLE t = CreateThread(NULL, 0, hit_uia_thread, hj, 0, NULL);
                if (t) CloseHandle(t);
                else { free(hj); InterlockedDecrement(&active_hit_workers); }
            } else {
                InterlockedDecrement(&active_hit_workers);
            }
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

void HelmWinPointRefreshTheme(void) {
    if (pt_hwnd && IsWindow(pt_hwnd) && IsWindowVisible(pt_hwnd) && pt_last_show) {
        apply_pt_show_json(pt_last_show, pt_last_show_len);
    }
}

void helm_point_do(const uint8_t *what, size_t what_len, const uint8_t *data, size_t data_len) {
    if (!what || what_len == 0 || what_len > 64 || data_len > 512u * 1024u) return;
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

// Windows 11 Fluent non-activating pills & Clips recorder panel:
//   - HelmDictationPill (WS_EX_NOACTIVATE | WS_EX_TOPMOST | WS_EX_TOOLWINDOW, WDA_EXCLUDEFROMCAPTURE, live waveform)
//   - HelmClipsPanel (Windows 11 Fluent recorder setup window, PerMonitorV2 DPI, Tab stops, UIA names)
//   - HelmClipsPill (non-activating Windows 11 recording bar with accent Stop pill)
//   - HelmClipsBubble (non-activating circular live webcam overlay)
//   - helm_dictation_screens, helm_clips_copy, helm_clips_place (GetSaveFileNameW)
#include "HelmWin.h"
#include "HelmCommon.h"
#include "MenuJson.h"

#include <commdlg.h>
#include <objbase.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

typedef struct TextArg { char *buf; size_t len; } TextArg;

static TextArg *make_arg(const uint8_t *p, size_t len) {
    if (len > 512u * 1024u) return NULL;
    TextArg *a = (TextArg *)malloc(sizeof(TextArg));
    if (!a) return NULL;
    a->buf = (char *)malloc(len + 1);
    if (!a->buf) { free(a); return NULL; }
    if (len && p) memcpy(a->buf, p, len);
    a->buf[len] = '\0';
    a->len = len;
    return a;
}

// ========================================================================================================================
// 1. Dictation Pill (never steals focus: WS_EX_NOACTIVATE + WM_MOUSEACTIVATE -> MA_NOACTIVATE)
// ========================================================================================================================

#define IDC_DP_MIC 5003

static const wchar_t *DP_CLASS = L"HelmDictationPill";
static HWND dp_hwnd = NULL;
static HWND dp_mic = NULL;
static bool dp_class_reg = false;
static HelmWinTheme dp_theme;
static char dp_label[128] = "Listening";
static char dp_time[32] = "";
static char dp_phase[32] = "listening";
static double dp_level = 0.2;
static bool dp_has_mic = false;

static void layout_dp(int dpi) {
    if (!dp_hwnd) return;
    int w = HelmWinScale(360, dpi), h = HelmWinScale(48, dpi);
    RECT work;
    HelmWinPrimaryMonitorWork(NULL, &work);
    int x = work.left + ((work.right - work.left) - w) / 2;
    int y = work.bottom - h - HelmWinScale(24, dpi);
    SetWindowPos(dp_hwnd, HWND_TOPMOST, x, y, w, h, SWP_NOACTIVATE | SWP_FRAMECHANGED);
    if (dp_mic) {
        MoveWindow(dp_mic, w - HelmWinScale(68, dpi), HelmWinScale(10, dpi), HelmWinScale(56, dpi), HelmWinScale(28, dpi), TRUE);
        SendMessageW(dp_mic, WM_SETFONT, (WPARAM)HelmWinUiFontDpi(3, dpi), TRUE);
    }
}

static LRESULT CALLBACK dp_wndproc(HWND hwnd, UINT msg, WPARAM wParam, LPARAM lParam) {
    switch (msg) {
        case WM_MOUSEACTIVATE:
            return MA_NOACTIVATE;
        case WM_PAINT: {
            PAINTSTRUCT ps;
            HDC hdc = BeginPaint(hwnd, &ps);
            RECT rc;
            GetClientRect(hwnd, &rc);
            int dpi = HelmWinDpiForHwnd(hwnd);
            HelmWinFillRoundRect(hdc, rc, HelmWinScale(12, dpi), dp_theme.bg, dp_theme.border);

            // Status indicator dot (red listening / accent busy / green done / red error)
            COLORREF dot_c = dp_theme.accent;
            if (strcmp(dp_phase, "listening") == 0) dot_c = RGB(239, 68, 68);
            else if (strcmp(dp_phase, "done") == 0) dot_c = dp_theme.success;
            else if (strcmp(dp_phase, "error") == 0) dot_c = dp_theme.danger;
            int dr = HelmWinScale(5, dpi);
            int dx = HelmWinScale(18, dpi), dy = (rc.bottom - rc.top) / 2;
            HBRUSH dbr = CreateSolidBrush(dot_c);
            HPEN dpen = CreatePen(PS_SOLID, 1, dot_c);
            HGDIOBJ ob = SelectObject(hdc, dbr);
            HGDIOBJ op = SelectObject(hdc, dpen);
            Ellipse(hdc, dx - dr, dy - dr, dx + dr, dy + dr);
            SelectObject(hdc, op); SelectObject(hdc, ob);
            DeleteObject(dpen); DeleteObject(dbr);

            // Label
            wchar_t wl[128];
            HelmWinUtf8ToWide(dp_label, strlen(dp_label), wl, 128);
            RECT lrc = { HelmWinScale(34, dpi), 0, rc.right - HelmWinScale(150, dpi), rc.bottom };
            HGDIOBJ of = SelectObject(hdc, HelmWinUiFontDpi(1, dpi));
            SetBkMode(hdc, TRANSPARENT);
            SetTextColor(hdc, dp_theme.text);
            DrawTextW(hdc, wl, -1, &lrc, DT_LEFT | DT_VCENTER | DT_SINGLELINE | DT_END_ELLIPSIS);

            // Mini 5-bar live level meter while listening
            if (strcmp(dp_phase, "listening") == 0) {
                static const double scales[5] = { 0.45, 0.85, 1.0, 0.75, 0.50 };
                int bx = rc.right - HelmWinScale(142, dpi);
                HBRUSH mb = CreateSolidBrush(dp_theme.accent);
                for (int i = 0; i < 5; i++) {
                    double lv = dp_level * scales[i];
                    if (lv < 0.15) lv = 0.15; if (lv > 1.0) lv = 1.0;
                    int bh = HelmWinScale((int)(lv * 18.0), dpi);
                    if (bh < 3) bh = 3;
                    RECT bar = { bx + i * HelmWinScale(6, dpi), dy - bh / 2,
                                 bx + i * HelmWinScale(6, dpi) + HelmWinScale(3, dpi), dy + bh / 2 };
                    FillRect(hdc, &bar, mb);
                }
                DeleteObject(mb);
            }

            // Timer
            if (dp_time[0]) {
                wchar_t wt[32];
                HelmWinUtf8ToWide(dp_time, strlen(dp_time), wt, 32);
                RECT trc = { rc.right - HelmWinScale(106, dpi), 0, rc.right - HelmWinScale(74, dpi), rc.bottom };
                SelectObject(hdc, HelmWinUiFontDpi(3, dpi));
                SetTextColor(hdc, dp_theme.muted);
                DrawTextW(hdc, wt, -1, &trc, DT_RIGHT | DT_VCENTER | DT_SINGLELINE);
            }

            SelectObject(hdc, of);
            EndPaint(hwnd, &ps);
            return 0;
        }
        case WM_DRAWITEM: {
            const DRAWITEMSTRUCT *dis = (const DRAWITEMSTRUCT *)lParam;
            if (dis && dis->CtlID == IDC_DP_MIC) {
                HelmWinDrawFluentButton(dis, &dp_theme, HelmWinDpiForHwnd(hwnd), false);
                return TRUE;
            }
            break;
        }
        case WM_COMMAND:
            if (HIWORD(wParam) == BN_CLICKED && LOWORD(wParam) == IDC_DP_MIC) {
                HelmWinPost("dictation", "pill", "mics");
            }
            return 0;
        default:
            break;
    }
    return DefWindowProcW(hwnd, msg, wParam, lParam);
}

static void ensure_dp_window(void) {
    if (dp_hwnd && IsWindow(dp_hwnd)) return;
    HINSTANCE inst = GetModuleHandleW(NULL);
    if (!dp_class_reg) {
        WNDCLASSEXW wc;
        memset(&wc, 0, sizeof(wc));
        wc.cbSize = sizeof(wc);
        wc.style = CS_HREDRAW | CS_VREDRAW;
        wc.lpfnWndProc = dp_wndproc;
        wc.hInstance = inst;
        wc.hCursor = LoadCursorW(NULL, IDC_ARROW);
        wc.lpszClassName = DP_CLASS;
        RegisterClassExW(&wc);
        dp_class_reg = true;
    }
    HelmWinGetTheme(&dp_theme, false);
    dp_hwnd = CreateWindowExW(
        WS_EX_NOACTIVATE | WS_EX_TOPMOST | WS_EX_TOOLWINDOW,
        DP_CLASS, L"Helm Dictation",
        WS_POPUP,
        100, 100, 360, 48, NULL, NULL, inst, NULL);
    if (!dp_hwnd) return;
    HelmWinStyleWindow(dp_hwnd, dp_theme.dark, true, true);
    HelmWinSetAccessibleName(dp_hwnd, L"Helm Dictation status");
    dp_mic = CreateWindowExW(0, L"BUTTON", L"Mic", WS_CHILD | BS_OWNERDRAW,
                             0, 0, 10, 10, dp_hwnd, (HMENU)(UINT_PTR)IDC_DP_MIC, inst, NULL);
    HelmWinSetAccessibleName(dp_mic, L"Choose microphone");
    layout_dp(HelmWinDpiForHwnd(dp_hwnd));
}

static void render_dp_ui(void *raw) {
    TextArg *a = (TextArg *)raw;
    if (!a) return;
    if (a->len == 0) {
        if (dp_hwnd && IsWindow(dp_hwnd)) ShowWindow(dp_hwnd, SW_HIDE);
        free(a->buf); free(a);
        return;
    }
    ensure_dp_window();
    if (dp_hwnd) {
        HelmWinGetTheme(&dp_theme, false);
        HelmWinStyleWindow(dp_hwnd, dp_theme.dark, true, true);
        char mic[128] = "";
        dp_phase[0] = dp_label[0] = dp_time[0] = '\0';
        HelmParseJsonString(a->buf, a->len, "phase", dp_phase, sizeof(dp_phase));
        HelmParseJsonString(a->buf, a->len, "label", dp_label, sizeof(dp_label));
        HelmParseJsonString(a->buf, a->len, "time", dp_time, sizeof(dp_time));
        HelmParseJsonString(a->buf, a->len, "mic", mic, sizeof(mic));
        dp_level = HelmParseJsonNumber(a->buf, a->len, "level", 0.25);
        if (!dp_label[0]) snprintf(dp_label, sizeof(dp_label), "%s", dp_phase[0] ? dp_phase : "Listening");
        dp_has_mic = (mic[0] != '\0');
        layout_dp(HelmWinDpiForHwnd(dp_hwnd));
        ShowWindow(dp_mic, dp_has_mic ? SW_SHOW : SW_HIDE);
        ShowWindow(dp_hwnd, SW_SHOWNOACTIVATE);
        RedrawWindow(dp_hwnd, NULL, NULL, RDW_ERASE | RDW_FRAME | RDW_INVALIDATE | RDW_ALLCHILDREN | RDW_UPDATENOW);
    }
    free(a->buf); free(a);
}

void helm_dictation_pill(const uint8_t *view, size_t len) {
    TextArg *a = make_arg(view, len);
    if (a) HelmWinUiDispatch(render_dp_ui, a);
}

typedef struct ScreenAcc { char *buf; size_t cap; size_t used; int count; } ScreenAcc;

static BOOL CALLBACK enum_dict_mon(HMONITOR mon, HDC hdc, LPRECT lprc, LPARAM data) {
    (void)hdc; (void)lprc;
    ScreenAcc *sa = (ScreenAcc *)data;
    MONITORINFO mi;
    memset(&mi, 0, sizeof(mi));
    mi.cbSize = sizeof(mi);
    if (!GetMonitorInfoW(mon, &mi)) return TRUE;
    if (sa->count > 0 && sa->used + 2 < sa->cap) sa->buf[sa->used++] = ',';
    int n = snprintf(sa->buf + sa->used, sa->cap - sa->used,
                     "{\"id\":%d,\"x\":%ld,\"y\":%ld,\"width\":%ld,\"height\":%ld}",
                     sa->count + 1,
                     (long)mi.rcMonitor.left, (long)mi.rcMonitor.top,
                     (long)(mi.rcMonitor.right - mi.rcMonitor.left),
                     (long)(mi.rcMonitor.bottom - mi.rcMonitor.top));
    if (n > 0 && sa->used + (size_t)n < sa->cap) sa->used += (size_t)n;
    sa->count++;
    return TRUE;
}

int64_t helm_dictation_screens(uint8_t *out, size_t room) {
    char list[1024] = "";
    ScreenAcc sa = { list, sizeof(list), 0, 0 };
    EnumDisplayMonitors(NULL, NULL, enum_dict_mon, (LPARAM)&sa);
    if (sa.count == 0) {
        RECT b;
        HelmWinPrimaryMonitorWork(&b, NULL);
        snprintf(list, sizeof(list), "{\"id\":1,\"x\":%ld,\"y\":%ld,\"width\":%ld,\"height\":%ld}",
                 (long)b.left, (long)b.top, (long)(b.right - b.left), (long)(b.bottom - b.top));
    }
    char resp[1200];
    int n = snprintf(resp, sizeof(resp), "{\"all\":[%s],\"here\":0}", list);
    return HelmGiveBytes(resp, n > 0 ? (size_t)n : 0, out, room);
}

// ========================================================================================================================
// 2. Clips Recorder Panel (Windows 11 Fluent), Clips Pill (non-activating), Live Camera Bubble, Save Dialog, Clipboard
// ========================================================================================================================

#define CP_BTN_BASE 6000u
#define CP_MAX_BTNS 32
#define IDC_CP_REC  6100
#define IDC_CP_ALL  6101

static const wchar_t *CP_CLASS = L"HelmClipsPanel";
static HWND cp_hwnd = NULL;
static bool cp_class_reg = false;
static bool cp_prog_close = false;
static char cp_btn_id[CP_MAX_BTNS][64];
static char cp_btn_val[CP_MAX_BTNS][128];
static bool cp_btn_active[CP_MAX_BTNS];
static int  cp_btn_count = 0;
static HelmWinTheme cp_theme;
static HBRUSH cp_bg_brush = NULL;
static char  *cp_last_json = NULL;
static size_t cp_last_len = 0;

static void render_cp_from_json(const char *json, size_t len);

static size_t pill_esc_json(const char *s, char *out, size_t cap) {
    size_t n = 0;
    for (size_t i = 0; s && s[i] && n + 6 < cap; i++) {
        unsigned char c = (unsigned char)s[i];
        if (c == '"' || c == '\\') { out[n++] = '\\'; out[n++] = (char)c; }
        else if (c >= 0x20) { out[n++] = (char)c; }
    }
    if (cap) out[n] = '\0';
    return n;
}

static void post_clip_pick(const char *id, const char *val) {
    char eid[160], eval[320], json[512];
    pill_esc_json(id ? id : "", eid, sizeof(eid));
    pill_esc_json(val ? val : "", eval, sizeof(eval));
    snprintf(json, sizeof(json), "{\"id\":\"%s\",\"value\":\"%s\"}", eid, eval);
    HelmWinPost("clips", "pick", json);
}

static LRESULT CALLBACK cp_wndproc(HWND hwnd, UINT msg, WPARAM wParam, LPARAM lParam) {
    switch (msg) {
        case WM_ERASEBKGND: {
            HDC hdc = (HDC)wParam;
            RECT rc;
            GetClientRect(hwnd, &rc);
            HBRUSH b = CreateSolidBrush(cp_theme.bg);
            FillRect(hdc, &rc, b);
            DeleteObject(b);
            return 1;
        }
        case WM_CTLCOLORSTATIC: {
            HDC hdc = (HDC)wParam;
            SetTextColor(hdc, cp_theme.muted);
            SetBkMode(hdc, TRANSPARENT);
            return (LRESULT)(cp_bg_brush ? cp_bg_brush : GetStockObject(NULL_BRUSH));
        }
        case WM_DRAWITEM: {
            const DRAWITEMSTRUCT *dis = (const DRAWITEMSTRUCT *)lParam;
            if (dis) {
                bool primary = (dis->CtlID == IDC_CP_REC || dis->CtlID == IDC_CP_ALL);
                if (dis->CtlID >= CP_BTN_BASE && cp_btn_count > 0) {
                    UINT idx = dis->CtlID - CP_BTN_BASE;
                    if (idx < (UINT)cp_btn_count && idx < CP_MAX_BTNS) {
                        primary = cp_btn_active[idx];
                    }
                }
                HelmWinDrawFluentButton(dis, &cp_theme, HelmWinDpiForHwnd(hwnd), primary);
                return TRUE;
            }
            break;
        }
        case WM_DPICHANGED:
            if (cp_last_json) render_cp_from_json(cp_last_json, cp_last_len);
            return 0;
        case WM_COMMAND:
            if (HIWORD(wParam) == BN_CLICKED) {
                UINT id = LOWORD(wParam);
                if (id == IDC_CP_REC) HelmWinPost("clips", "record", "");
                else if (id == IDC_CP_ALL) HelmWinPost("clips", "allow", "");
                else if (id >= CP_BTN_BASE && cp_btn_count > 0) {
                    UINT idx = id - CP_BTN_BASE;
                    if (idx < (UINT)cp_btn_count && idx < CP_MAX_BTNS) {
                        post_clip_pick(cp_btn_id[idx], cp_btn_val[idx]);
                    }
                }
            }
            return 0;
        case WM_CLOSE:
            DestroyWindow(hwnd);
            return 0;
        case WM_DESTROY:
            cp_hwnd = NULL;
            cp_btn_count = 0;
            if (cp_bg_brush) { DeleteObject(cp_bg_brush); cp_bg_brush = NULL; }
            if (!cp_prog_close) HelmWinPost("clips", "closed", "");
            return 0;
        default:
            break;
    }
    return DefWindowProcW(hwnd, msg, wParam, lParam);
}

static void find_panel_val(const char *json, size_t len, const char *id, char *out, size_t cap) {
    out[0] = '\0';
    const char *vs = NULL; size_t vl = 0;
    if (!HelmParseJsonSlice(json, len, "values", &vs, &vl) || vl < 2 || *vs != '[') return;
    const char *cur = vs + 1, *end = vs + vl, *is = NULL; size_t il = 0;
    while (HelmJsonNextArrayElem(&cur, end, &is, &il)) {
        char k[64] = "";
        HelmParseJsonString(is, il, "id", k, sizeof(k));
        if (strcmp(k, id) == 0) {
            HelmParseJsonString(is, il, "value", out, cap);
            return;
        }
    }
}

static void render_cp_from_json(const char *json, size_t len) {
    if (!json || len == 0) return;
    HINSTANCE inst = GetModuleHandleW(NULL);
    HelmWinGetTheme(&cp_theme, false);
    if (cp_bg_brush) DeleteObject(cp_bg_brush);
    cp_bg_brush = CreateSolidBrush(cp_theme.bg);

    if (!cp_hwnd || !IsWindow(cp_hwnd)) {
        if (!cp_class_reg) {
            WNDCLASSEXW wc;
            memset(&wc, 0, sizeof(wc));
            wc.cbSize = sizeof(wc);
            wc.style = CS_HREDRAW | CS_VREDRAW;
            wc.lpfnWndProc = cp_wndproc;
            wc.hInstance = inst;
            wc.hCursor = LoadCursorW(NULL, IDC_ARROW);
            wc.hIcon = (HICON)LoadImageW(inst, MAKEINTRESOURCEW(1), IMAGE_ICON, 32, 32, LR_DEFAULTCOLOR | LR_SHARED);
            wc.lpszClassName = CP_CLASS;
            RegisterClassExW(&wc);
            cp_class_reg = true;
        }
        RECT work;
        HelmWinPrimaryMonitorWork(NULL, &work);
        cp_hwnd = CreateWindowExW(
            0, CP_CLASS, L"Record a Clip",
            WS_OVERLAPPED | WS_CAPTION | WS_SYSMENU,
            work.left + 120, work.top + 120, 440, 360, NULL, NULL, inst, NULL);
        HelmWinSetAccessibleName(cp_hwnd, L"Record a Clip");
    }
    if (!cp_hwnd) return;
    HelmWinStyleWindow(cp_hwnd, cp_theme.dark, true, true);

    int dpi = HelmWinDpiForHwnd(cp_hwnd);
    HWND ch = GetWindow(cp_hwnd, GW_CHILD);
    while (ch) { HWND nx = GetWindow(ch, GW_HWNDNEXT); DestroyWindow(ch); ch = nx; }
    cp_btn_count = 0;

    HFONT f_body = HelmWinUiFontDpi(0, dpi);
    HFONT f_small = HelmWinUiFontDpi(3, dpi);
    char rec_lbl[64] = "Record", ready_s[8] = "", cur_mode[32] = "", cur_src[128] = "", note[256] = "", note_btn[64] = "";
    find_panel_val(json, len, "record", rec_lbl, sizeof(rec_lbl));
    find_panel_val(json, len, "ready", ready_s, sizeof(ready_s));
    find_panel_val(json, len, "mode", cur_mode, sizeof(cur_mode));
    find_panel_val(json, len, "source", cur_src, sizeof(cur_src));
    HelmParseJsonString(json, len, "note", note, sizeof(note));
    HelmParseJsonString(json, len, "button", note_btn, sizeof(note_btn));

    int y = 18;
    const char *ms = NULL; size_t ml = 0;
    if (HelmParseJsonSlice(json, len, "modes", &ms, &ml) && ml >= 2 && *ms == '[') {
        const char *cur = ms + 1, *end = ms + ml, *is = NULL; size_t il = 0;
        int mx = 18;
        int mode_idx = 0;
        static const int MODE_W[3] = { 164, 120, 120 };
        while (HelmJsonNextArrayElem(&cur, end, &is, &il) && cp_btn_count < CP_MAX_BTNS) {
            char mid[64] = "", mname[64] = "";
            HelmParseJsonString(is, il, "id", mid, sizeof(mid));
            HelmParseJsonString(is, il, "name", mname, sizeof(mname));
            int idx = cp_btn_count++;
            snprintf(cp_btn_id[idx], sizeof(cp_btn_id[idx]), "mode");
            snprintf(cp_btn_val[idx], sizeof(cp_btn_val[idx]), "%s", mid);
            cp_btn_active[idx] = (strcmp(mid, cur_mode) == 0);
            int bw = (mode_idx < 3) ? MODE_W[mode_idx] : 120;
            wchar_t wn[64];
            HelmWinUtf8ToWide(mname, strlen(mname), wn, 64);
            HWND b = CreateWindowExW(0, L"BUTTON", wn, WS_CHILD | WS_VISIBLE | WS_TABSTOP | BS_OWNERDRAW,
                                     HelmWinScale(mx, dpi), HelmWinScale(y, dpi), HelmWinScale(bw, dpi), HelmWinScale(32, dpi),
                                     cp_hwnd, (HMENU)(UINT_PTR)(CP_BTN_BASE + (UINT)idx), inst, NULL);
            SendMessageW(b, WM_SETFONT, (WPARAM)f_small, TRUE);
            HelmWinSetAccessibleName(b, wn);
            mx += bw + 8;
            mode_idx++;
        }
        y += 44;
    }

    if (note[0]) {
        wchar_t wn[256];
        HelmWinUtf8ToWide(note, strlen(note), wn, 256);
        HWND st = CreateWindowExW(0, L"STATIC", wn, WS_CHILD | WS_VISIBLE | SS_LEFT,
                                  HelmWinScale(18, dpi), HelmWinScale(y, dpi), HelmWinScale(420, dpi), HelmWinScale(44, dpi),
                                  cp_hwnd, NULL, inst, NULL);
        SendMessageW(st, WM_SETFONT, (WPARAM)f_body, TRUE);
        y += 50;
        if (note_btn[0]) {
            wchar_t wb[64];
            HelmWinUtf8ToWide(note_btn, strlen(note_btn), wb, 64);
            HWND ab = CreateWindowExW(0, L"BUTTON", wb, WS_CHILD | WS_VISIBLE | WS_TABSTOP | BS_OWNERDRAW,
                                      HelmWinScale(18, dpi), HelmWinScale(y, dpi), HelmWinScale(180, dpi), HelmWinScale(34, dpi),
                                      cp_hwnd, (HMENU)(UINT_PTR)IDC_CP_ALL, inst, NULL);
            SendMessageW(ab, WM_SETFONT, (WPARAM)f_body, TRUE);
            HelmWinSetAccessibleName(ab, wb);
            y += 42;
        }
    } else {
        HWND hdr = CreateWindowExW(0, L"STATIC", L"Choose screen or window", WS_CHILD | WS_VISIBLE | SS_LEFT,
                                   HelmWinScale(18, dpi), HelmWinScale(y, dpi), HelmWinScale(420, dpi), HelmWinScale(20, dpi),
                                   cp_hwnd, NULL, inst, NULL);
        SendMessageW(hdr, WM_SETFONT, (WPARAM)f_small, TRUE);
        y += 24;
        const char *ss = NULL; size_t sl = 0;
        if (HelmParseJsonSlice(json, len, "sources", &ss, &sl) && sl >= 2 && *ss == '[') {
            const char *cur = ss + 1, *end = ss + sl, *is = NULL; size_t il = 0;
            int shown = 0;
            while (HelmJsonNextArrayElem(&cur, end, &is, &il) && cp_btn_count < CP_MAX_BTNS && shown < 5) {
                char sid[128] = "", sname[128] = "";
                HelmParseJsonString(is, il, "id", sid, sizeof(sid));
                HelmParseJsonString(is, il, "name", sname, sizeof(sname));
                int idx = cp_btn_count++;
                snprintf(cp_btn_id[idx], sizeof(cp_btn_id[idx]), "source");
                snprintf(cp_btn_val[idx], sizeof(cp_btn_val[idx]), "%s", sid);
                cp_btn_active[idx] = (strcmp(sid, cur_src) == 0);
                wchar_t wn[128];
                const char *lbl = sname[0] ? sname : sid;
                HelmWinUtf8ToWide(lbl, strlen(lbl), wn, 128);
                HWND b = CreateWindowExW(0, L"BUTTON", wn, WS_CHILD | WS_VISIBLE | WS_TABSTOP | BS_OWNERDRAW,
                                         HelmWinScale(18, dpi), HelmWinScale(y, dpi), HelmWinScale(420, dpi), HelmWinScale(34, dpi),
                                         cp_hwnd, (HMENU)(UINT_PTR)(CP_BTN_BASE + (UINT)idx), inst, NULL);
                SendMessageW(b, WM_SETFONT, (WPARAM)f_body, TRUE);
                HelmWinSetAccessibleName(b, wn);
                y += 40;
                shown++;
            }
        }
    }

    wchar_t wr[64];
    const char *rlbl = rec_lbl[0] ? rec_lbl : "Record";
    HelmWinUtf8ToWide(rlbl, strlen(rlbl), wr, 64);
    DWORD rstyle = WS_CHILD | WS_VISIBLE | WS_TABSTOP | BS_OWNERDRAW | (strcmp(ready_s, "1") == 0 ? 0 : WS_DISABLED);
    HWND rb = CreateWindowExW(0, L"BUTTON", wr, rstyle,
                              HelmWinScale(308, dpi), HelmWinScale(y + 10, dpi), HelmWinScale(130, dpi), HelmWinScale(36, dpi),
                              cp_hwnd, (HMENU)(UINT_PTR)IDC_CP_REC, inst, NULL);
    SendMessageW(rb, WM_SETFONT, (WPARAM)HelmWinUiFontDpi(1, dpi), TRUE);
    HelmWinSetAccessibleName(rb, wr);

    RECT adj = { 0, 0, HelmWinScale(456, dpi), HelmWinScale(y + 62, dpi) };
    AdjustWindowRectEx(&adj, (DWORD)GetWindowLongPtrW(cp_hwnd, GWL_STYLE), FALSE, (DWORD)GetWindowLongPtrW(cp_hwnd, GWL_EXSTYLE));
    int cw = adj.right - adj.left, ch_h = adj.bottom - adj.top;
    RECT work;
    HelmWinPrimaryMonitorWork(NULL, &work);
    RECT cur_rc;
    GetWindowRect(cp_hwnd, &cur_rc);
    int cx = cur_rc.left, cy = cur_rc.top;
    if (cx + cw > work.right) cx = work.right - cw;
    if (cy + ch_h > work.bottom) cy = work.bottom - ch_h;
    if (cx < work.left) cx = work.left;
    if (cy < work.top) cy = work.top;
    SetWindowPos(cp_hwnd, NULL, cx, cy, cw, ch_h, SWP_NOZORDER | SWP_NOACTIVATE | SWP_FRAMECHANGED);
    ShowWindow(cp_hwnd, SW_SHOW);
    RedrawWindow(cp_hwnd, NULL, NULL, RDW_ERASE | RDW_FRAME | RDW_INVALIDATE | RDW_ALLCHILDREN | RDW_UPDATENOW);
}

static void render_cp_ui(void *raw) {
    TextArg *a = (TextArg *)raw;
    if (!a) return;
    if (a->len == 0) {
        free(cp_last_json); cp_last_json = NULL; cp_last_len = 0;
        if (cp_hwnd && IsWindow(cp_hwnd)) {
            cp_prog_close = true;
            DestroyWindow(cp_hwnd);
            cp_prog_close = false;
        }
        free(a->buf); free(a);
        return;
    }
    free(cp_last_json);
    cp_last_json = a->buf;
    cp_last_len = a->len;
    free(a);
    render_cp_from_json(cp_last_json, cp_last_len);
}

void helm_clips_panel(const uint8_t *json, size_t len) {
    TextArg *a = make_arg(json, len);
    if (a) HelmWinUiDispatch(render_cp_ui, a);
}

static void front_cp_ui(void *ctx) {
    (void)ctx;
    if (cp_hwnd && IsWindow(cp_hwnd)) {
        ShowWindow(cp_hwnd, SW_SHOW);
        SetForegroundWindow(cp_hwnd);
    }
}
void helm_clips_front(void) { HelmWinUiDispatch(front_cp_ui, NULL); }

// --- Clips Recording Pill (non-activating Windows 11 floating bar) ------------------------------------------------------

#define IDC_CLP_PAUS 6203
#define IDC_CLP_RSTR 6204
#define IDC_CLP_DISC 6205
#define IDC_CLP_STOP 6206

static const wchar_t *CLP_CLASS = L"HelmClipsPill";
static HWND clp_hwnd = NULL;
static HWND clp_pause = NULL, clp_restart = NULL, clp_discard = NULL, clp_stop = NULL;
static bool clp_class_reg = false;
static HelmWinTheme clp_theme;
static char clp_label[64] = "Recording", clp_time[32] = "0:00";
static bool clp_paused = false, clp_counting = false;

static void layout_clp(int dpi) {
    if (!clp_hwnd) return;
    int w = HelmWinScale(456, dpi), h = HelmWinScale(48, dpi);
    RECT work;
    HelmWinPrimaryMonitorWork(NULL, &work);
    int x = work.left + ((work.right - work.left) - w) / 2;
    int y = work.bottom - h - HelmWinScale(24, dpi);
    SetWindowPos(clp_hwnd, HWND_TOPMOST, x, y, w, h, SWP_NOACTIVATE | SWP_FRAMECHANGED);
    HFONT fb = HelmWinUiFontDpi(3, dpi);
    HFONT fp = HelmWinUiFontDpi(1, dpi);
    MoveWindow(clp_pause,   HelmWinScale(176, dpi), HelmWinScale(9, dpi), HelmWinScale(66, dpi), HelmWinScale(30, dpi), TRUE);
    MoveWindow(clp_restart, HelmWinScale(246, dpi), HelmWinScale(9, dpi), HelmWinScale(66, dpi), HelmWinScale(30, dpi), TRUE);
    MoveWindow(clp_discard, HelmWinScale(316, dpi), HelmWinScale(9, dpi), HelmWinScale(66, dpi), HelmWinScale(30, dpi), TRUE);
    MoveWindow(clp_stop,    HelmWinScale(386, dpi), HelmWinScale(9, dpi), HelmWinScale(58, dpi), HelmWinScale(30, dpi), TRUE);
    SendMessageW(clp_pause,   WM_SETFONT, (WPARAM)fb, TRUE);
    SendMessageW(clp_restart, WM_SETFONT, (WPARAM)fb, TRUE);
    SendMessageW(clp_discard, WM_SETFONT, (WPARAM)fb, TRUE);
    SendMessageW(clp_stop,    WM_SETFONT, (WPARAM)fp, TRUE);
}

static LRESULT CALLBACK clp_wndproc(HWND hwnd, UINT msg, WPARAM wParam, LPARAM lParam) {
    switch (msg) {
        case WM_MOUSEACTIVATE:
            return MA_NOACTIVATE;
        case WM_PAINT: {
            PAINTSTRUCT ps;
            HDC hdc = BeginPaint(hwnd, &ps);
            RECT rc;
            GetClientRect(hwnd, &rc);
            int dpi = HelmWinDpiForHwnd(hwnd);
            HelmWinFillRoundRect(hdc, rc, HelmWinScale(12, dpi), clp_theme.bg, clp_theme.border);

            COLORREF dot_c = clp_paused ? RGB(245, 158, 11) : RGB(239, 68, 68);
            int dr = HelmWinScale(5, dpi), dx = HelmWinScale(18, dpi), dy = (rc.bottom - rc.top) / 2;
            HBRUSH dbr = CreateSolidBrush(dot_c);
            HPEN dpen = CreatePen(PS_SOLID, 1, dot_c);
            HGDIOBJ ob = SelectObject(hdc, dbr);
            HGDIOBJ op = SelectObject(hdc, dpen);
            Ellipse(hdc, dx - dr, dy - dr, dx + dr, dy + dr);
            SelectObject(hdc, op); SelectObject(hdc, ob);
            DeleteObject(dpen); DeleteObject(dbr);

            wchar_t wl[64], wt[32];
            HelmWinUtf8ToWide(clp_label, strlen(clp_label), wl, 64);
            HelmWinUtf8ToWide(clp_time, strlen(clp_time), wt, 32);
            HGDIOBJ of = SelectObject(hdc, HelmWinUiFontDpi(1, dpi));
            SetBkMode(hdc, TRANSPARENT);
            SetTextColor(hdc, clp_theme.text);
            RECT lrc = { HelmWinScale(32, dpi), 0, HelmWinScale(120, dpi), rc.bottom };
            DrawTextW(hdc, wl, -1, &lrc, DT_LEFT | DT_VCENTER | DT_SINGLELINE);
            SelectObject(hdc, HelmWinUiFontDpi(0, dpi));
            SetTextColor(hdc, clp_theme.muted);
            RECT trc = { HelmWinScale(122, dpi), 0, HelmWinScale(170, dpi), rc.bottom };
            DrawTextW(hdc, wt, -1, &trc, DT_LEFT | DT_VCENTER | DT_SINGLELINE);
            SelectObject(hdc, of);
            EndPaint(hwnd, &ps);
            return 0;
        }
        case WM_DRAWITEM: {
            const DRAWITEMSTRUCT *dis = (const DRAWITEMSTRUCT *)lParam;
            if (dis) {
                HelmWinDrawFluentButton(dis, &clp_theme, HelmWinDpiForHwnd(hwnd), dis->CtlID == IDC_CLP_STOP);
                return TRUE;
            }
            break;
        }
        case WM_COMMAND:
            if (HIWORD(wParam) == BN_CLICKED) {
                switch (LOWORD(wParam)) {
                    case IDC_CLP_PAUS: HelmWinPost("clips", "pill", "pause"); break;
                    case IDC_CLP_RSTR: HelmWinPost("clips", "pill", "restart"); break;
                    case IDC_CLP_DISC: HelmWinPost("clips", "pill", "discard"); break;
                    case IDC_CLP_STOP: HelmWinPost("clips", "pill", "stop"); break;
                    default: break;
                }
            }
            return 0;
        default:
            break;
    }
    return DefWindowProcW(hwnd, msg, wParam, lParam);
}

static void ensure_clp_window(void) {
    if (clp_hwnd && IsWindow(clp_hwnd)) return;
    HINSTANCE inst = GetModuleHandleW(NULL);
    if (!clp_class_reg) {
        WNDCLASSEXW wc;
        memset(&wc, 0, sizeof(wc));
        wc.cbSize = sizeof(wc);
        wc.style = CS_HREDRAW | CS_VREDRAW;
        wc.lpfnWndProc = clp_wndproc;
        wc.hInstance = inst;
        wc.hCursor = LoadCursorW(NULL, IDC_ARROW);
        wc.lpszClassName = CLP_CLASS;
        RegisterClassExW(&wc);
        clp_class_reg = true;
    }
    HelmWinGetTheme(&clp_theme, false);
    clp_hwnd = CreateWindowExW(
        WS_EX_NOACTIVATE | WS_EX_TOPMOST | WS_EX_TOOLWINDOW,
        CLP_CLASS, L"Helm Recording",
        WS_POPUP,
        100, 100, 456, 48, NULL, NULL, inst, NULL);
    if (!clp_hwnd) return;
    HelmWinStyleWindow(clp_hwnd, clp_theme.dark, true, true);
    HelmWinSetAccessibleName(clp_hwnd, L"Helm Recording controls");

    clp_pause   = CreateWindowExW(0, L"BUTTON", L"Pause",   WS_CHILD | WS_VISIBLE | BS_OWNERDRAW, 0, 0, 10, 10, clp_hwnd, (HMENU)(UINT_PTR)IDC_CLP_PAUS, inst, NULL);
    clp_restart = CreateWindowExW(0, L"BUTTON", L"Restart", WS_CHILD | WS_VISIBLE | BS_OWNERDRAW, 0, 0, 10, 10, clp_hwnd, (HMENU)(UINT_PTR)IDC_CLP_RSTR, inst, NULL);
    clp_discard = CreateWindowExW(0, L"BUTTON", L"Discard", WS_CHILD | WS_VISIBLE | BS_OWNERDRAW, 0, 0, 10, 10, clp_hwnd, (HMENU)(UINT_PTR)IDC_CLP_DISC, inst, NULL);
    clp_stop    = CreateWindowExW(0, L"BUTTON", L"Stop",    WS_CHILD | WS_VISIBLE | BS_OWNERDRAW, 0, 0, 10, 10, clp_hwnd, (HMENU)(UINT_PTR)IDC_CLP_STOP, inst, NULL);
    HelmWinSetAccessibleName(clp_pause,   L"Pause recording");
    HelmWinSetAccessibleName(clp_restart, L"Restart recording");
    HelmWinSetAccessibleName(clp_discard, L"Discard recording");
    HelmWinSetAccessibleName(clp_stop,    L"Stop recording");
    layout_clp(HelmWinDpiForHwnd(clp_hwnd));
}

static void render_clp_ui(void *raw) {
    TextArg *a = (TextArg *)raw;
    if (!a) return;
    if (a->len == 0) {
        if (clp_hwnd && IsWindow(clp_hwnd)) ShowWindow(clp_hwnd, SW_HIDE);
        free(a->buf); free(a);
        return;
    }
    ensure_clp_window();
    if (clp_hwnd) {
        HelmWinGetTheme(&clp_theme, false);
        HelmWinStyleWindow(clp_hwnd, clp_theme.dark, true, true);
        clp_counting = false; clp_paused = false;
        snprintf(clp_label, sizeof(clp_label), "Recording");
        clp_time[0] = '\0';
        HelmParseJsonBool(a->buf, a->len, "counting", &clp_counting);
        HelmParseJsonBool(a->buf, a->len, "paused", &clp_paused);
        HelmParseJsonString(a->buf, a->len, "label", clp_label, sizeof(clp_label));
        HelmParseJsonString(a->buf, a->len, "time", clp_time, sizeof(clp_time));
        SetWindowTextW(clp_pause, clp_paused ? L"Resume" : L"Pause");
        SetWindowTextW(clp_discard, clp_counting ? L"Cancel" : L"Discard");
        ShowWindow(clp_pause, clp_counting ? SW_HIDE : SW_SHOW);
        ShowWindow(clp_restart, clp_counting ? SW_HIDE : SW_SHOW);
        ShowWindow(clp_stop, clp_counting ? SW_HIDE : SW_SHOW);
        layout_clp(HelmWinDpiForHwnd(clp_hwnd));
        ShowWindow(clp_hwnd, SW_SHOWNOACTIVATE);
        RedrawWindow(clp_hwnd, NULL, NULL, RDW_ERASE | RDW_FRAME | RDW_INVALIDATE | RDW_ALLCHILDREN | RDW_UPDATENOW);
    }
    free(a->buf); free(a);
}

void helm_clips_pill(const uint8_t *json, size_t len) {
    TextArg *a = make_arg(json, len);
    if (a) HelmWinUiDispatch(render_clp_ui, a);
}

void HelmWinPillsRefreshTheme(void) {
    if (cp_hwnd && IsWindow(cp_hwnd) && IsWindowVisible(cp_hwnd) && cp_last_json) {
        render_cp_from_json(cp_last_json, cp_last_len);
    }
    if (dp_hwnd && IsWindow(dp_hwnd) && IsWindowVisible(dp_hwnd)) {
        HelmWinGetTheme(&dp_theme, false);
        HelmWinStyleWindow(dp_hwnd, dp_theme.dark, true, true);
        layout_dp(HelmWinDpiForHwnd(dp_hwnd));
        RedrawWindow(dp_hwnd, NULL, NULL, RDW_ERASE | RDW_FRAME | RDW_INVALIDATE | RDW_ALLCHILDREN | RDW_UPDATENOW);
    }
    if (clp_hwnd && IsWindow(clp_hwnd) && IsWindowVisible(clp_hwnd)) {
        HelmWinGetTheme(&clp_theme, false);
        HelmWinStyleWindow(clp_hwnd, clp_theme.dark, true, true);
        layout_clp(HelmWinDpiForHwnd(clp_hwnd));
        RedrawWindow(clp_hwnd, NULL, NULL, RDW_ERASE | RDW_FRAME | RDW_INVALIDATE | RDW_ALLCHILDREN | RDW_UPDATENOW);
    }
}

// --- Clips Camera Bubble (circular non-activating live webcam overlay) --------------------------------------------------

static const wchar_t *CB_CLASS = L"HelmClipsBubble";
static HWND    cb_hwnd = NULL;
static bool    cb_class_reg = false;
static SRWLOCK cb_mu = SRWLOCK_INIT;
static uint8_t *cb_frame = NULL;
static int     cb_fw = 0, cb_fh = 0;

void HelmWinClipsBubbleSetFrame(const uint8_t *bgra, int w, int h) {
    if (!bgra || w <= 0 || h <= 0) return;
    size_t bytes = (size_t)w * (size_t)h * 4u;
    AcquireSRWLockExclusive(&cb_mu);
    if (cb_fw != w || cb_fh != h) {
        free(cb_frame);
        cb_frame = (uint8_t *)malloc(bytes);
        cb_fw = w; cb_fh = h;
    }
    if (cb_frame) memcpy(cb_frame, bgra, bytes);
    ReleaseSRWLockExclusive(&cb_mu);
    if (cb_hwnd && IsWindow(cb_hwnd) && IsWindowVisible(cb_hwnd)) {
        InvalidateRect(cb_hwnd, NULL, FALSE);
    }
}

static LRESULT CALLBACK cb_wndproc(HWND hwnd, UINT msg, WPARAM wParam, LPARAM lParam) {
    if (msg == WM_MOUSEACTIVATE) return MA_NOACTIVATE;
    if (msg == WM_PAINT) {
        PAINTSTRUCT ps;
        HDC hdc = BeginPaint(hwnd, &ps);
        RECT rc;
        GetClientRect(hwnd, &rc);
        int dw = rc.right - rc.left, dh = rc.bottom - rc.top;
        AcquireSRWLockShared(&cb_mu);
        if (cb_frame && cb_fw > 0 && cb_fh > 0) {
            BITMAPINFO bi;
            memset(&bi, 0, sizeof(bi));
            bi.bmiHeader.biSize = sizeof(BITMAPINFOHEADER);
            bi.bmiHeader.biWidth = cb_fw;
            bi.bmiHeader.biHeight = -cb_fh;
            bi.bmiHeader.biPlanes = 1;
            bi.bmiHeader.biBitCount = 32;
            bi.bmiHeader.biCompression = BI_RGB;
            SetStretchBltMode(hdc, HALFTONE);
            int side = cb_fw < cb_fh ? cb_fw : cb_fh;
            StretchDIBits(hdc, 0, 0, dw, dh, (cb_fw - side) / 2, (cb_fh - side) / 2, side, side,
                          cb_frame, &bi, DIB_RGB_COLORS, SRCCOPY);
        } else {
            HBRUSH br = CreateSolidBrush(RGB(28, 30, 38));
            FillRect(hdc, &rc, br);
            DeleteObject(br);
        }
        ReleaseSRWLockShared(&cb_mu);
        EndPaint(hwnd, &ps);
        return 0;
    }
    return DefWindowProcW(hwnd, msg, wParam, lParam);
}

static void render_cb_ui(void *raw) {
    TextArg *a = (TextArg *)raw;
    if (!a) return;
    if (a->len == 0) {
        if (cb_hwnd && IsWindow(cb_hwnd)) ShowWindow(cb_hwnd, SW_HIDE);
        free(a->buf); free(a);
        return;
    }
    int r = (int)HelmParseJsonNumber(a->buf, a->len, "r", 64);
    int cx = (int)HelmParseJsonNumber(a->buf, a->len, "x", 96);
    int cy = (int)HelmParseJsonNumber(a->buf, a->len, "y", 500);
    if (r < 24 || r > 300) r = 64;
    if (!cb_hwnd || !IsWindow(cb_hwnd)) {
        HINSTANCE inst = GetModuleHandleW(NULL);
        if (!cb_class_reg) {
            WNDCLASSEXW wc;
            memset(&wc, 0, sizeof(wc));
            wc.cbSize = sizeof(wc);
            wc.lpfnWndProc = cb_wndproc;
            wc.hInstance = inst;
            wc.lpszClassName = CB_CLASS;
            RegisterClassExW(&wc);
            cb_class_reg = true;
        }
        cb_hwnd = CreateWindowExW(
            WS_EX_NOACTIVATE | WS_EX_TOPMOST | WS_EX_TOOLWINDOW,
            CB_CLASS, L"Helm Camera",
            WS_POPUP,
            cx - r, cy - r, r * 2, r * 2, NULL, NULL, inst, NULL);
        if (cb_hwnd) {
            HelmWinStyleWindow(cb_hwnd, true, true, false);
            HRGN rgn = CreateEllipticRgn(0, 0, r * 2, r * 2);
            if (rgn && !SetWindowRgn(cb_hwnd, rgn, TRUE)) DeleteObject(rgn);
        }
    } else {
        SetWindowPos(cb_hwnd, HWND_TOPMOST, cx - r, cy - r, r * 2, r * 2, SWP_NOACTIVATE);
        HRGN rgn = CreateEllipticRgn(0, 0, r * 2, r * 2);
        if (rgn && !SetWindowRgn(cb_hwnd, rgn, TRUE)) DeleteObject(rgn);
    }
    if (cb_hwnd) ShowWindow(cb_hwnd, SW_SHOWNOACTIVATE);
    free(a->buf); free(a);
}

void helm_clips_bubble(const uint8_t *json, size_t len) {
    TextArg *a = make_arg(json, len);
    if (a) HelmWinUiDispatch(render_cb_ui, a);
}

// --- Save dialog (GetSaveFileNameW) & clipboard -------------------------------------------------------------------------

static DWORD WINAPI save_dialog_thread(LPVOID raw) {
    TextArg *a = (TextArg *)raw;
    if (!a) return 0;
    HRESULT chr = CoInitializeEx(NULL, COINIT_APARTMENTTHREADED);
    bool com_inited = SUCCEEDED(chr);
    char name[256] = "clip.mp4";
    HelmParseJsonString(a->buf, a->len, "name", name, sizeof(name));
    free(a->buf); free(a);

    wchar_t wfile[4096] = L"";
    HelmWinUtf8ToWide(name, strlen(name), wfile, 4096);
    OPENFILENAMEW ofn;
    memset(&ofn, 0, sizeof(ofn));
    ofn.lStructSize = sizeof(ofn);
    ofn.lpstrFilter = L"MP4 Video (*.mp4)\0*.mp4\0All Files (*.*)\0*.*\0";
    ofn.lpstrFile = wfile;
    ofn.nMaxFile = 4096;
    ofn.lpstrDefExt = L"mp4";
    ofn.Flags = OFN_OVERWRITEPROMPT | OFN_PATHMUSTEXIST;
    if (GetSaveFileNameW(&ofn)) {
        char out[4096] = "";
        HelmWinWideToUtf8(wfile, out, sizeof(out));
        HelmWinPost("clips", "place", out);
    } else {
        HelmWinPost("clips", "place", "");
    }
    if (com_inited) CoUninitialize();
    return 0;
}

void helm_clips_place(const uint8_t *json, size_t len) {
    TextArg *a = make_arg(json, len);
    if (!a) return;
    HANDLE t = CreateThread(NULL, 0, save_dialog_thread, a, 0, NULL);
    if (t) CloseHandle(t);
    else { HelmWinPost("clips", "place", ""); free(a->buf); free(a); }
}

void helm_clips_copy(const uint8_t *text, size_t len) {
    if (!text || len == 0) return;
    HelmWinCopyTextClipboard((const char *)text, len);
}
